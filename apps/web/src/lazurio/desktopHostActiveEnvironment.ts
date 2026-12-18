import type { HostOpenOrder } from "./desktopHostOpenRequests";
import { isValidHostedEnvironmentId } from "./hostedEnvironments";
import {
  hasLazurioHostedTransport,
  type LazurioHostedEnvironment,
  type LazurioRemoteDesktopHost,
} from "./remoteDesktopBridge";

/**
 * Lazurio overlay: Lazurio App frames its window by the Environment of the thread open in this
 * Chat, and its Environment switcher sends numbered orders to open one (desktopHostOpenRequests).
 * Only the host's own hosted Environments ever cross: their list is the only proof the app knows
 * an id.
 */
export interface ActiveEnvironmentLink {
  readonly report: (environmentId: string | null) => void;
  readonly isHosted: (environmentId: string) => boolean;
  readonly dispose: () => void;
}

/** Only the three orders, a request id and, for prepare, an Environment id pass. */
export function decodeHostOpenOrder(value: unknown): HostOpenOrder | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, requestId, environmentId } = value as Record<string, unknown>;
  if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId <= 0) {
    return null;
  }
  if (kind === "cancel" || kind === "commit") return { kind, requestId };
  if (kind === "prepare" && typeof environmentId === "string" && environmentId.length > 0) {
    return { kind, requestId, environmentId };
  }
  return null;
}

/** Null when the host has no hosted transport or neither active Environment hook. */
export function connectActiveEnvironmentHost(
  host: LazurioRemoteDesktopHost | undefined,
  onOrder: (order: HostOpenOrder) => void,
  onHostedChange: () => void = () => {},
): ActiveEnvironmentLink | null {
  if (!hasLazurioHostedTransport(host)) return null;
  if (host.reportActiveEnvironment === undefined && host.onOpenEnvironmentRequest === undefined) {
    return null;
  }

  // Null until the host's list arrives, so the first report is the real one, not a null flash.
  let hosted: ReadonlySet<string> | null = null;
  let active: string | null = null;
  let reported: string | null | undefined;
  let listedBySubscription = false;
  let disposed = false;

  const flush = () => {
    if (disposed || hosted === null) return;
    const next = active !== null && hosted.has(active) ? active : null;
    if (next === reported) return;
    reported = next;
    host.reportActiveEnvironment?.(next);
  };
  const setHosted = (environments: readonly LazurioHostedEnvironment[]) => {
    hosted = new Set(
      environments
        .map((environment) => environment.environmentId)
        .filter((environmentId) => isValidHostedEnvironmentId(environmentId)),
    );
    flush();
    if (!disposed) onHostedChange();
  };

  const unsubscribeList = host.onHostedEnvironmentsChange((environments) => {
    listedBySubscription = true;
    setHosted(environments);
  });
  void host.getHostedEnvironments().then(
    (environments) => {
      if (!listedBySubscription) setHosted(environments);
    },
    () => {
      if (!listedBySubscription) setHosted([]);
    },
  );
  // An order before the host's list arrived waits for nothing: the app repeats a choice it needs.
  const unsubscribeOpen = host.onOpenEnvironmentRequest?.((value) => {
    const order = decodeHostOpenOrder(value);
    if (disposed || order === null || hosted === null) return;
    onOrder(order);
  });

  return {
    report: (environmentId) => {
      active = environmentId;
      flush();
    },
    isHosted: (environmentId) => hosted?.has(environmentId) === true,
    // The Chat's view goes (the pairing page, a reload): the app stops framing a thread's
    // Environment the person no longer sees.
    dispose: () => {
      if (!disposed && reported !== undefined && reported !== null) {
        reported = null;
        host.reportActiveEnvironment?.(null);
      }
      disposed = true;
      unsubscribeList();
      unsubscribeOpen?.();
    },
  };
}
