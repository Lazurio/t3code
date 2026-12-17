/**
 * Lazurio overlay (LazurioPlatform F51, root decision 0201): `t3 lazurio`. Machines checks its
 * `capabilities` (contract version 1); the Platform runs `model`, the Launchpad `providers` and
 * `pairing`, and agents `buddy thread` and `buddy signal` (buddySurfaceCli.ts), so the output is a
 * contract that cli.test.ts pins.
 */
import {
  type AuthEnvironmentScope,
  AuthRelayWriteScope,
  AuthStandardClientScopes,
  ModelSelection,
  type ProjectId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, CliError, Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import { DurationFromString, projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import { formatIssuedPairingCredential } from "../cliAuthFormat.ts";
import { buddyCommand } from "./buddySurfaceCli.ts";
import {
  exportThreadHistory,
  recoverPendingHistoryRestore,
  restoreThreadHistory,
} from "./historyRecovery.ts";
import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import {
  MODEL_RECOMMENDATION_ROUTE,
  ModelRecommendationRequest,
  readModelRecommendationRecord,
} from "./modelRecommendation.ts";
import {
  NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS,
  NATIVE_LEASE_MAX_EXTEND_SECONDS,
  extendNativeLeaseSessions,
  formatNativeLeasePairingSubject,
  isValidNativeLeaseAbsoluteExpiry,
  isValidNativeLeaseId,
  nativeLeaseSessionTtlSecondsFromDuration,
  parseStrictUtcIsoTimestampMs,
  parseNativeLeaseV1TimestampMs,
} from "./nativeLease.ts";
import {
  PROVIDER_REFRESH_ROUTE,
  PROVIDER_REFRESH_SCOPES,
  ProviderRefreshRequest,
} from "./providerRefresh.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeModelRecommendationRequest = Schema.decodeEffect(
  Schema.fromJsonString(ModelRecommendationRequest),
);
const decodeProviderRefreshRequest = Schema.decodeEffect(
  Schema.fromJsonString(ProviderRefreshRequest),
);
// The offline read takes from `settings.json` only the projects' overrides, and of the Folder
// project's only its model, so the rest of the file, which only the server reads, never fails it.
const decodePersistedProjectOverrides = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({
      projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const decodeProjectModelOverride = Schema.decodeUnknownOption(
  Schema.Struct({ defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)) }),
);

class RunningServiceCommandError extends Schema.TaggedError<RunningServiceCommandError>()(
  "RunningServiceCommandError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

/**
 * Post `body` to `route` on this Environment's running T3 service with a session issued for this
 * call alone, revoked afterwards, and print the service's answer as it is. Never an offline
 * fallback: without the running service nothing changes.
 */
const postToRunningService = Effect.fn("LazurioCli.postToRunningService")(function* (
  flags: { readonly baseDir: Option.Option<string> },
  call: {
    readonly route: string;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly body: unknown;
    readonly label: string;
    readonly timeout: Duration.Input;
    readonly notRunning: string;
    /** The error for an answer other than 200, given its status and body. */
    readonly refused: (status: number, body: string) => string;
  },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  // The Platform and the Launchpad parse what this prints, so no log line may precede it.
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  const state = yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(state) || !isProcessAlive(state.value.pid))
    return yield* new RunningServiceCommandError({ detail: call.notRunning });
  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const client = yield* HttpClient.HttpClient;
    const output = yield* Effect.acquireUseRelease(
      auth.issueSession({ scopes: call.scopes, label: call.label }),
      (issued) =>
        Effect.gen(function* () {
          const headers = { authorization: `Bearer ${issued.token}` };
          const response = yield* client.post(`${state.value.origin}${call.route}`, {
            headers,
            body: yield* HttpBody.json(call.body),
          });
          if (response.status !== 200)
            return yield* new RunningServiceCommandError({
              detail: call.refused(response.status, yield* response.text),
            });
          return yield* response.json;
        }).pipe(Effect.timeout(call.timeout)),
      (issued) => auth.revokeSession(issued.sessionId).pipe(Effect.ignore({ log: true })),
    );
    yield* Console.log(yield* encodeJson(output));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
        FetchHttpClient.layer,
      ),
    ),
  );
});

