/**
 * T3's real pull request read tools over a world the case describes, so their results and refusals
 * are the checkout's. The forge and the thread store are the eval's. A call to a linked environment
 * goes through T3's own PeerForwarding and PeerMcpClient to a second registration of the same
 * tools, whose caller has no thread, as `/mcp` gives a linked environment's request.
 */
import {
  EnvironmentId,
  type OrchestrationProjectShell,
  ProjectId,
  ProviderInstanceId,
  PeerLinkError,
  type PullRequestActivity,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestListEntry,
  PullRequestOperationError,
  type PullRequestReviewGuideResult,
  type PullRequestState,
  SourceControlProviderKind,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- the eval calls the tools McpHttpServer registered and registers none.
import { McpSchema, McpServer } from "effect/ai";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as GitManager from "../../apps/server/src/git/GitManager.ts";
import * as McpHttpServer from "../../apps/server/src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../../apps/server/src/mcp/McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "../../apps/server/src/mcp/toolkits/pullRequests/handlers.ts";
import { PullRequestsToolkit } from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import * as Orchestrator from "../../apps/server/src/orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../apps/server/src/orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../apps/server/src/peer/PeerForwarding.ts";
import * as PeerLinks from "../../apps/server/src/peer/PeerLinks.ts";
import * as PeerMcpClient from "../../apps/server/src/peer/PeerMcpClient.ts";
import * as ProjectService from "../../apps/server/src/project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../../apps/server/src/pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../apps/server/src/pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../apps/server/src/pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import * as WorkspaceFolders from "../../apps/server/src/workspace/WorkspaceFolders.ts";

/** `world.pullRequestReads`: what the thread and its linked environment hold. */
export const PullRequestReadsWorld = Schema.Struct({
  /**
   * false: the project's folder holds several repositories and is none itself, so T3 lists its pull
   * request tools but has no host for a PR named by number.
   */
  projectRemote: Schema.Boolean,
  /** A linked environment with a checkout of the repository, and the PRs linked to its threads. */
  linkedEnvironment: Schema.optional(
    Schema.Struct({
      environmentId: Schema.String,
      label: Schema.String,
      threads: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
    }),
  ),
});
type PullRequestReadsWorld = typeof PullRequestReadsWorld.Type;

/** A PR on the forge, as the case's world has it. */
export interface ForgePullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: PullRequestState;
  readonly headBranch: string;
  readonly headSha: string;
  readonly checks: ReadonlyArray<PullRequestCheck & { readonly log: string }>;
}

const PULL_REQUEST_READS = [
  "pull_request_read",
  "pull_request_list",
  "list_thread_pull_requests",
  "read_pull_request_guide",
  "ci_logs",
] as const;
export const isPullRequestRead = (tool: string) =>
  (PULL_REQUEST_READS as ReadonlyArray<string>).includes(tool);

const HERE = EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
const CALLER = ThreadId.make("mcp-tool-use-eval");
const PROJECT = ProjectId.make("project-acme-app");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const AT = "2026-10-27T10:00:00.000Z";
const capabilities = new Set<McpInvocationContext.McpCapability>([
  "orchestration",
  "pull-requests",
]);

