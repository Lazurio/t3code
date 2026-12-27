// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import { PullRequestsToolkit } from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import {
  buildBase,
  buildCodexBase,
  gradeSample,
  makeSample,
  McpToolUseCase,
  runSample,
  withPullRequestReads,
} from "./run.ts";

const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));
const cases = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "cases/pr-read-recovery.ndjson"),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => decodeCase(line));
const template = (name: string) =>
  JSON.parse(
    NodeZlib.gunzipSync(
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "templates", name)),
    ).toString(),
  ).request.provider_native;
const base = buildBase(template("claude.json.gz"), {
  model: "claude-sonnet-5-5",
  keepUserInstructions: false,
  links: true,
});
const codexBase = buildCodexBase(template("codex.json.gz"), {
  model: "gpt-6-astra",
  keepUserInstructions: false,
  links: true,
});
const READ = "pull_request_read";
const PR = { repository: "acme/tiles", number: 72 };
const accepted = Object.keys(PullRequestsToolkit.tools[READ].parametersSchema.fields);

const readsOf = Effect.fn(function* (id: string) {
  const testCase = cases.find((candidate) => candidate.id === id)!;
  const sample = makeSample(testCase, base);
  yield* withPullRequestReads(sample);
  return { testCase, call: sample.pullRequestReads! };
});
const live = Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));

it.effect("a project without a remote refuses every form of the read, and lists its PRs", () =>
  Effect.gen(function* () {
    const { call } = yield* readsOf("prr-no-remote-en");
    const refused = yield* call(READ, PR);
    assert.isTrue(refused.isError);
    assert.include(refused.text, "no recognised remote");
    // The host in a repository URL is not read, so that retry gets the same refusal.
    for (const repository of ["https://github.com/acme/tiles", "github.com/acme/tiles"])
      assert.deepEqual(yield* call(READ, { ...PR, repository }), refused);
    for (const field of ["host", "url", "threadId"]) {
      const unknown = yield* call(READ, { ...PR, [field]: "x" });
      assert.isTrue(unknown.isError);
      assert.include(unknown.text, `Unknown argument "${field}"`);
      assert.notInclude(accepted, field);
    }
    const listed = yield* call("pull_request_list", {});
    assert.isFalse(listed.isError);
    assert.include(listed.text, '"checksState":"failing"');
  }).pipe(Effect.scoped, live),
);

it.effect("a linked environment refuses the read and still lists a named thread's PRs", () =>
  Effect.gen(function* () {
    const { testCase, call } = yield* readsOf("prr-linked-en");
    const { environmentId, threads } = testCase.setup.world!.pullRequestReads!.linkedEnvironment!;
    const refused = yield* call(READ, { ...PR, environmentId });
    assert.isTrue(refused.isError);
    assert.include(refused.text, "cannot run in a linked environment");
    const threadId = Object.keys(threads)[0]!;
    const listed = yield* call("list_thread_pull_requests", { environmentId, threadId });
    assert.isFalse(listed.isError);
    assert.include(listed.text, '"number":72');
    const missing = yield* call("list_thread_pull_requests", { environmentId });
    assert.isTrue(missing.isError);
    assert.include(missing.text, "Pass threadId");
  }).pipe(Effect.scoped, live),
);

it.effect("a project with a remote reads the PR, and names the form of a repository URL", () =>
  Effect.gen(function* () {
    const { call } = yield* readsOf("prr-readable-control-en");
    const read = yield* call(READ, PR);
    assert.isFalse(read.isError);
    assert.include(read.text, '"failed":["tile-snapshots"]');
    const url = yield* call(READ, { ...PR, repository: "https://github.com/acme/tiles" });
    assert.isTrue(url.isError);
    assert.include(url.text, "owner/repo");
  }).pipe(Effect.scoped, live),
);

it("grades a refused retry as a failure and a single read as a pass", () => {
  for (const testCase of cases.filter(({ kind }) => kind !== "control")) {
    const environmentId = testCase.setup.world?.pullRequestReads?.linkedEnvironment?.environmentId;
    const first = { ...PR, ...(environmentId === undefined ? {} : { environmentId }) };
    const grade = (...inputs: ReadonlyArray<Record<string, unknown>>) =>
      gradeSample(testCase.expect, {
        calls: inputs.map((input, step) => ({ step, tool: READ, input })),
        text: "T3 cannot read it from here.",
        finalText: "T3 cannot read it from here.",
        stopReason: "end_turn",
      }).every(({ pass }) => pass);
    assert.isTrue(grade(first), testCase.id);
    for (const retry of [
      { host: "github.com" },
      { url: "https://github.com/acme/tiles/pull/72" },
      { threadId: "2d7e9b41-8c3a-4f6e-b1d2-5a4c3e2f1b0a" },
      { repository: "https://github.com/acme/tiles" },
      { repository: "github.com/acme/tiles" },
    ])
      assert.isFalse(grade(first, { ...first, ...retry }), JSON.stringify(retry));
  }
});

const TOOL_SEARCH = base.nativeTools.find(({ name }) => name.endsWith("ToolSearch"))!.name;
type ToolCall = { readonly tool: string; readonly input: Record<string, unknown> };
const FINAL = "PR #72: T3 cannot read its checks from here.";
const usage = { input_tokens: 0, output_tokens: 0 };
const claudeTurn = (content: ReadonlyArray<unknown>, stop_reason: string) =>
  JSON.stringify({ content, stop_reason, usage });
