/**
 * Lazurio overlay (decisions 0181, 0201, 0209, 0229): direct official AI sign-in with at most one
 * active account per AI provider (manual sign-out before switching the same provider). Outside a
 * Lazurio Environment (`T3CODE_LAZURIO_FOLDER` unset), upstream behavior is unchanged.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - read-only CLI auth probe when a provider is disabled in settings.
import * as NodeChildProcess from "node:child_process";
import {
  defaultInstanceIdForDriver,
  isSecretReference,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  ServerSettingsError,
  type ProviderAuthState,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";

export const LAZURIO_SINGLE_SLOT_PROVIDER_DETAIL =
  "On a Lazurio Environment, Codex, Claude, and Antigravity each use their single built-in provider slot.";

export const LAZURIO_PROVIDER_STATUS_UNAVAILABLE =
  "Could not verify the current AI sign-in status on this Environment. Refresh providers and try again.";

const SINGLE_SLOT_AI_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
]);

const CLI_AI_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

const AI_CREDENTIAL_ENV_VARS: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "CURSOR_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
]);

const CLI_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_SIGN_IN_RESERVATION_TTL_MS = 10 * 60_000;
const MAX_SIGN_IN_RESERVATION_TTL_MS = 30 * 60_000;

export interface DirectAiSignInReservation {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly flowId: string | null;
  readonly ownerSessionId: string | null;
  readonly expiresAtMs: number;
}

export interface DirectAiActiveReservationsFilter {
  readonly driver?: ProviderDriverKind | string | undefined;
  readonly excludeInstanceId?: ProviderInstanceId | undefined;
}

export interface DirectAiGateShape {
  readonly withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly getReservation: (
    instanceId: ProviderInstanceId,
  ) => DirectAiSignInReservation | undefined;
  readonly getActiveReservations: (
    nowMs: number,
    filter?: DirectAiActiveReservationsFilter,
  ) => ReadonlyArray<DirectAiSignInReservation>;
  readonly reserve: (reservation: DirectAiSignInReservation) => void;
  readonly release: (
    instanceId: ProviderInstanceId,
    flowId?: string | null,
    ownerSessionId?: string | null,
  ) => void;
  readonly isReserved: (instanceId: ProviderInstanceId) => boolean;
}

export const isActiveSignInPhase = (phase: ProviderAuthState["phase"]): boolean =>
  phase === "starting" || phase === "waiting" || phase === "verifying";

export const resolveReservationExpiryMs = (expiresAt: string | null | undefined, nowMs: number) => {
  if (typeof expiresAt === "string") {
    const parsed = Date.parse(expiresAt);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return Math.min(parsed, nowMs + MAX_SIGN_IN_RESERVATION_TTL_MS);
    }
  }
  return nowMs + DEFAULT_SIGN_IN_RESERVATION_TTL_MS;
};

export const makeDirectAiGate = (): DirectAiGateShape => {
  const semaphore = Semaphore.makeUnsafe(1);
  const reservations = new Map<ProviderInstanceId, DirectAiSignInReservation>();
  const pruneExpired = (nowMs: number) => {
    for (const [id, entry] of reservations) {
      if (entry.expiresAtMs <= nowMs) {
        reservations.delete(id);
      }
    }
  };
  return {
    withPermit: (effect) => semaphore.withPermits(1)(effect),
    getReservation: (instanceId) => reservations.get(instanceId),
    getActiveReservations: (nowMs, filter) => {
      pruneExpired(nowMs);
      const active: DirectAiSignInReservation[] = [];
      for (const [id, entry] of reservations) {
        if (filter?.excludeInstanceId !== undefined && id === filter.excludeInstanceId) continue;
        if (filter?.driver !== undefined && entry.driver !== filter.driver) continue;
        active.push(entry);
      }
      return active;
    },
    reserve: (reservation) => {
      reservations.set(reservation.instanceId, reservation);
    },
    release: (instanceId, flowId, ownerSessionId) => {
      const existing = reservations.get(instanceId);
      if (!existing) return;
      if (
        ownerSessionId !== undefined &&
        ownerSessionId !== null &&
        existing.ownerSessionId !== null &&
        existing.ownerSessionId !== ownerSessionId
      ) {
        return;
      }
      if (
        flowId !== undefined &&
        flowId !== null &&
        existing.flowId !== null &&
        existing.flowId !== flowId
      ) {
        return;
      }
      reservations.delete(instanceId);
    },
    isReserved: (instanceId) => reservations.has(instanceId),
  };
};

export class LazurioDirectAiGate extends Context.Reference<DirectAiGateShape | undefined>(
  "t3/lazurio/directAiPolicy/LazurioDirectAiGate",
  { defaultValue: () => undefined },
) {}

export const layerDirectAiGate = Layer.sync(LazurioDirectAiGate, makeDirectAiGate);

export type CliAuthProbeStatus = "authenticated" | "unauthenticated" | "unknown";

export interface CliExecResult {
  readonly kind: "missing" | "error" | "exited";
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface ExtraCliAuthStatus {
  readonly driver: "codex" | "claudeAgent";
  readonly label: string;
  readonly status: CliAuthProbeStatus;
}

export interface LazurioCliAuthProbeShape {
  readonly checkCodex: () => Effect.Effect<CliAuthProbeStatus>;
  readonly checkClaude: () => Effect.Effect<CliAuthProbeStatus>;
}

const execCli = (
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Effect.Effect<CliExecResult> =>
  Effect.callback<CliExecResult>((resume) => {
    const child = NodeChildProcess.execFile(
      binary,
      [...args],
      { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            resume(Effect.succeed({ kind: "missing" }));
            return;
          }
          if (error.killed || error.signal) {
            resume(Effect.succeed({ kind: "error" }));
            return;
          }
          resume(
            Effect.succeed({
              kind: "exited",
              exitCode: typeof code === "number" ? code : 1,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
            }),
          );
          return;
        }
        resume(
          Effect.succeed({
            kind: "exited",
            exitCode: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          }),
        );
      },
    );
    return Effect.sync(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });
  });

export const parseCodexCliAuthStatus = (result: CliExecResult): CliAuthProbeStatus => {
  if (result.kind === "missing") return "unauthenticated";
  if (result.kind !== "exited") return "unknown";
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (/\bnot logged in\b/i.test(output)) return "unauthenticated";
  if (result.exitCode === 0 && /\blogged in\b/i.test(output)) return "authenticated";
  return "unknown";
};

export const parseClaudeCliAuthStatus = (result: CliExecResult): CliAuthProbeStatus => {
  if (result.kind === "missing") return "unauthenticated";
  if (result.kind !== "exited") return "unknown";
  try {
    const parsed: unknown = JSON.parse((result.stdout ?? "").trim());
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { readonly loggedIn?: unknown }).loggedIn === "boolean"
    ) {
      return (parsed as { readonly loggedIn: boolean }).loggedIn
        ? "authenticated"
        : "unauthenticated";
    }
    return "unknown";
  } catch {
    return "unknown";
  }
};

const defaultCliAuthProbe: LazurioCliAuthProbeShape = {
  checkCodex: () =>
    execCli("codex", ["login", "status"], CLI_PROBE_TIMEOUT_MS).pipe(
      Effect.map(parseCodexCliAuthStatus),
    ),
  checkClaude: () =>
    execCli("claude", ["auth", "status", "--json"], CLI_PROBE_TIMEOUT_MS).pipe(
      Effect.map(parseClaudeCliAuthStatus),
    ),
};

export class LazurioCliAuthProbe extends Context.Reference<LazurioCliAuthProbeShape>(
  "t3/lazurio/directAiPolicy/LazurioCliAuthProbe",
  { defaultValue: () => defaultCliAuthProbe },
) {}

export const isSingleSlotAiDriver = (driver: ProviderDriverKind | string): boolean =>
  SINGLE_SLOT_AI_DRIVERS.has(driver);

export type SingleAccountVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "already-signed-in";
      readonly active: ReadonlyArray<string>;
    }
  | {
      readonly allowed: false;
      readonly reason: "unverified-provider";
      readonly unverified: ReadonlyArray<string>;
    };

const providerLabel = (
  provider: Pick<ServerProvider, "driver" | "displayName" | "instanceId">,
): string =>
  provider.displayName?.trim() ||
  PROVIDER_DISPLAY_NAMES[provider.driver as keyof typeof PROVIDER_DISPLAY_NAMES] ||
  provider.instanceId;

export const evaluateSingleActiveAiAccount = (
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "driver" | "displayName" | "enabled" | "installed" | "auth">
  >,
  targetDriver: ProviderDriverKind | string,
  extraCliStatuses: ReadonlyArray<ExtraCliAuthStatus> = [],
  extraActiveLabels: ReadonlyArray<string> = [],
): SingleAccountVerdict => {
  const active: string[] = [];
  const activeSet = new Set<string>();
  const addActive = (label: string) => {
    if (activeSet.has(label)) return;
    activeSet.add(label);
    active.push(label);
  };

  for (const provider of providers) {
    if (provider.driver !== targetDriver) continue;
    if (provider.auth.status === "authenticated") {
      addActive(providerLabel(provider));
    }
  }
  for (const extra of extraCliStatuses) {
    if (extra.driver !== targetDriver) continue;
    if (extra.status === "authenticated") {
      addActive(extra.label);
    }
  }
  for (const label of extraActiveLabels) {
    addActive(label);
  }
  if (active.length > 0) {
    return { allowed: false, reason: "already-signed-in", active };
  }

  const unverified: string[] = [];
  const unverifiedSet = new Set<string>();
  const addUnverified = (label: string) => {
    if (unverifiedSet.has(label)) return;
    unverifiedSet.add(label);
    unverified.push(label);
  };

  for (const provider of providers) {
    if (provider.driver !== targetDriver) continue;
    if (
      provider.enabled &&
      provider.installed &&
      CLI_AI_DRIVERS.has(provider.driver) &&
      provider.auth.status === "unknown"
    ) {
      addUnverified(providerLabel(provider));
    }
  }
  for (const extra of extraCliStatuses) {
    if (extra.driver !== targetDriver) continue;
    if (extra.status === "unknown") {
      addUnverified(extra.label);
    }
  }
  if (unverified.length > 0) {
    return { allowed: false, reason: "unverified-provider", unverified };
  }

  return { allowed: true };
};

export const formatSingleAccountBlockMessage = (
  verdict: Exclude<SingleAccountVerdict, { readonly allowed: true }>,
): string => {
  if (verdict.reason === "already-signed-in") {
    const names = verdict.active.join(", ");
    return `Only one account per AI provider can be signed in on this Environment at a time. Sign out of ${names} first, then try again.`;
  }
  const names = verdict.unverified.join(", ");
  return `Could not verify the sign-in status of ${names}. Refresh providers before signing in to this provider.`;
};

export const formatSignInInProgressMessage = (labels: ReadonlyArray<string>): string => {
  const names = labels.join(", ");
  return `Another sign-in for this AI provider is already in progress (${names}). Complete or cancel it before signing in again.`;
};

export const formatMultipleAccountsWriteMessage = (labels: ReadonlyArray<string>): string => {
  const names = labels.join(", ");
  return `Only one account per AI provider can be active on this Environment at a time (${names}). Keep at most one active account per provider and sign out of any existing account first.`;
};

/**
 * Refreshes enabled instances of `targetDriver` past driver caches and probes a disabled
 * Codex/Claude CLI directly when `targetDriver` matches it, so disabling a provider in settings
 * cannot bypass its per-provider single-account rule while independent providers remain allowed.
 */