/** The Folder project's model as `settings.json` holds it, null when it has none. */
const readFolderModel = Effect.fn("LazurioCli.readFolderModel")(function* (
  settingsPath: string,
  projectId: ProjectId,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(settingsPath))) return null;
  const override = Option.flatMap(
    decodePersistedProjectOverrides(yield* fs.readFileString(settingsPath)),
    (settings) => decodeProjectModelOverride(settings.projectSettingsOverrides?.[projectId]),
  );
  return Option.isSome(override) ? (override.value.defaultModelSelection ?? null) : null;
});

const modelCommand = Command.make("model", {
  ...projectLocationFlags,
  selection: Argument.String("selection-json").pipe(Argument.optional),
}).pipe(
  Command.withDescription(
    "Read saved model metadata without changing state, or reconcile a Platform recommendation through the running service.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // Metadata-only status must not mint a session, create directories or
      // start a second settings writer. The server remains the sole writer.
      if (Option.isNone(flags.selection)) {
        const configuredHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
        const baseDir = yield* resolveBaseDir(
          Option.getOrUndefined(Option.orElse(flags.baseDir, () => configuredHome)),
        );
        const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
          baseDirIsExplicit: true,
        });
        // The startup records the Folder's project; without the record there is none yet.
        const record = yield* readModelRecommendationRecord(paths.stateDir);
        yield* Console.log(
          yield* encodeJson({
            version: 1,
            current: Option.isSome(record)
              ? yield* readFolderModel(paths.settingsPath, record.value.projectId)
              : null,
            lastManaged: Option.isSome(record) ? record.value.selection : null,
          }),
        );
        return;
      }
      const selection = yield* decodeModelRecommendationRequest(flags.selection.value);
      yield* postToRunningService(flags, {
        route: MODEL_RECOMMENDATION_ROUTE,
        scopes: [requiredScopeForRpcMethod(WS_METHODS.serverUpdateSettings)],
        body: selection,
        label: "lazurio model reconciliation",
        timeout: "10 seconds",
        notRunning: "The T3 service must be running. No settings were changed.",
        refused: (status) =>
          `The live T3 service refused the recommendation (${status}). No offline fallback was attempted.`,
      });
    }),
  ),
);
const providersCommand = Command.make("providers", {
  ...projectLocationFlags,
  request: Argument.String("request-json"),
}).pipe(
  Command.withDescription(
    'After Codex or Claude signed in through its CLI, turn it on and read its sign-in again through the running service, e.g. {"providers":["codex"],"enable":true}.',
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const request = yield* decodeProviderRefreshRequest(flags.request);
      yield* postToRunningService(flags, {
        route: PROVIDER_REFRESH_ROUTE,
        scopes: PROVIDER_REFRESH_SCOPES,
        body: request,
        label: "lazurio provider refresh",
        // Reading a provider's sign-in starts its CLI; Codex's check alone may take ten seconds.
        timeout: "60 seconds",
        notRunning: "The T3 service must be running. Nothing was changed.",
        // The service says why, e.g. which instance holds a default instance's ID.
        refused: (status, body) =>
          `The live T3 service refused the provider refresh (${status}): ${body}`,
      });
    }),
  ),
);

/**
 * The operator's scopes for the Environment's own browser (the Admin's decision of 2026-10-17):
 * T3's standard client scopes, Settings → Connections included, but never relay:write, as T3
 * Connect would be a public way in around the gateway and the tailnet. No link made in Connections
 * can hold it either, since a session cannot delegate a scope it lacks.
 */
const OPERATOR_PAIRING_SCOPES = AuthStandardClientScopes.filter(
  (scope) => scope !== AuthRelayWriteScope,
);

const nativeLeaseAuthorization = Flag.Boolean("native-lease-authorization-v1").pipe(
  Flag.withDefault(false),
);