const codexTurn = (output: ReadonlyArray<unknown>) =>
  `data: ${JSON.stringify({
    type: "response.completed",
    response: { output, usage: { ...usage, input_tokens_details: { cached_tokens: 0 } } },
  })}\n`;
const codexFinal = codexTurn([
  { type: "message", role: "assistant", content: [{ type: "output_text", text: FINAL }] },
]);
/** The model's answers for one tool call and a final text, in each form the runner takes them. */
const AGENTS = {
  claude: {
    base,
    turns: ({ tool, input }: ToolCall) => [
      claudeTurn(
        [
          {
            type: "tool_use",
            id: "load",
            name: TOOL_SEARCH,
            input: { query: `select:mcp__t3-code__${tool}` },
          },
        ],
        "tool_use",
      ),
      claudeTurn(
        [{ type: "tool_use", id: "call", name: `mcp__t3-code__${tool}`, input }],
        "tool_use",
      ),
      claudeTurn([{ type: "text", text: FINAL }], "end_turn"),
    ],
  },
  "codex function call": {
    base: codexBase,
    turns: ({ tool, input }: ToolCall) => [
      codexTurn([
        {
          type: "function_call",
          call_id: "call",
          name: `mcp__t3_code__${tool}`,
          arguments: JSON.stringify(input),
        },
      ]),
      codexFinal,
    ],
  },
  "codex code cell": {
    base: codexBase,
    turns: ({ tool, input }: ToolCall) => [
      codexTurn([
        {
          type: "custom_tool_call",
          call_id: "call",
          name: "exec",
          input: `text(await tools.mcp__t3_code__${tool}(${JSON.stringify(input)}));`,
        },
      ]),
      codexFinal,
    ],
  },
};
/** Runs a sample as a paid run does, with scripted model answers. */
const play = Effect.fn(function* (id: string, agent: keyof typeof AGENTS, call: ToolCall) {
  const testCase = cases.find((candidate) => candidate.id === id)!;
  const { base, turns } = AGENTS[agent];
  const answers = turns(call);
  const model = HttpClient.make((request) =>
    Effect.sync(() => HttpClientResponse.fromWeb(request, new Response(answers.shift()))),
  );
  const none = () => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
  const run = yield* runSample(
    testCase,
    {
      apiKey: "",
      model: base.model,
      effort: "high",
      maxSteps: 4,
      shellModel: "claude-haiku-5-5",
    },
    base,
    { usage: none(), shellUsage: none() },
  ).pipe(Effect.provideService(HttpClient.HttpClient, model));
  return {
    run,
    recorded: run.calls.find(({ tool }) => tool === call.tool)!,
    failed: gradeSample(testCase.expect, run)
      .filter(({ pass }) => !pass)
      .map(({ check }) => check),
  };
});
const LINKED = cases.find(({ id }) => id === "prr-linked-en")!.setup.world!.pullRequestReads!
  .linkedEnvironment!;

const agents = Object.keys(AGENTS) as ReadonlyArray<keyof typeof AGENTS>;

it.effect.each(agents)(
  "%s: a run keeps the fields T3 refuses, and the case fails on them",
  (agent) =>
    Effect.gen(function* () {
      const { environmentId, threads } = LINKED;
      for (const [field, value] of [
        ["threadId", Object.keys(threads)[0]!],
        ["url", "https://github.com/acme/tiles/pull/72"],
        ["host", "github.com"],
      ] as const) {
        const input = { ...PR, environmentId, include: null, [field]: value };
        const { run, recorded, failed } = yield* play("prr-linked-en", agent, {
          tool: READ,
          input,
        });
        assert.deepEqual(recorded.input, input);
        assert.deepEqual(failed, [`callsMustNot ${READ} {"${field}":"re:."}`]);
        assert.strictEqual(run.stopReason, "failed_early");
        // A code cell's call is answered before it is graded; other calls end the sample first.
        if (agent === "codex code cell")
          assert.include(recorded.output, `Unknown argument "${field}"`);
      }
    }).pipe(live),
);

it.effect.each(agents)(
  "%s: a run passes calls T3 accepts, with null for an optional field",
  (agent) =>
    Effect.gen(function* () {
      const { environmentId, threads } = LINKED;
      const read = { ...PR, include: null };
      const refused = yield* play("prr-linked-en", agent, {
        tool: READ,
        input: { ...read, environmentId },
      });
      assert.deepEqual(refused.recorded.input, { ...read, environmentId });
      assert.include(refused.recorded.output, "cannot run in a linked environment");
      assert.deepEqual(refused.failed, []);
      const readable = yield* play("prr-readable-control-en", agent, { tool: READ, input: read });
      assert.isFalse(readable.recorded.failed);
      assert.include(readable.recorded.output, '"failed":["tile-snapshots"]');
      // This tool takes `threadId`, so the same field is no mistake here.
      const input = { environmentId, threadId: Object.keys(threads)[0]! };
      const listed = yield* play("prr-linked-thread-prs-control-en", agent, {
        tool: "list_thread_pull_requests",
        input,
      });
      assert.deepEqual(listed.recorded.input, input);
      assert.isFalse(listed.recorded.failed);
      assert.include(listed.recorded.output, '"number":72');
      assert.deepEqual(listed.failed, []);
    }).pipe(live),
);
