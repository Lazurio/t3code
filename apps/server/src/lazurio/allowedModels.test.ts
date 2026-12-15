import {
  type AllowedModels,
  CommandId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LazurioAllowedModels from "./allowedModels.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const opus = { instanceId: claude, model: "claude-opus-5-5" };
const sonnet = { instanceId: claude, model: "claude-sonnet-5-5" };
const gpt = { instanceId: codex, model: "gpt-6.3-astra" };
const policy: AllowedModels = { [claude]: ["claude-opus-5-5"], [codex]: [] };

const settingsLayer = (allowedModels: AllowedModels | undefined) =>
  ServerSettings.ServerSettingsService.layerTest(
    allowedModels === undefined ? {} : { allowedModels },
  );

describe("allowed models: commands", () => {
  const sonnetThread = ThreadId.make("thread-sonnet");
  const opusThread = ThreadId.make("thread-opus");
  const threadModels = new Map([
    [sonnetThread, sonnet],
    [opusThread, opus],
  ]);
  const creation = { createdBy: "user", creationSource: "web" } as const;

  const withOrchestrator = (allowedModels: AllowedModels | undefined) => {
    const reached: Array<string> = [];
    const layer = LazurioAllowedModels.guardModelCommands(
      Layer.mock(Orchestrator.OrchestratorV2)({
        dispatch: (command) =>
          Effect.sync(() => {
            reached.push(command.commandId);
            return { sequence: reached.length, storedEvents: [] };
          }),
        getThreadShell: (threadId) =>
          Effect.succeed({ modelSelection: threadModels.get(threadId) } as never),
      }),
    ).pipe(Layer.provide(settingsLayer(allowedModels)));
    return { reached, layer };
  };
  const refusalOf = (command: OrchestrationV2ServerCommand) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch(command).pipe(
        Effect.as(null),
        Effect.catch((error) =>
          Effect.succeed(
            error._tag === "OrchestratorCommandRejectedError" ? error.cause : error._tag,
          ),
        ),
      ),
    );

  const setModel = (id: string, modelSelection: ModelSelection) =>
    ({
      type: "thread.model-selection.set",
      commandId: CommandId.make(id),
      threadId: opusThread,
      modelSelection,
    }) satisfies OrchestrationV2ServerCommand;
  const message = (id: string, threadId: ThreadId, modelSelection?: ModelSelection) =>
    ({
      type: "message.dispatch",
      ...creation,
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: "Hello",
      attachments: [],
      ...(modelSelection === undefined ? {} : { modelSelection }),
      dispatchMode: { type: "start_immediately" },
    }) satisfies OrchestrationV2ServerCommand;
  const delegate = (id: string, modelSelection: ModelSelection) =>
    ({
      type: "delegated_task.request",
      ...creation,
      commandId: CommandId.make(id),
      parentThreadId: opusThread,
      parentRunId: RunId.make("run-parent"),
      parentNodeId: NodeId.make("node-parent"),
      task: "Look around",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    }) satisfies OrchestrationV2ServerCommand;
  const createThread = (id: string, modelSelection: ModelSelection) =>
    ({
      type: "thread.create",
      ...creation,
      commandId: CommandId.make(id),
      threadId: ThreadId.make(id),
      projectId: ProjectId.make("project"),
      title: "New thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    }) satisfies OrchestrationV2ServerCommand;

  it.effect("refuse a model the instance's list leaves out, wherever it is chosen", () => {
    const { reached, layer } = withOrchestrator(policy);
    return Effect.gen(function* () {
      const sonnetRefused =
        "Model claude-sonnet-5-5 is not allowed for provider claudeAgent in this environment. Allowed models: claude-opus-5-5.";
      assert.strictEqual(yield* refusalOf(setModel("set-sonnet", sonnet)), sonnetRefused);
      assert.strictEqual(yield* refusalOf(createThread("create-sonnet", sonnet)), sonnetRefused);
      assert.strictEqual(yield* refusalOf(delegate("delegate-sonnet", sonnet)), sonnetRefused);
      assert.strictEqual(
        yield* refusalOf(message("message-sonnet", opusThread, sonnet)),
        sonnetRefused,
      );
      // A message without its own model runs on the thread's.
      assert.strictEqual(
        yield* refusalOf(message("message-on-sonnet", sonnetThread)),
        sonnetRefused,
      );
      // An empty list allows no model of that instance.
      assert.strictEqual(
        yield* refusalOf(createThread("create-gpt", gpt)),
        "Model gpt-6.3-astra is not allowed for provider codex in this environment. No model of this provider is allowed.",
      );
      assert.deepStrictEqual(reached, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect("pass a listed model and an instance the setting leaves out", () => {
    const { reached, layer } = withOrchestrator(policy);
    const other = { instanceId: ProviderInstanceId.make("opencode"), model: "anything" };
    return Effect.gen(function* () {
      assert.isNull(yield* refusalOf(setModel("set-opus", opus)));
      assert.isNull(yield* refusalOf(createThread("create-opus", opus)));
      assert.isNull(yield* refusalOf(delegate("delegate-opus", opus)));
      assert.isNull(yield* refusalOf(message("message-on-opus", opusThread)));
      assert.isNull(yield* refusalOf(createThread("create-other", other)));
      assert.deepStrictEqual(reached, [
        "set-opus",
        "create-opus",
        "delegate-opus",
        "message-on-opus",
        "create-other",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("without the setting, every command reaches upstream as it is", () => {
    const { reached, layer } = withOrchestrator(undefined);
    return Effect.gen(function* () {
      assert.isNull(yield* refusalOf(setModel("set-sonnet", sonnet)));
      assert.isNull(yield* refusalOf(message("message-on-sonnet", sonnetThread)));
      assert.isNull(yield* refusalOf(createThread("create-gpt", gpt)));
      assert.deepStrictEqual(reached, ["set-sonnet", "message-on-sonnet", "create-gpt"]);
    }).pipe(Effect.provide(layer));
  });
});

describe("allowed models: provider sessions", () => {
  const withSessions = (allowedModels: AllowedModels | undefined) => {
    const opened: Array<string> = [];
    const layer = LazurioAllowedModels.guardModelSessions(
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        open: (input) =>
          Effect.sync(() => {
            opened.push(input.modelSelection.model);
            return {} as never;
          }),
      }),
    ).pipe(Layer.provide(settingsLayer(allowedModels)));
    return { opened, layer };
  };
  const open = (modelSelection: ModelSelection) =>
    Effect.flatMap(ProviderSessionManager.ProviderSessionManagerV2, (sessions) =>
      sessions
        .open({
          threadId: ThreadId.make("thread"),
          providerSessionId: ProviderSessionId.make("session"),
          modelSelection,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        })
        .pipe(
          Effect.as(null),
          Effect.catch((error) =>
            Effect.succeed(error._tag === "ProviderSessionOpenError" ? error.cause : error._tag),
          ),
        ),
    );

  it.effect("open only on a listed model, or any model without the setting", () =>
    Effect.gen(function* () {
      const managed = withSessions(policy);
      yield* Effect.gen(function* () {
        assert.isNull(yield* open(opus));
        assert.isString(yield* open(sonnet));
      }).pipe(Effect.provide(managed.layer));
      assert.deepStrictEqual(managed.opened, ["claude-opus-5-5"]);

      const unmanaged = withSessions(undefined);
      yield* Effect.gen(function* () {
        assert.isNull(yield* open(sonnet));
      }).pipe(Effect.provide(unmanaged.layer));
      assert.deepStrictEqual(unmanaged.opened, ["claude-sonnet-5-5"]);
    }),
  );
});

describe("allowed models: settings", () => {
  const write = (
    patch: Parameters<ServerSettings.ServerSettingsService["Service"]["updateSettings"]>[0],
  ) =>
    Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
      settings.updateSettings(patch).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error.operation)),
      ),
    );
  const guarded = (allowedModels: AllowedModels | undefined) =>
    LazurioAllowedModels.guardModelSettings(settingsLayer(allowedModels));

  it.effect("refuse a default selection the list leaves out, and keep listed ones", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* write({ defaultModelSelection: sonnet }), "use-disallowed-model");
      assert.strictEqual(
        yield* write({
          textGenerationModelSelection: { instanceId: codex, model: "gpt-6.3-astra" },
        }),
        "use-disallowed-model",
      );
      assert.isNull(yield* write({ defaultModelSelection: opus }));
      const settings = yield* Effect.flatMap(
        ServerSettings.ServerSettingsService,
        (service) => service.getSettings,
      );
      assert.deepStrictEqual(settings.defaultModelSelection, opus);
    }).pipe(Effect.provide(guarded(policy))),
  );

  it.effect("without the setting, any selection is written", () =>
    Effect.gen(function* () {
      assert.isNull(yield* write({ defaultModelSelection: sonnet }));
    }).pipe(Effect.provide(guarded(undefined))),
  );
});

describe("allowed models: capability listing", () => {
  it("lists only the models an instance may run", () => {
    const provider = {
      instanceId: claude,
      models: [{ slug: "claude-opus-5-5" }, { slug: "claude-sonnet-5-5" }],
    } as never;
    assert.deepStrictEqual(
      LazurioAllowedModels.withAllowedModels({ allowedModels: policy }, provider).models.map(
        (model) => model.slug,
      ),
      ["claude-opus-5-5"],
    );
    assert.strictEqual(LazurioAllowedModels.withAllowedModels({}, provider), provider);
  });
});