export const checkSingleActiveAiAccountLive = Effect.fn(
  "LazurioDirectAiPolicy.checkSingleActiveAiAccountLive",
)(function* (input: {
  readonly instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly providers: ProviderRegistry.ProviderRegistry["Service"];
  readonly serverSettings?: ServerSettingsService.ServerSettingsService["Service"] | undefined;
  readonly targetDriver: ProviderDriverKind | string;
}): Effect.fn.Return<SingleAccountVerdict> {
  const { instances, providers, targetDriver } = input;
  if (!Effect.isEffect(providers.getProviders)) {
    return {
      allowed: false as const,
      reason: "unverified-provider" as const,
      unverified: ["AI providers"],
    };
  }

  if (typeof providers.refreshInstance === "function") {
    const listed = yield* instances.listInstances;
    yield* Effect.forEach(
      listed.filter((instance) => instance.enabled && instance.driverKind === targetDriver),
      (instance) =>
        (instance.invalidateCaches ?? Effect.void).pipe(
          Effect.andThen(providers.refreshInstance(instance.instanceId)),
        ),
      { concurrency: "unbounded", discard: true },
    );
  }

  const snapshots = yield* providers.getProviders;
  const cliProbe = yield* LazurioCliAuthProbe;
  const extraCliStatuses: ExtraCliAuthStatus[] = [];
  if (targetDriver === "codex") {
    const hasEnabledCodex = snapshots.some(
      (provider) => provider.driver === "codex" && provider.enabled,
    );
    if (!hasEnabledCodex) {
      extraCliStatuses.push({
        driver: "codex",
        label: "Codex",
        status: yield* cliProbe.checkCodex(),
      });
    }
  }
  if (targetDriver === "claudeAgent") {
    const hasEnabledClaude = snapshots.some(
      (provider) => provider.driver === "claudeAgent" && provider.enabled,
    );
    if (!hasEnabledClaude) {
      extraCliStatuses.push({
        driver: "claudeAgent",
        label: "Claude",
        status: yield* cliProbe.checkClaude(),
      });
    }
  }

  const extraActiveLabels: string[] = [];
  const resolvedSettings =
    input.serverSettings ??
    Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService));
  if (resolvedSettings !== undefined) {
    const settingsExit = yield* Effect.exit(resolvedSettings.getSettings);
    if (Exit.isFailure(settingsExit)) {
      return {
        allowed: false as const,
        reason: "unverified-provider" as const,
        unverified: ["Server settings"],
      };
    }
    for (const [rawId, instance] of Object.entries(settingsExit.value.providerInstances)) {
      if (instance.driver !== targetDriver) continue;
      if (!hasActiveProviderCredentials(instance)) continue;
      extraActiveLabels.push(providerConfigLabel(ProviderInstanceId.make(rawId), instance));
    }
  }

  return evaluateSingleActiveAiAccount(
    snapshots,
    targetDriver,
    extraCliStatuses,
    extraActiveLabels,
  );
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const hasConfiguredSecretOrString = (value: unknown): boolean =>
  (typeof value === "string" && value.trim().length > 0) || isSecretReference(value);