const pairingCommand = Command.make("pairing", {
  nativeLeaseAuthorization,
  ...projectLocationFlags,
  ttl: Flag.String("ttl").pipe(
    Flag.withSchema(DurationFromString),
    Flag.withDescription(
      "TTL, for example `60s` or `5m`. Without it, T3's default for a one-time token.",
    ),
    Flag.optional,
  ),
  label: Flag.String("label").pipe(
    Flag.withDescription("Optional human-readable label."),
    Flag.optional,
  ),
  leaseId: Flag.String("lease-id").pipe(
    Flag.withDescription(
      "Optional native lease id (`[A-Za-z0-9_-]{16,128}`) binding the resulting session subject.",
    ),
    Flag.optional,
  ),
  sessionTtl: Flag.String("session-ttl").pipe(
    Flag.withSchema(DurationFromString),
    Flag.withDescription(
      "Optional fixed session lifetime (whole seconds from 1s to 24h); requires --lease-id and is mutually exclusive with --session-expires-at.",
    ),
    Flag.optional,
  ),
  sessionExpiresAt: Flag.String("session-expires-at").pipe(
    Flag.withDescription(
      "Optional absolute UTC session expiry (ISO-8601/RFC3339 ending in Z or +00:00, within 24h); requires --lease-id and is mutually exclusive with --session-ttl.",
    ),
    Flag.optional,
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON output (always enabled for `t3 lazurio pairing`)."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Issue a one-time pairing token with the operator's scopes for the Environment's own browser, printed as `t3 auth pairing create --json` prints one.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (
        flags.nativeLeaseAuthorization &&
        (Option.isNone(flags.leaseId) || Option.isNone(flags.sessionExpiresAt))
      ) {
        return yield* new CliError.UserError({
          cause: "Native authorization requires --lease-id and --session-expires-at.",
        });
      }
      if (Option.isSome(flags.sessionTtl) && Option.isSome(flags.sessionExpiresAt)) {
        return yield* new CliError.UserError({
          cause: "--session-ttl and --session-expires-at are mutually exclusive.",
        });
      }
      let subject = "one-time-token";
      if (Option.isNone(flags.leaseId)) {
        if (Option.isSome(flags.sessionTtl)) {
          return yield* new CliError.UserError({
            cause: "--session-ttl requires --lease-id.",
          });
        }
        if (Option.isSome(flags.sessionExpiresAt)) {
          return yield* new CliError.UserError({
            cause: "--session-expires-at requires --lease-id.",
          });
        }
      } else {
        if (!isValidNativeLeaseId(flags.leaseId.value)) {
          return yield* new CliError.UserError({
            cause: "--lease-id must be 16 to 128 characters matching [A-Za-z0-9_-].",
          });
        }
        if (Option.isSome(flags.sessionTtl)) {
          const sessionTtlSeconds = nativeLeaseSessionTtlSecondsFromDuration(
            flags.sessionTtl.value,
          );
          if (sessionTtlSeconds === null) {
            return yield* new CliError.UserError({
              cause: "--session-ttl must be a whole number of seconds between 1s and 24h.",
            });
          }
          subject = formatNativeLeasePairingSubject(flags.leaseId.value, sessionTtlSeconds);
        } else if (Option.isSome(flags.sessionExpiresAt)) {
          const sessionExpiresAtMs = flags.nativeLeaseAuthorization
            ? parseNativeLeaseV1TimestampMs(flags.sessionExpiresAt.value)
            : parseStrictUtcIsoTimestampMs(flags.sessionExpiresAt.value);
          if (sessionExpiresAtMs === null) {
            return yield* new CliError.UserError({
              cause: flags.nativeLeaseAuthorization
                ? "--session-expires-at requires UTC with Z and either whole seconds or exactly three fractional digits."
                : "--session-expires-at must be a valid UTC ISO-8601/RFC3339 timestamp ending in Z or +00:00.",
            });
          }
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          if (sessionExpiresAtMs <= nowMs) {
            return yield* new CliError.UserError({
              cause: "--session-expires-at must be in the future.",
            });
          }
          if (
            !isValidNativeLeaseAbsoluteExpiry(
              sessionExpiresAtMs,
              nowMs,
              NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS,
            )
          ) {
            return yield* new CliError.UserError({
              cause: "--session-expires-at must be within 24h of now.",
            });
          }
          subject = formatNativeLeasePairingSubject(flags.leaseId.value, { sessionExpiresAtMs });
        } else {
          subject = formatNativeLeasePairingSubject(flags.leaseId.value);
        }
      }

      const logLevel = yield* GlobalFlag.LogLevel;
      // The Launchpad reads this as `t3 auth pairing create --json`, so logs stay quiet as there.
      const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
      // Upstream's one-time pairing grant, as `t3 auth pairing create` issues it, only with these
      // scopes (and optional native-lease subject/TTL/absolute-expiry binding).
      const issued = yield* Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        return yield* auth.createPairingLink({
          scopes: OPERATOR_PAIRING_SCOPES,
          nativeLeaseAuthorization: flags.nativeLeaseAuthorization,
          subject,
          ...(Option.isSome(flags.ttl) ? { ttl: flags.ttl.value } : {}),
          ...(Option.isSome(flags.label) ? { label: flags.label.value } : {}),
        });
      }).pipe(
        Effect.provide(
          EnvironmentAuth.layerRuntime.pipe(
            Layer.provide(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
          ),
        ),
      );
      yield* Console.log(formatIssuedPairingCredential(issued, { json: true }));
    }),
  ),
);

