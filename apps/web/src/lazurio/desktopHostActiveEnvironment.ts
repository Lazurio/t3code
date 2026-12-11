import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts";

import { isValidHostedEnvironmentId } from "./hostedEnvironments";
import {
  hasLazurioHostedTransport,
  type LazurioHostedEnvironment,
  type LazurioRemoteDesktopHost,
} from "./remoteDesktopBridge";

/**
 * Lazurio overlay: Lazurio App frames its window by the Environment of the thread open in this
 * Chat, and its Environment switcher asks the Chat to open one. Only the host's own hosted
 * Environments ever cross: their list is the only proof the app knows an id.
 */
export interface ActiveEnvironmentLink {
  readonly report: (environmentId: string | null) => void;
  readonly dispose: () => void;
}

/** Null when the host has no hosted transport or neither active Environment hook. */
export function connectActiveEnvironmentHost(
  host: LazurioRemoteDesktopHost | undefined,
  openEnvironment: (environmentId: string) => void,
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
  const unsubscribeOpen = host.onOpenEnvironmentRequest?.((environmentId) => {
    if (disposed || typeof environmentId !== "string" || hosted?.has(environmentId) !== true) {
      return;
    }
    openEnvironment(environmentId);
  });

  return {
    report: (environmentId) => {
      active = environmentId;
      flush();
    },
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

type ProjectLike = Pick<EnvironmentProject, "environmentId" | "archivedAt">;

export interface StartThreadInEnvironmentDeps<P extends ProjectLike> {
  readonly readProjects: () => ReadonlyArray<P>;
  readonly subscribeProjects: (listener: (projects: ReadonlyArray<P>) => void) => () => void;
  /** Picks among the Environment's own live projects, as the app's default project choice does. */
  readonly pickProject: (projects: ReadonlyArray<P>) => ScopedProjectRef | null;
  readonly startThread: (projectRef: ScopedProjectRef) => void;
  readonly timeoutMs?: number;
}

/**
 * Starts a new thread in the Environment, waiting a bounded while for its first project when its
 * connection is still coming up. Returns a cancel that stops the wait.
 */
export function startThreadInEnvironment<P extends ProjectLike>(
  environmentId: string,
  deps: StartThreadInEnvironmentDeps<P>,
): () => void {
  const tryStart = (projects: ReadonlyArray<P>) => {
    const own = projects.filter(
      (project) => project.environmentId === environmentId && project.archivedAt == null,
    );
    const projectRef = own.length === 0 ? null : deps.pickProject(own);
    if (projectRef === null) return false;
    deps.startThread(projectRef);
    return true;
  };
  if (tryStart(deps.readProjects())) return () => {};

  let done = false;
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    done = true;
    clearTimeout(timeout);
    unsubscribe?.();
  };
  const timeout = setTimeout(stop, deps.timeoutMs ?? 15_000);
  unsubscribe = deps.subscribeProjects((projects) => {
    if (!done && tryStart(projects)) stop();
  });
  if (done) unsubscribe();
  return stop;
}
