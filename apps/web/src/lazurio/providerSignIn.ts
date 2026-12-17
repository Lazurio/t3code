import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";

/**
 * Lazurio overlay (decisions 0181, 0201, 0209, 0229; Lazurio/t3code#46): direct official AI sign-in
 * with at most one active account per provider (manual sign-out before switching the same provider)
 * and single-slot built-in AI providers (`codex`, `claudeAgent`, `antigravity`).
 */

const SINGLE_SLOT_AI_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
]);

const CLI_AI_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

/** The Environment's sign-in page when it is a Lazurio Environment; null where T3's own stays. */
export function lazurioSignInOf(
  config: Pick<ServerConfig, "lazurioFolder" | "lazurioToolsUrl"> | null | undefined,
): { readonly toolsUrl: string | undefined } | null {
  return config?.lazurioFolder === undefined ? null : { toolsUrl: config.lazurioToolsUrl };
}

/** Whether `driver` uses a single built-in slot on a Lazurio Environment (no extra instances). */
export function isSingleSlotProviderOnLazurio(driver: ProviderDriverKind | string): boolean {
  return SINGLE_SLOT_AI_DRIVERS.has(driver);
}

export interface LazurioSingleAccountStatus {
  readonly blockedByActive: ReadonlyArray<string>;
  readonly blockedByUnknown: ReadonlyArray<string>;
  readonly activeCliAccount: boolean;
  readonly hasOverlap: boolean;
}

const providerDisplayLabel = (
  provider: Pick<ServerProvider, "driver" | "displayName" | "instanceId">,
): string =>
  provider.displayName?.trim() ||
  PROVIDER_DISPLAY_NAMES[provider.driver as keyof typeof PROVIDER_DISPLAY_NAMES] ||
  provider.instanceId;

export interface LazurioSingleAccountOptions {
  readonly targetDriver?: ProviderDriverKind | string | undefined;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
}

/**
 * Client-side per-provider single-account UI state for a Lazurio Environment: distinct providers may
 * stay signed in together, same-provider active or unverified CLI accounts block adding another, and
 * multiple active instances of the same provider surface an overlap notice without auto-logout.
 */
export function lazurioSingleAccountStatus(
  providers:
    | ReadonlyArray<
        Pick<
          ServerProvider,
          "instanceId" | "driver" | "displayName" | "enabled" | "installed" | "auth"
        >
      >
    | null
    | undefined,
  options?: LazurioSingleAccountOptions,
): LazurioSingleAccountStatus {
  const list = providers ?? [];
  const targetDriver =
    options?.targetDriver ??
    (options?.targetInstanceId !== undefined
      ? list.find((provider) => provider.instanceId === options.targetInstanceId)?.driver
      : undefined);
  const scoped =
    targetDriver === undefined ? list : list.filter((provider) => provider.driver === targetDriver);

  const active: string[] = [];
  const activeSet = new Set<string>();
  let activeCount = 0;
  let activeCliAccount = false;

  for (const provider of scoped) {
    if (provider.auth.status !== "authenticated") continue;
    activeCount += 1;
    if (CLI_AI_DRIVERS.has(provider.driver)) activeCliAccount = true;
    const label = providerDisplayLabel(provider);
    if (!activeSet.has(label)) {
      activeSet.add(label);
      active.push(label);
    }
  }

  const unknown: string[] = [];
  const unknownSet = new Set<string>();
  if (active.length === 0) {
    for (const provider of scoped) {
      if (
        provider.enabled &&
        provider.installed &&
        CLI_AI_DRIVERS.has(provider.driver) &&
        provider.auth.status === "unknown"
      ) {
        const label = providerDisplayLabel(provider);
        if (!unknownSet.has(label)) {
          unknownSet.add(label);
          unknown.push(label);
        }
      }
    }
  }

  return {
    blockedByActive: active,
    blockedByUnknown: unknown,
    activeCliAccount,
    hasOverlap: activeCount > 1,
  };
}

/**
 * Whether the primary Environment may run upstream's ChatGPT handoff for another one: a Lazurio
 * Environment refuses it (Lazurio/t3code#145), so the target signs in itself, as it does with no
 * primary connected.
 */
export function runsChatGptHandoff(
  primaryConfig: Pick<ServerConfig, "lazurioFolder"> | null | undefined,
): boolean {
  return primaryConfig?.lazurioFolder === undefined;
}

/**
 * Whether a Codex instance is signed in to a ChatGPT account only T3 uses (T3's managed setup),
 * which a Lazurio Environment still lets the person disconnect, though never sign in to again.
 */
export function t3AccountToDisconnect(
  mode: "managed" | "existing" | undefined,
  provider: Pick<ServerProvider, "auth"> | undefined,
): boolean {
  return mode === "managed" && provider?.auth.status === "authenticated";
}