const RpcRequest = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.String,
    params: Schema.optional(
      Schema.Struct({
        name: Schema.optional(Schema.String),
        arguments: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
);
const decodeRpcRequest = Schema.decodeUnknownEffect(RpcRequest);

/** One environment's registered tools: a repository, its forge, and the threads it holds. */
const makeEnvironment = Effect.fn("evaluateMcpToolUse.makePullRequestEnvironment")(
  function* (options: {
    readonly repository: string;
    readonly remote: boolean;
    readonly pullRequests: ReadonlyArray<ForgePullRequest>;
    /** The PR numbers linked to a thread here; undefined when no such thread is. */
    readonly linkedTo: (threadId: string) => ReadonlyArray<number> | undefined;
    readonly scope: McpInvocationContext.McpInvocationScope;
    readonly forwarding: Layer.Layer<PeerForwarding.PeerForwarding>;
  }) {
    const { repository } = options;
    const [owner = "", name = ""] = repository.split("/");
    const project: OrchestrationProjectShell = {
      id: PROJECT,
      title: name,
      workspaceRoot: "/home/user/acme",
      defaultModelSelection: null,
      scripts: [],
      repositoryIdentity: options.remote
        ? {
            canonicalKey: `github.com/${repository}`,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: `git@github.com:${repository}.git`,
            },
            provider: SourceControlProviderKind.make("github"),
            displayName: repository,
            owner,
            name,
          }
        : null,
      createdAt: AT,
      updatedAt: AT,
    };
    const urlOf = (number: number) => `https://github.com/${repository}/pull/${number}`;
    const find = (operation: string, ref: { repository: string; number: number }) => {
      const found = options.pullRequests.find(
        (pr) =>
          pr.number === ref.number && ref.repository.toLowerCase() === repository.toLowerCase(),
      );
      return found === undefined
        ? Effect.fail(new PullRequestOperationError({ operation, detail: "Not Found (HTTP 404)" }))
        : Effect.succeed(found);
    };
    const linkOf = (pr: ForgePullRequest): ThreadPullRequestLink => ({
      host: "github.com",
      repository,
      number: pr.number,
      url: urlOf(pr.number),
      source: "agent",
      linkedAt: AT,
      snapshot: {
        state: pr.state,
        title: pr.title,
        headBranch: pr.headBranch,
        baseBranch: "main",
        isDraft: false,
        updatedAt: AT,
        syncedAt: AT,
      },
      stack: null,
    });
    const failing = (check: PullRequestCheck) =>
      check.status === "failure" || check.status === "cancelled";
    const services = Layer.mergeAll(
      Layer.mock(PullRequestWatchService.PullRequestWatchService)({}),
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
      Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({
        get: (ref) =>
          Effect.map(
            find("detail", ref),
            (pr) =>
              ({
                guide: null,
                run: null,
                currentHeadSha: pr.headSha,
              }) as unknown as PullRequestReviewGuideResult,
          ),
      }),
      Layer.mock(ProjectService.ProjectService)({ listShells: () => Effect.succeed([project]) }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadShell: (id) => {
          const linked = options.linkedTo(id);
          return Effect.succeed(
            linked === undefined
              ? null
              : {
                  ...liveThreadShell(id),
                  projectId: PROJECT,
                  pullRequests: options.pullRequests
                    .filter((pr) => linked.includes(pr.number))
                    .map(linkOf),
                },
          );
        },
      }),
      Layer.mock(PullRequestService.PullRequestService)({
        addressedProject: () => Effect.succeed(project),
        activity: () =>
          Effect.succeed({ comments: [], reviewThreads: [] } as unknown as PullRequestActivity),
        diff: () => Effect.succeed({ patch: "", truncated: false, nextCursor: null } as never),
        checkLogs: (input) =>
          Effect.map(find("checkLogs", input), ({ checks }) =>
            checks
              .filter((check) =>
                input.check === undefined ? failing(check) : check.name === input.check,
              )
              .map((check) => ({
                name: check.name,
                url: null,
                log: check.log,
                truncated: false,
                detail: null,
              })),
          ),
        // A project of several repositories lists the PRs of each one it tracks.
        list: (input) =>
          Effect.succeed({
            viewers: {},
            providers: [],
            entries: options.pullRequests
              .filter((pr) => input.state === "all" || input.state === pr.state)
              .map(
                (pr) =>
                  ({
                    number: pr.number,
                    title: pr.title,
                    url: urlOf(pr.number),
                    author: { login: "user" },
                    headBranch: pr.headBranch,
                    baseBranch: "main",
                    state: pr.state,
                    isDraft: false,
                    checksState: pr.checks.some(failing) ? "failing" : "passing",
                    updatedAt: AT,
                  }) as unknown as PullRequestListEntry,
              ),
            errors: [],
            truncated: false,
            nextCursors: {},
          }),
      }),
      Layer.mock(GitManager.GitManager)({
        pullRequestDetail: ({ reference }) =>
          typeof reference === "string"
            ? Effect.die("T3 reads a PR by its reference.")
            : Effect.map(
                find("detail", reference),
                (pr) =>
                  ({
                    title: pr.title,
                    state: pr.state,
                    isDraft: false,
                    author: { login: "user" },
                    headBranch: pr.headBranch,
                    baseBranch: "main",
                    headSha: pr.headSha,
                    mergeability: "mergeable",
                    behindBy: 0,
                    autoMergeEnabled: false,
                    body: "",
                    checks: pr.checks.map(({ log: _, ...check }) => check),
                  }) as unknown as PullRequestDetail,
              ),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed({ ...liveThreadShell(id), projectId: PROJECT, providerInstanceId }),
      }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(7)),
      ),
      ServerSettings.layerTest(),
      NodeServices.layer,
      options.forwarding,
    );
    const context = yield* Layer.build(
      McpHttpServer.toolkitRegistration(PullRequestsToolkit, PullRequestsHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(services),
      ),
    );
    type Entry = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];
    // The registry keeps each tool's handler; its public type lists only definitions.
    const tools = Context.get(context, McpServer.McpServer).tools as ReadonlyArray<Entry>;
    const request = McpSchema.McpRequestContext.of({
      clientId: 0,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
    });
    return Effect.fn("evaluateMcpToolUse.pullRequestCall")(function* (
      toolName: string,
      input: unknown,
    ) {
      const entry = tools.find((tool) => tool.tool.name === toolName);
      if (entry === undefined) return yield* Effect.die(new Error(`T3 has no ${toolName}.`));
      const result = yield* entry
        .handle(input)
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, options.scope),
          Effect.provideService(McpSchema.McpRequestContext, request),
        );
      if (!("content" in result))
        return yield* Effect.die(new Error(`${toolName} asked for input.`));
      const text = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      if (text === "Tool execution failed due to an internal server error.") {
        return yield* Effect.die(new Error(`${toolName} hit a defect in T3 or the eval.`));
      }
      return { text, isError: result.isError === true };
    });
  },
);

