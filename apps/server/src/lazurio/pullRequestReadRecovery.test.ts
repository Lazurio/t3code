import {
  EnvironmentId,
  type OrchestrationProjectShell,
  ProjectId,
  ProviderInstanceId,
  type PullRequestActivity,
  type PullRequestDetail,
  PullRequestOperationError,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as GitManager from "../git/GitManager.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "../mcp/toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit, PullRequestTargetInput } from "../mcp/toolkits/pullRequests/tools.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const PULL_REQUEST = { repository: "acme/demo", number: 23 };

const identity = (host: string, provider: string) => ({
  canonicalKey: `${host}/acme/demo`,
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: `git@${host}:acme/demo.git`,
  },
  provider: SourceControlProviderKind.make(provider),
  displayName: "acme/demo",
  owner: "acme",
  name: "demo",
});

const thread: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["pull-requests"]),
  issuedAt: 1,
};

/** How a call arrives from another environment, or from an MCP client outside any thread. */
const threadless = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
  ...thread,
  thread: undefined,
  client: { sessionId: "session-1", label: "Client", access: "full-access", linked },
});

const makeCall = Effect.fn("makePullRequestReadCall")(function* (
  options: {
    readonly repositoryIdentity?: OrchestrationProjectShell["repositoryIdentity"];
    readonly detail?: GitManager.GitManager["Service"]["pullRequestDetail"];
  } = {},
) {
  const project: OrchestrationProjectShell = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity:
      options.repositoryIdentity === undefined
        ? identity("github.com", "github")
        : options.repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
  const dependencies = Layer.mergeAll(
    Layer.mock(PullRequestWatchService.PullRequestWatchService)({}),
    Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.succeed({ ...McpToolAccessTestkit.liveThreadShell(id), projectId: PROJECT_ID }),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      addressedProject: () => Effect.succeed(project),
      activity: () =>
        Effect.succeed({ comments: [], reviewThreads: [] } as unknown as PullRequestActivity),
    }),
    Layer.mock(GitManager.GitManager)({
      pullRequestDetail: options.detail ?? (() => Effect.die("the host must not be asked")),
    }),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(7)),
    ),
    NodeServices.layer,
    ServerSettings.layerTest({}),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(dependencies),
      ),
    ),
  );
  return <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    scope = thread,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provide(dependencies),
    );
});

/** The PR target fields other tools take that this one rejects, named in `message`. */
const rejectedFieldsNamed = (
  tool: { readonly parametersSchema: { readonly fields: object } },
  message: string,
) =>
  Object.keys(PullRequestTargetInput.fields).filter(
    (field) =>
      !(field in tool.parametersSchema.fields) && new RegExp(`\\b${field}\\b`).test(message),
  );

it.effect.each([
  { from: "a linked environment", linked: true, says: "linked environment" },
  { from: "a client outside any thread", linked: false, says: "requires a T3 thread" },
])("pull_request_read from $from names no field it rejects", ({ linked, says }) =>
  Effect.gen(function* () {
    const call = yield* makeCall();
    const scope = threadless(linked);
    const { tools } = PullRequestsToolkit;

    const read = yield* call("pull_request_read", PULL_REQUEST, scope).pipe(Effect.flip);
    expect(rejectedFieldsNamed(tools.pull_request_read, read.message)).toEqual([]);
    expect(read.message).toContain(says);
    const list = yield* call("pull_request_list", {}, scope).pipe(Effect.flip);
    expect(rejectedFieldsNamed(tools.pull_request_list, list.message)).toEqual([]);

    // A tool that takes threadId keeps asking for it.
    const linkedList = yield* call("list_thread_pull_requests", {}, scope).pipe(Effect.flip);
    expect(linkedList.message).toContain("Pass threadId");
    expect(yield* call("list_thread_pull_requests", { threadId: THREAD_ID }, scope)).toMatchObject({
      pullRequests: [],
    });
  }),
);

it.effect.each([
  {
    project: "without a recognised remote",
    repositoryIdentity: null,
    input: PULL_REQUEST,
    says: "no recognised remote",
  },
  {
    project: "without a recognised remote, by number alone",
    repositoryIdentity: null,
    input: { number: 23 },
    says: "no recognised remote",
  },
  {
    project: "on an unknown forge",
    repositoryIdentity: identity("git.example.test", "unknown"),
    input: PULL_REQUEST,
    says: "no known pull request URL shape",
  },
])("pull_request_read in a project $project names no field it rejects", (row) =>
  Effect.gen(function* () {
    const call = yield* makeCall({ repositoryIdentity: row.repositoryIdentity });
    const { tools } = PullRequestsToolkit;

    const read = yield* call("pull_request_read", row.input).pipe(Effect.flip);
    expect(rejectedFieldsNamed(tools.pull_request_read, read.message)).toEqual([]);
    expect(read.message).toContain(row.says);

    // A tool that takes host and url keeps offering them.
    const link = yield* call("link_pull_request", row.input).pipe(Effect.flip);
    expect(link.message).toMatch(/Pass .*url/);
  }),
);

it.effect("pull_request_read still reads a normal checkout and reports an inaccessible PR", () =>
  Effect.gen(function* () {
    const references: Array<unknown> = [];
    const readable = yield* makeCall({
      detail: ({ reference }) => {
        references.push(reference);
        return Effect.succeed({
          ...PULL_REQUEST,
          title: "Demo",
          state: "open",
          isDraft: false,
          headBranch: "feature",
          baseBranch: "main",
          mergeability: "mergeable",
          headSha: "head-1",
          checks: [],
          labels: [],
          reviewers: [],
        } as unknown as PullRequestDetail);
      },
    });
    expect(yield* readable("pull_request_read", PULL_REQUEST)).toMatchObject({
      ...PULL_REQUEST,
      host: "github.com",
      url: "https://github.com/acme/demo/pull/23",
      title: "Demo",
    });
    expect(references).toEqual([{ projectId: PROJECT_ID, host: "github.com", ...PULL_REQUEST }]);

    const inaccessible = yield* makeCall({
      detail: () =>
        Effect.fail(
          new PullRequestOperationError({ operation: "detail", detail: "Not Found (HTTP 404)" }),
        ),
    });
    const refused = yield* inaccessible("pull_request_read", PULL_REQUEST).pipe(Effect.flip);
    expect(refused.message).toContain("Not Found (HTTP 404)");
  }),
);