const readAntigravityNonBrowserCredentials = (
  instance: ProviderInstanceConfig | undefined,
): {
  readonly authMethod: string;
  readonly apiKey: unknown;
  readonly gcpProject: unknown;
} | null => {
  if (!instance || instance.driver !== "antigravity" || !isPlainRecord(instance.config)) {
    return null;
  }
  const authMethod = instance.config.authMethod;
  if (authMethod !== "gemini-api-key" && authMethod !== "agent-platform") {
    return null;
  }
  const apiKey = instance.config.apiKey;
  const gcpProject = instance.config.gcpProject;
  const hasCredentials =
    authMethod === "gemini-api-key"
      ? hasConfiguredSecretOrString(apiKey)
      : hasConfiguredSecretOrString(apiKey) || hasConfiguredSecretOrString(gcpProject);
  return hasCredentials ? { authMethod, apiKey, gcpProject } : null;
};

const readCredentialEnvVars = (
  instance: ProviderInstanceConfig | undefined,
): ReadonlyMap<string, { readonly value: unknown; readonly redacted: boolean }> => {
  const result = new Map<string, { readonly value: unknown; readonly redacted: boolean }>();
  for (const entry of instance?.environment ?? []) {
    const key = entry.name.trim().toUpperCase();
    if (!AI_CREDENTIAL_ENV_VARS.has(key)) continue;
    const configured = hasConfiguredSecretOrString(entry.value) || entry.valueRedacted === true;
    if (!configured) continue;
    result.set(key, { value: entry.value, redacted: entry.valueRedacted === true });
  }
  return result;
};

