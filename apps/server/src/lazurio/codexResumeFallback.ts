/**
 * Lazurio overlay: recovers `thread/resume` `modelProviderNotConfigured` errors by forking onto
 * the Environment's current default provider while preserving native conversation history.
 */
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Schema from "effect/Schema";

const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Matches Codex's `modelProviderNotConfigured` JSON-RPC error generically for any removed custom
 * model provider, without naming any specific retired provider.
 */
export function isCodexModelProviderNotConfiguredError(error: unknown): boolean {
  if (!isCodexAppServerRequestError(error)) return false;
  if (isPlainRecord(error.data) && error.data.type === "modelProviderNotConfigured") {
    return true;
  }
  return (
    error.code === -32600 &&
    /\bmodel provider\b.*\bno longer configured\b/i.test(error.errorMessage)
  );
}

/**
 * Builds `thread/fork` params from a `thread/resume` param map, dropping any `modelProvider` key so
 * Codex forks onto the host's currently configured default provider.
 */
export function forkParamsForRemovedModelProvider(
  threadId: string,
  resumeParams: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { modelProvider: _omitted, ...rest } = resumeParams;
  return { threadId, ...rest };
}
