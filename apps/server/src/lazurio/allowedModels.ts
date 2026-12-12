/**
 * Lazurio overlay: decorators that refuse a model the setting `allowedModels` leaves out wherever
 * one is chosen or run. Without the setting, or for an instance it leaves out, each passes
 * upstream's call through unchanged.
 */
import {
  type AllowedModels,
  disallowedModelMessage,
  isModelAllowed,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
  type ServerSettings,
  ServerSettingsError,
  TextGenerationError,
  type ThreadId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

type Selection = Pick<ModelSelection, "instanceId" | "model">;

/** The refusal for `selection`, or null when it may run. */
const modelRefusal = (
  allowedModels: AllowedModels | undefined,
  selection: Selection | undefined,
): string | null =>
  selection === undefined || isModelAllowed(allowedModels, selection)
    ? null
    : disallowedModelMessage(allowedModels, selection);

/** A provider snapshot that lists only the models it may run. */
export const withAllowedModels = (
  settings: Pick<ServerSettings, "allowedModels">,
  provider: ServerProvider,
): ServerProvider =>
  settings.allowedModels?.[provider.instanceId] === undefined
    ? provider
    : {
        ...provider,
        models: provider.models.filter((model) =>
          isModelAllowed(settings.allowedModels, {
            instanceId: provider.instanceId,
            model: model.slug,
          }),
        ),
      };

/**
 * The model a command would run. A message without its own model runs on the thread's, so the
 * thread's current model is checked too.
 */
const commandSelection = (
  command: OrchestrationV2ServerCommand,
  threadSelection: (threadId: ThreadId) => Effect.Effect<Selection | undefined>,
): Effect.Effect<Selection | undefined> => {
  switch (command.type) {
    case "thread.create":
    case "thread.model-selection.set":
    case "provider.switch":
    case "delegated_task.request":
    case "queued-run.edit":
      return Effect.succeed(command.modelSelection);
    case "message.dispatch":
      return command.modelSelection === undefined
        ? threadSelection(command.threadId)
        : Effect.succeed(command.modelSelection);
    default:
      return Effect.undefined;
  }
};

export const guardModelCommands = <E, R>(live: Layer.Layer<Orchestrator.OrchestratorV2, E, R>) =>
  Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettingsService.ServerSettingsService;
      const threadSelection = (threadId: ThreadId) =>
        orchestrator.getThreadShell(threadId).pipe(
          Effect.map((thread) => thread?.modelSelection),
          // Upstream answers for a thread it cannot read.
          Effect.orElseSucceed(() => undefined),
        );
      return Orchestrator.OrchestratorV2.of({
        ...orchestrator,
        dispatch: Effect.fn("LazurioAllowedModels.dispatch")(function* (command) {
          const { allowedModels } = yield* settings.getSettings.pipe(
            Effect.orElseSucceed((): Pick<ServerSettings, "allowedModels"> => ({})),
          );
          if (allowedModels !== undefined) {
            const refusal = modelRefusal(
              allowedModels,
              yield* commandSelection(command, threadSelection),
            );
            if (refusal !== null) {
              return yield* new Orchestrator.OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                cause: refusal,
              });
            }
          }
          return yield* orchestrator.dispatch(command);
        }),
      });
    }),
  ).pipe(Layer.provide(live));

/** No provider session opens on a model the setting leaves out, whatever started the run. */
export const guardModelSessions = <E, R>(
  live: Layer.Layer<ProviderSessionManager.ProviderSessionManagerV2, E, R>,
) =>
  Layer.effect(
    ProviderSessionManager.ProviderSessionManagerV2,
    Effect.gen(function* () {
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const settings = yield* ServerSettingsService.ServerSettingsService;
      return ProviderSessionManager.ProviderSessionManagerV2.of({
        ...sessions,
        open: Effect.fn("LazurioAllowedModels.openSession")(function* (input) {
          const { allowedModels } = yield* settings.getSettings.pipe(
            Effect.orElseSucceed((): Pick<ServerSettings, "allowedModels"> => ({})),
          );
          const refusal = modelRefusal(allowedModels, input.modelSelection);
          if (refusal !== null) {
            return yield* new ProviderSessionManager.ProviderSessionOpenError({
              instanceId: input.modelSelection.instanceId,
              providerSessionId: input.providerSessionId,
              cause: refusal,
            });
          }
          return yield* sessions.open(input);
        }),
      });
    }),
  ).pipe(Layer.provide(live));