/** T3's forwarding to one linked environment, whose `/mcp` is `peer`. */
const forwardingTo = (
  { environmentId, label }: NonNullable<PullRequestReadsWorld["linkedEnvironment"]>,
  peer: Effect.Success<ReturnType<typeof makeEnvironment>>,
): Layer.Layer<PeerForwarding.PeerForwarding> => {
  const url = "https://peer.example";
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const reply = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(body === undefined ? "" : JSON.stringify(body), {
            status,
            headers: { "mcp-session-id": "mcp-tool-use-eval" },
          }),
        );
      if (request.body._tag !== "Uint8Array") return yield* Effect.die("T3 posts JSON text.");
      const { method, params } = yield* decodeRpcRequest(
        new TextDecoder().decode(request.body.body),
      ).pipe(Effect.orDie);
      if (method === "initialize") return reply(200, { result: {} });
      if (method !== "tools/call") return reply(202, undefined);
      return yield* peer(params?.name ?? "", params?.arguments).pipe(
        Effect.match({
          onSuccess: ({ text, isError }) =>
            reply(200, { result: { isError, content: [{ type: "text", text }] } }),
          onFailure: ({ message }) => reply(200, { error: { code: -32602, message } }),
        }),
      );
    }),
  );
  const target = EnvironmentId.make(environmentId);
  const links = Layer.mock(PeerLinks.PeerLinks)({
    enabled: Effect.succeed(true),
    resolve: (id): Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError> =>
      id === target
        ? Effect.succeed({
            link: {
              environmentId: target,
              label,
              urls: [url],
              access: "full-access",
              linkedAt: DateTime.makeUnsafe(0),
              expiresAt: DateTime.makeUnsafe("2026-12-18T09:00:00.000Z"),
              lastReachedAt: null,
              lastError: null,
            },
            url,
            token: "",
            capabilities: {} as never,
          })
        : Effect.fail(
            new PeerLinkError({
              reason: "unknown_link",
              message: `This environment is not linked to ${id}. t3_environment_links lists the linked ones.`,
            }),
          ),
    recordOutcome: () => Effect.void,
  });
  return PeerForwarding.layer.pipe(
    Layer.provide(PeerMcpClient.layer),
    Layer.provide(
      Layer.mergeAll(
        links,
        Layer.succeed(HttpClient.HttpClient, http),
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), providerInstanceId }),
        }),
      ),
    ),
  );
};

/** Calls T3's pull request reads as the case's thread. `linked` says which PRs it has by then. */
export const makePullRequestReads = Effect.fn("evaluateMcpToolUse.makePullRequestReads")(
  function* (options: {
    readonly world: PullRequestReadsWorld;
    readonly repository: string;
    readonly pullRequests: ReadonlyArray<ForgePullRequest>;
    readonly linked: () => ReadonlyArray<number>;
  }) {
    const { world, repository, pullRequests } = options;
    const base = { requestNamespace: "mcp-tool-use-eval", capabilities, issuedAt: 0 };
    const linkedEnvironment = world.linkedEnvironment;
    const forwarding =
      linkedEnvironment === undefined
        ? Layer.mock(PeerForwarding.PeerForwarding)({})
        : forwardingTo(
            linkedEnvironment,
            yield* makeEnvironment({
              repository,
              remote: true,
              pullRequests,
              linkedTo: (id) => linkedEnvironment.threads[id],
              scope: {
                ...base,
                environmentId: EnvironmentId.make(linkedEnvironment.environmentId),
                thread: undefined,
                client: {
                  sessionId: "mcp-tool-use-eval",
                  label: "T3 Code",
                  access: "full-access",
                  linked: true,
                },
                linkedEnvironments: true,
              },
              forwarding: Layer.mock(PeerForwarding.PeerForwarding)({}),
            }),
          );
    const call = yield* makeEnvironment({
      repository,
      remote: world.projectRemote,
      pullRequests,
      linkedTo: (id) => (id === CALLER ? options.linked() : undefined),
      scope: {
        ...base,
        environmentId: HERE,
        thread: { threadId: CALLER, providerSessionId: "mcp-tool-use-eval", providerInstanceId },
        client: undefined,
        linkedEnvironments: linkedEnvironment !== undefined,
      },
      forwarding,
    });
    // An MCP client shows a protocol error, such as bad parameters, as the tool's error.
    return (
      tool: string,
      input: unknown,
    ): Effect.Effect<{ readonly text: string; readonly isError: boolean }> =>
      call(tool, input).pipe(
        Effect.catch((error) => Effect.succeed({ text: error.message, isError: true })),
      );
  },
);
export type PullRequestReads = Effect.Success<ReturnType<typeof makePullRequestReads>>;
