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

import { PullRequestsToolkit } from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { buildBase, gradeSample, makeSample, McpToolUseCase, withPullRequestReads } from "./run.ts";

const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));
const cases = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "cases/pr-read-recovery.ndjson"),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => decodeCase(line));
const base = buildBase(
  JSON.parse(
    NodeZlib.gunzipSync(
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "templates/claude.json.gz")),
    ).toString(),
  ).request.provider_native,
  { model: "claude-sonnet-5-5", keepUserInstructions: false, links: true },
);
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