const leaseExtendCommand = Command.make("lease-extend", {
  nativeLeaseAuthorization,
  ...projectLocationFlags,
  leaseId: Flag.String("lease-id").pipe(
    Flag.withDescription(
      "Native lease id (`[A-Za-z0-9_-]{16,128}`) whose active sessions should be extended.",
    ),
  ),
  expiresAt: Flag.String("expires-at").pipe(
    Flag.withDescription(
      "New absolute UTC session expiry (ISO-8601/RFC3339 ending in Z or +00:00, within 300s of now).",
    ),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Advance expires_at in place for active native-lease sessions up to 300s ahead of now.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (!isValidNativeLeaseId(flags.leaseId)) {
        return yield* new CliError.UserError({
          cause: "--lease-id must be 16 to 128 characters matching [A-Za-z0-9_-].",
        });
      }
      const expiresAtMs = flags.nativeLeaseAuthorization
        ? parseNativeLeaseV1TimestampMs(flags.expiresAt)
        : parseStrictUtcIsoTimestampMs(flags.expiresAt);
      if (expiresAtMs === null) {
        return yield* new CliError.UserError({
          cause: flags.nativeLeaseAuthorization
            ? "--expires-at requires UTC with Z and either whole seconds or exactly three fractional digits."
            : "--expires-at must be a valid UTC ISO-8601/RFC3339 timestamp ending in Z or +00:00.",
        });
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (expiresAtMs <= nowMs) {
        return yield* new CliError.UserError({
          cause: "--expires-at must be in the future.",
        });
      }
      if (!isValidNativeLeaseAbsoluteExpiry(expiresAtMs, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS)) {
        return yield* new CliError.UserError({
          cause: `--expires-at must be within ${NATIVE_LEASE_MAX_EXTEND_SECONDS}s of now.`,
        });
      }
      const targetExpiresAt = DateTime.make(expiresAtMs);
      if (Option.isNone(targetExpiresAt)) {
        return yield* new CliError.UserError({
          cause: "--expires-at must be a valid UTC ISO-8601/RFC3339 timestamp.",
        });
      }

      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
      const installation = flags.nativeLeaseAuthorization
        ? yield* Effect.gen(function* () {
            return yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
          }).pipe(
            Effect.provide(
              ServerEnvironment.layerIdentity.pipe(Layer.provide(ServerConfig.layer(config))),
            ),
          )
        : undefined;
      const result = yield* extendNativeLeaseSessions({
        ...(installation ? { installation } : {}),
        leaseId: flags.leaseId,
        expiresAt: targetExpiresAt.value,
      }).pipe(
        Effect.catchTags({
          NativeLeaseExtendValidationError: (error) =>
            Effect.fail(new CliError.UserError({ cause: error.detail })),
        }),
        Effect.provide(
          SqlitePersistence.layerCliConfig.pipe(
            Layer.provide(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
          ),
        ),
      );
      const expiresAtIso = DateTime.formatIso(result.expiresAt);
      if (flags.json) {
        yield* Console.log(
          yield* encodeJson({
            leaseId: result.leaseId,
            expiresAt: expiresAtIso,
            extended: result.extended,
            matched: result.matched,
          }),
        );
      } else {
        yield* Console.log(
          `Extended ${result.extended} of ${result.matched} active session(s) for lease ${result.leaseId} to ${expiresAtIso}.`,
        );
      }
    }),
  ),
);

const resolveOfflineHistoryPaths = Effect.fn("LazurioCli.resolveOfflineHistoryPaths")(
  function* (flags: { readonly baseDir: Option.Option<string> }) {
    const configuredHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
    const baseDir = yield* resolveBaseDir(
      Option.getOrUndefined(Option.orElse(flags.baseDir, () => configuredHome)),
    );
    return yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
      baseDirIsExplicit: true,
    });
  },
);