const antigravityCredentialsChanged = (
  previous: { readonly authMethod: string; readonly apiKey: unknown; readonly gcpProject: unknown },
  next: { readonly authMethod: string; readonly apiKey: unknown; readonly gcpProject: unknown },
): boolean => {
  if (previous.authMethod !== next.authMethod) return true;
  if (!Equal.equals(previous.gcpProject, next.gcpProject)) return true;
  if (next.apiKey === SECRET_REDACTED && hasConfiguredSecretOrString(previous.apiKey)) {
    return false;
  }
  return !Equal.equals(previous.apiKey, next.apiKey);
};

export const introducesOrActivatesProviderCredentials = (
  previous: ProviderInstanceConfig | undefined,
  next: ProviderInstanceConfig,
): boolean => {
  if (!resolveProviderInstanceEnabled(next)) return false;
  const driverChanged = previous !== undefined && previous.driver !== next.driver;
  const wasEnabled =
    previous !== undefined && !driverChanged && resolveProviderInstanceEnabled(previous);

  const nextAntigravity = readAntigravityNonBrowserCredentials(next);
  if (nextAntigravity !== null) {
    const previousAntigravity = readAntigravityNonBrowserCredentials(previous);
    if (
      !wasEnabled ||
      previousAntigravity === null ||
      antigravityCredentialsChanged(previousAntigravity, nextAntigravity)
    ) {
      return true;
    }
  }

  const nextEnv = readCredentialEnvVars(next);
  if (nextEnv.size > 0) {
    if (!wasEnabled) return true;
    const previousEnv = readCredentialEnvVars(previous);
    for (const [key, entry] of nextEnv) {
      const prior = previousEnv.get(key);
      if (prior === undefined) return true;
      // Redacted echoes preserve the already-saved secret when editing unrelated settings.
      if (entry.redacted) continue;
      if (!Equal.equals(prior.value, entry.value)) return true;
    }
  }

  return false;
};

