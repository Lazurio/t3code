/* oxlint-disable t3code/no-untranslated-copy -- Lazurio overlay mirrors exact Czech/English copy from Lazurio App messages.ts */
import { parseLazurioHostedEnvironmentUrl } from "./hostedEnvironments";

// Tracks host-relay clock-skew refusals (`Lazurio/t3code#359`) for Lazurio hosted environments
// (`lazurio-app://<envId>.env/...`). Only HTTP `401 {"error":"clock-skew", ...}` and relayed
// WebSocket close `4401` with exact reason `"clock-skew"` trigger the card; every other error
// leaves this store untouched.

export const LAZURIO_CLOCK_SKEW_ERROR_CODE = "clock-skew" as const;
export const LAZURIO_CLOCK_SKEW_WS_CLOSE_CODE = 4401 as const;

// Exact localized copy mirrored from Lazurio App (`apps/desktop/src/ui/messages.ts`).
export const LAZURIO_CLOCK_SKEW_COPY = {
  cs: {
    message:
      "Chat se nepřipojil, protože hodiny tohoto počítače jdou o víc než minutu jinak. Zapněte v nastavení systému automatické nastavení data a času a zkuste to znovu.",
    retryLabel: "Zkusit znovu",
  },
  en: {
    message:
      "Chat couldn't connect because this computer's clock is off by more than a minute. Turn on automatic date and time in your system settings, then try again.",
    retryLabel: "Try again",
  },
} as const;

export interface ClockSkewRefusal {
  readonly environmentId: string;
  readonly message?: string;
  readonly retryLabel?: string;
}

const refusalsByEnvironment = new Map<string, ClockSkewRefusal>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyArray<ClockSkewRefusal> = [];

function publish(): void {
  snapshot = [...refusalsByEnvironment.values()];
  for (const listener of listeners) {
    listener();
  }
}

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function reportClockSkewRefusal(refusal: ClockSkewRefusal): void {
  const existing = refusalsByEnvironment.get(refusal.environmentId);
  const message = normalizeText(refusal.message) ?? existing?.message;
  const retryLabel = normalizeText(refusal.retryLabel) ?? existing?.retryLabel;
  if (
    existing !== undefined &&
    existing.message === message &&
    existing.retryLabel === retryLabel
  ) {
    return;
  }
  refusalsByEnvironment.set(refusal.environmentId, {
    environmentId: refusal.environmentId,
    ...(message !== undefined ? { message } : {}),
    ...(retryLabel !== undefined ? { retryLabel } : {}),
  });
  publish();
}

export function clearClockSkewRefusal(environmentId: string): void {
  if (!refusalsByEnvironment.delete(environmentId)) {
    return;
  }
  publish();
}

export function clearAllClockSkewRefusals(): void {
  if (refusalsByEnvironment.size === 0) {
    return;
  }
  refusalsByEnvironment.clear();
  publish();
}

export function getClockSkewRefusals(): ReadonlyArray<ClockSkewRefusal> {
  return snapshot;
}

export function subscribeClockSkewRefusals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function requestUrlOf(input: RequestInfo | URL): string | null {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.url;
  }
  return null;
}

/**
 * Inspects an HTTP response from a Lazurio hosted environment (`lazurio-app://<envId>.env/...`).
 * Records a clock-skew refusal strictly for `401` JSON `{"error":"clock-skew", ...}` and clears
 * any prior refusal for that environment once a 2xx response succeeds.
 */
export async function observeHostedHttpResponse(
  input: RequestInfo | URL,
  response: Response,
): Promise<boolean> {
  const url = requestUrlOf(input);
  if (url === null) {
    return false;
  }
  const parsed = parseLazurioHostedEnvironmentUrl(url);
  if (parsed === null) {
    return false;
  }
  if (response.ok) {
    clearClockSkewRefusal(parsed.environmentId);
    return false;
  }
  if (response.status !== 401) {
    return false;
  }
  let payload: unknown;
  try {
    payload = await response.clone().json();
  } catch {
    return false;
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    (payload as { readonly error?: unknown }).error !== LAZURIO_CLOCK_SKEW_ERROR_CODE
  ) {
    return false;
  }
  const body = payload as { readonly message?: unknown; readonly retryLabel?: unknown };
  const message = normalizeText(body.message);
  const retryLabel = normalizeText(body.retryLabel);
  reportClockSkewRefusal({
    environmentId: parsed.environmentId,
    ...(message !== undefined ? { message } : {}),
    ...(retryLabel !== undefined ? { retryLabel } : {}),
  });
  return true;
}

/**
 * Records a clock-skew refusal strictly when a relayed Lazurio host WebSocket closes with
 * code `4401` and exact reason `"clock-skew"`.
 */
export function observeHostedSocketClose(
  environmentId: string,
  code: number,
  reason: string,
  lastErrorMessage?: string,
): boolean {
  if (code !== LAZURIO_CLOCK_SKEW_WS_CLOSE_CODE || reason !== LAZURIO_CLOCK_SKEW_ERROR_CODE) {
    return false;
  }
  const message = normalizeText(lastErrorMessage);
  reportClockSkewRefusal({
    environmentId,
    ...(message !== undefined ? { message } : {}),
  });
  return true;
}

export function makeLazurioHostedFetch(
  baseFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): typeof globalThis.fetch {
  const hostedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await baseFetch(input, init);
    try {
      await observeHostedHttpResponse(input, response);
    } catch {
      // Never interfere with the caller's HTTP response handling.
    }
    return response;
  }) as typeof globalThis.fetch;
  return hostedFetch;
}