const historyExportCommand = Command.make("export", {
  ...projectLocationFlags,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Completed standalone thread ID to export from statev2.sqlite."),
  ),
  out: Flag.String("out").pipe(
    Flag.withDescription("Destination archive directory (must not exist yet)."),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON output instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Export one completed standalone thread and its verified attachments offline while the server is stopped.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = flags.thread.trim();
      if (threadId.length === 0) {
        return yield* new CliError.UserError({ cause: "--thread must be a non-empty thread ID." });
      }
      const outDir = flags.out.trim();
      if (outDir.length === 0) {
        return yield* new CliError.UserError({ cause: "--out must be a non-empty archive path." });
      }
      const paths = yield* resolveOfflineHistoryPaths(flags);
      const result = yield* exportThreadHistory({
        stateDir: paths.stateDir,
        threadId: ThreadId.make(threadId),
        outputDir: outDir,
      }).pipe(Effect.provideService(References.MinimumLogLevel, "Error"));
      if (flags.json) {
        yield* Console.log(yield* encodeJson(result));
      } else {
        yield* Console.log(
          `Exported thread ${result.threadId} (project ${result.projectId}, schema ${result.schemaProfile}, ${result.messageCount} messages, ${result.attachmentCount} attachments) to ${result.outputDir}.`,
        );
        yield* Console.log(result.continuation.note);
      }
    }),
  ),
);

const historyRestoreCommand = Command.make("restore", {
  ...projectLocationFlags,
  from: Flag.String("from").pipe(
    Flag.withDescription("Verified archive directory created by `t3 lazurio history export`."),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription(
      "Verify schema, project, archive, and collisions without writing anything.",
    ),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON output instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Restore one verified standalone thread archive into an existing matching project on the same version while the server is stopped.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const archiveDir = flags.from.trim();
      if (archiveDir.length === 0) {
        return yield* new CliError.UserError({ cause: "--from must be a non-empty archive path." });
      }
      const paths = yield* resolveOfflineHistoryPaths(flags);
      const result = yield* restoreThreadHistory({
        stateDir: paths.stateDir,
        archiveDir,
        dryRun: flags.dryRun,
      }).pipe(Effect.provideService(References.MinimumLogLevel, "Error"));
      if (flags.json) {
        yield* Console.log(yield* encodeJson(result));
      } else {
        const verb = result.dryRun ? "Dry-run verified" : "Restored";
        yield* Console.log(
          `${verb} thread ${result.threadId} into project ${result.projectId} (schema ${result.schemaProfile}, ${result.messageCount} messages, ${result.attachmentCount} attachments, provider ${result.destinationProviderInstanceId}, runtime ${result.destinationRuntimeMode}).`,
        );
        yield* Console.log(result.continuation.note);
      }
    }),
  ),
);

const historyRecoverCommand = Command.make("recover", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON output instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Reconcile or roll back an interrupted offline history restore journal before restarting the server.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const paths = yield* resolveOfflineHistoryPaths(flags);
      const result = yield* recoverPendingHistoryRestore({ stateDir: paths.stateDir }).pipe(
        Effect.provideService(References.MinimumLogLevel, "Error"),
      );
      if (flags.json) {
        yield* Console.log(yield* encodeJson(result));
      } else {
        yield* Console.log(
          `History recovery status: ${result.status} (thread=${result.threadId ?? "none"}, preservedFiles=${result.preservedFiles}, removedFiles=${result.removedFiles}).`,
        );
      }
    }),
  ),
);

const historyCommand = Command.make("history").pipe(
  Command.withDescription(
    "Offline selective export, restore, and crash recovery for a single completed standalone thread.",
  ),
  Command.withSubcommands([historyExportCommand, historyRestoreCommand, historyRecoverCommand]),
);

const capabilitiesCommand = Command.make("capabilities").pipe(
  Command.withDescription(
    "Report the versioned Lazurio hosting contract without reading or changing user state.",
  ),
  Command.withHandler(() =>
    Console.log(
      JSON.stringify({
        version: 1,
        managedFolder: true,
        modelRecommendation: true,
        providerRefresh: true,
        operatorPairing: true,
        agentCli: true,
        requestHistory: true,
        threadSendIdempotency: true,
        threadSendOutcome: true,
        buddyThread: true,
        actingSender: true,
        nativeLeaseBinding: true,
        nativeLeaseExtend: true,
        nativeLeaseAuthorization: true,
      }),
    ),
  ),
);

export const lazurioCommand = Command.make("lazurio").pipe(
  Command.withSubcommands([
    modelCommand,
    providersCommand,
    pairingCommand,
    leaseExtendCommand,
    capabilitiesCommand,
    buddyCommand,
    historyCommand,
  ]),
);