const providerConfigLabel = (
  instanceId: ProviderInstanceId,
  instance: Pick<ProviderInstanceConfig, "driver" | "displayName">,
): string =>
  instance.displayName?.trim() ||
  PROVIDER_DISPLAY_NAMES[instance.driver as keyof typeof PROVIDER_DISPLAY_NAMES] ||
  instanceId;

export const hasActiveProviderCredentials = (instance: ProviderInstanceConfig): boolean => {
  if (!resolveProviderInstanceEnabled(instance)) return false;
  return (
    readAntigravityNonBrowserCredentials(instance) !== null ||
    readCredentialEnvVars(instance).size > 0
  );
};

interface ProviderInstanceWrite {
  readonly operation: "create" | "upsert";
  readonly instanceId: ProviderInstanceId;
  readonly next: ProviderInstanceConfig;
  readonly previous: ProviderInstanceConfig | undefined;
}

const computeNextProviderInstances = (
  current: ServerSettings,
  patch: ServerSettingsPatch | undefined,
  mutation: ProviderInstanceMutation | undefined,
): Record<string, ProviderInstanceConfig> => {
  const next: Record<string, ProviderInstanceConfig> =
    patch?.providerInstances !== undefined
      ? { ...patch.providerInstances }
      : { ...current.providerInstances };
  if (mutation !== undefined) {
    if (mutation.operation === "remove") {
      delete next[mutation.instanceId];
    } else {
      next[mutation.instanceId] = mutation.instance;
    }
  }
  return next;
};

const collectProviderInstanceWrites = (
  current: ServerSettings,
  nextProviderInstances: Readonly<Record<string, ProviderInstanceConfig>>,
  mutation: ProviderInstanceMutation | undefined,
): ReadonlyArray<ProviderInstanceWrite> => {
  const writes: ProviderInstanceWrite[] = [];
  for (const [rawId, next] of Object.entries(nextProviderInstances)) {
    const instanceId = ProviderInstanceId.make(rawId);
    const hasPrevious = Object.hasOwn(current.providerInstances, instanceId);
    const previous = hasPrevious ? current.providerInstances[instanceId] : undefined;
    const isMutationCreate =
      mutation !== undefined &&
      mutation.operation === "create" &&
      mutation.instanceId === instanceId;
    if (!isMutationCreate && previous !== undefined && Equal.equals(previous, next)) {
      continue;
    }
    const isDefaultSlot = instanceId === defaultInstanceIdForDriver(next.driver);
    writes.push({
      operation: isMutationCreate || (!hasPrevious && !isDefaultSlot) ? "create" : "upsert",
      instanceId,
      next,
      previous,
    });
  }
  return writes;
};

const policySettingsError = (instanceId: ProviderInstanceId, detail: string): ServerSettingsError =>
  new ServerSettingsError({
    settingsPath: "lazurio-policy",
    operation: "write-managed-setting",
    providerInstanceId: instanceId,
    managedSetting: `providerInstances.${instanceId}`,
    managedBy: "Lazurio",
    cause: new Error(detail),
  });

export interface ProviderInstanceSettingsWriteInput {
  readonly config: { readonly lazurioFolder?: string | undefined };
  readonly serverSettings: ServerSettingsService.ServerSettingsService["Service"];
  readonly providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly patch: ServerSettingsPatch | undefined;
  readonly mutation: ProviderInstanceMutation | undefined;
  readonly gate?: DirectAiGateShape | undefined;
}

/**
 * Enforces single-slot built-in AI providers and per-provider single active account rules over the
 * full resulting provider-instance state without touching or logging out existing accounts.
 */