export const guardModelTextGeneration = <A, E, R>(
  live: Layer.Layer<A | TextGeneration.TextGeneration, E, R>,
) =>
  Layer.effect(
    TextGeneration.TextGeneration,
    Effect.gen(function* () {
      const generation = yield* TextGeneration.TextGeneration;
      const settings = yield* ServerSettingsService.ServerSettingsService;
      const guard =
        <I extends { readonly modelSelection: ModelSelection }, A>(
          operation: keyof typeof generation,
          run: (input: I) => Effect.Effect<A, TextGenerationError>,
        ) =>
        (input: I) =>
          settings.getSettings.pipe(
            Effect.orElseSucceed((): Pick<ServerSettings, "allowedModels"> => ({})),
            Effect.flatMap(({ allowedModels }) => {
              const refusal = modelRefusal(allowedModels, input.modelSelection);
              return refusal === null
                ? run(input)
                : Effect.fail(new TextGenerationError({ operation, detail: refusal }));
            }),
          );
      return TextGeneration.TextGeneration.of({
        generateTranscriptionPostProcessing: guard(
          "generateTranscriptionPostProcessing",
          generation.generateTranscriptionPostProcessing,
        ),
        generateCommitMessage: guard("generateCommitMessage", generation.generateCommitMessage),
        generatePrContent: guard("generatePrContent", generation.generatePrContent),
        generateBranchName: guard("generateBranchName", generation.generateBranchName),
        generateThreadTitle: guard("generateThreadTitle", generation.generateThreadTitle),
        generateReviewGuide: guard("generateReviewGuide", generation.generateReviewGuide),
      });
    }),
    // Upstream's layer also provides the text generators it builds; the guarded service wins.
  ).pipe(Layer.provideMerge(live));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Every model selection setting, top level and per project, by its dot path. */
const settingSelections = (settings: ServerSettings): ReadonlyMap<string, Selection> => {
  const found = new Map<string, Selection>();
  const collect = (prefix: string, tree: unknown) => {
    if (!isRecord(tree)) return;
    for (const [key, value] of Object.entries(tree)) {
      if (
        key.endsWith("ModelSelection") &&
        isRecord(value) &&
        typeof value.instanceId === "string" &&
        typeof value.model === "string"
      ) {
        found.set(`${prefix}${key}`, value as unknown as Selection);
      }
    }
  };
  collect("", settings);
  for (const [projectId, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    collect(`projectSettingsOverrides.${projectId}.`, overrides);
  }
  return found;
};

/**
 * The refusal for a settings change from `current` to `next`: a model selection it sets or changes
 * to a model the setting leaves out. A stored selection the write leaves alone stays; using it is
 * refused where it runs.
 */
const settingsRefusal = (current: ServerSettings, next: ServerSettings): string | null => {
  const allowedModels = next.allowedModels;
  if (allowedModels === undefined) return null;
  const before = settingSelections(current);
  for (const [path, selection] of settingSelections(next)) {
    const previous = before.get(path);
    if (previous?.instanceId === selection.instanceId && previous.model === selection.model) {
      continue;
    }
    const refusal = modelRefusal(allowedModels, selection);
    if (refusal !== null) return refusal;
  }
  return null;
};

/**
 * Upstream's settings service from `live`, which refuses a write that would choose a model the
 * setting leaves out. The check reads the settings just before the write, outside upstream's write
 * lock; a concurrent change between the two can only be another write this check also vets.
 */
export const guardModelSettings = <E, R>(
  live: Layer.Layer<ServerSettingsService.ServerSettingsService, E, R>,
) =>
  Layer.effect(
    ServerSettingsService.ServerSettingsService,
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService.ServerSettingsService;
      const vet = (apply: (current: ServerSettings) => ServerSettings) =>
        Effect.flatMap(settings.getSettings, (current) => {
          const refusal = settingsRefusal(current, apply(current));
          return refusal === null
            ? Effect.void
            : Effect.fail(
                new ServerSettingsError({
                  settingsPath: "allowedModels",
                  operation: "use-disallowed-model",
                  detail: refusal,
                }),
              );
        });
      const { updateSettingsWith } = settings;
      return ServerSettingsService.ServerSettingsService.of({
        ...settings,
        updateSettings: Effect.fn("LazurioAllowedModels.updateSettings")(function* (patch) {
          yield* vet((current) => applyServerSettingsPatch(current, patch));
          return yield* settings.updateSettings(patch);
        }),
        updateProviderInstance: Effect.fn("LazurioAllowedModels.updateProviderInstance")(
          function* (mutation, patch) {
            if (patch !== undefined)
              yield* vet((current) => applyServerSettingsPatch(current, patch));
            return yield* settings.updateProviderInstance(mutation, patch);
          },
        ),
        ...(updateSettingsWith === undefined
          ? {}
          : {
              updateSettingsWith: (apply) => Effect.andThen(vet(apply), updateSettingsWith(apply)),
            }),
      });
    }),
  ).pipe(Layer.provide(live));