export const assertProviderInstanceSettingsWriteAllowed = Effect.fn(
  "LazurioDirectAiPolicy.assertProviderInstanceSettingsWriteAllowed",
)(function* (
  input: ProviderInstanceSettingsWriteInput,
): Effect.fn.Return<void, ServerSettingsError> {
  const { config, serverSettings, providerInstances, providerRegistry, patch, mutation } = input;
  if (config.lazurioFolder === undefined) return;
  if (mutation?.operation === "remove" && patch?.providerInstances === undefined) return;
  if (mutation === undefined && patch?.providerInstances === undefined) return;

  const current = yield* serverSettings.getSettings;
  const nextProviderInstances = computeNextProviderInstances(current, patch, mutation);
  const writes = collectProviderInstanceWrites(current, nextProviderInstances, mutation);
  if (writes.length === 0) return;

  const isNewNonDefaultWrite = (write: ProviderInstanceWrite): boolean => {
    const isDefaultSlot = write.instanceId === defaultInstanceIdForDriver(write.next.driver);
    return (
      !isDefaultSlot &&
      (write.operation === "create" ||
        write.previous === undefined ||
        write.previous.driver !== write.next.driver)
    );
  };

  for (const write of writes) {
    if (isNewNonDefaultWrite(write) && isSingleSlotAiDriver(write.next.driver)) {
      return yield* policySettingsError(write.instanceId, LAZURIO_SINGLE_SLOT_PROVIDER_DETAIL);
    }
  }

  const activatingWrites = writes.filter(
    (write) =>
      isNewNonDefaultWrite(write) ||
      introducesOrActivatesProviderCredentials(write.previous, write.next),
  );
  if (activatingWrites.length === 0) return;

  const activatingIds = new Set(activatingWrites.map((write) => write.instanceId));
  const activatingWriteByDriver = new Map<ProviderDriverKind, ProviderInstanceWrite>();
  for (const write of activatingWrites) {
    if (!activatingWriteByDriver.has(write.next.driver)) {
      activatingWriteByDriver.set(write.next.driver, write);
    }
  }

  const resultingActiveByDriver = new Map<ProviderDriverKind, Map<string, string>>();
  for (const [rawId, instance] of Object.entries(nextProviderInstances)) {
    if (!activatingWriteByDriver.has(instance.driver)) continue;
    const instanceId = ProviderInstanceId.make(rawId);
    if (!activatingIds.has(instanceId) && !hasActiveProviderCredentials(instance)) {
      continue;
    }
    let activeForDriver = resultingActiveByDriver.get(instance.driver);
    if (activeForDriver === undefined) {
      activeForDriver = new Map<string, string>();
      resultingActiveByDriver.set(instance.driver, activeForDriver);
    }
    if (!activeForDriver.has(instanceId)) {
      activeForDriver.set(instanceId, providerConfigLabel(instanceId, instance));
    }
  }
  for (const [driver, activeForDriver] of resultingActiveByDriver) {
    if (activeForDriver.size > 1) {
      const target = activatingWriteByDriver.get(driver)!;
      return yield* policySettingsError(
        target.instanceId,
        formatMultipleAccountsWriteMessage(Array.from(activeForDriver.values())),
      );
    }
  }

  const gate = input.gate ?? (yield* LazurioDirectAiGate);
  if (gate !== undefined) {
    const nowMs = yield* Clock.currentTimeMillis;
    for (const [driver, target] of activatingWriteByDriver) {
      const activeReservations = gate.getActiveReservations(nowMs, { driver });
      if (activeReservations.length > 0) {
        return yield* policySettingsError(
          target.instanceId,
          formatSignInInProgressMessage(activeReservations.map((entry) => entry.label)),
        );
      }
    }
  }

  for (const [driver, target] of activatingWriteByDriver) {
    const verdict = yield* checkSingleActiveAiAccountLive({
      instances: providerInstances,
      providers: providerRegistry,
      serverSettings,
      targetDriver: driver,
    });
    if (!verdict.allowed) {
      return yield* policySettingsError(
        target.instanceId,
        formatSingleAccountBlockMessage(verdict),
      );
    }
  }
});

/** Serializes single-account validation and settings persistence under the shared direct-AI gate. */
export const withProviderInstanceSettingsWriteGuard = Effect.fn(
  "LazurioDirectAiPolicy.withProviderInstanceSettingsWriteGuard",
)(function* <A, E, R>(
  input: ProviderInstanceSettingsWriteInput,
  write: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | ServerSettingsError, R> {
  if (input.config.lazurioFolder === undefined) {
    return yield* write;
  }
  const gate = input.gate ?? (yield* LazurioDirectAiGate);
  const run = Effect.andThen(
    assertProviderInstanceSettingsWriteAllowed({ ...input, gate }),
    () => write,
  );
  return gate !== undefined ? yield* gate.withPermit(run) : yield* run;
});
