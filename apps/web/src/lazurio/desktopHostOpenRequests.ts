/**
 * Lazurio overlay: Chat's side of Lazurio App's open contract (Lazurio/lazurio-app-v2,
 * docs/architecture/v2-boundary.md §4). The app sends numbered orders for its switcher's choice;
 * this Chat answers them. The app holds the only deadline: nothing here has a timer.
 *
 * Kept per document only: a reload or another sign-in starts empty.
 */

export type HostOpenOrder =
  | { readonly kind: "prepare"; readonly requestId: number; readonly environmentId: string }
  | { readonly kind: "cancel"; readonly requestId: number }
  | { readonly kind: "commit"; readonly requestId: number };

export interface HostOpenAnswer {
  readonly kind: "ready" | "opened" | "cancelled" | "failed";
  readonly requestId: number;
}

/** What Chat shows: its route target's key, its Environment, and where the router stands. */
export interface ShownPlace {
  readonly key: string | null;
  readonly environmentId: string | null;
  readonly href: string;
}

export type ProjectSearch<P> =
  | { readonly kind: "found"; readonly project: P }
  | { readonly kind: "wait" }
  | { readonly kind: "failed" };

export interface OpenRequestsDeps<P> {
  readonly answer: (answer: HostOpenAnswer) => void;
  readonly isHosted: (environmentId: string) => boolean;
  /** The place shown now, from the rendered route, and whether no navigation is pending. */
  readonly shown: () => ShownPlace;
  readonly settled: () => boolean;
  /** The project today's choice picks in the Environment, or why there is none yet. */
  readonly findProject: (environmentId: string) => ProjectSearch<P>;
  readonly subscribeProjects: (listener: () => void) => () => void;
  /** The one write: a new or reused empty draft, then its navigation, marked as this request's. */
  readonly startThread: (project: P, requestId: number) => Promise<{ readonly key: string } | null>;
  /** A navigation of this Chat's own, marked as this request's. */
  readonly navigate: (href: string, requestId: number, replace: boolean) => Promise<void>;
  /** A thread that still exists unarchived, or a draft not promoted, in this Environment. */
  readonly isValidTarget: (key: string, environmentId: string) => boolean;
}

interface Current {
  readonly requestId: number;
  readonly environmentId: string;
  readonly origin: ShownPlace;
  readonly movesAtPrepare: number;
  phase: "prepared" | "ready" | "committed" | "opened";
  expected: string | null;
  movesAtCommit: number;
  /** A switch away from the origin's Environment by a write, not a return or a stay. */
  switchedAway: boolean;
  /** The origin's Environment left the hosted list after prepare: no origin is kept. */
  originRemoved: boolean;
  stopWaiting: (() => void) | null;
}

interface Origin {
  readonly place: ShownPlace;
  readonly environmentId: string;
  readonly moves: number;
  readonly forRequestId: number;
}

export interface OpenRequests {
  readonly order: (order: HostOpenOrder) => void;
  /** The rendered route changed. */
  readonly shownChanged: () => void;
  /**
   * The router's history moved. requestId only for a push or replace by one of these requests'
   * own navigations; null for the person's moves, Back and Forward included.
   */
  readonly historyMoved: (requestId: number | null) => void;
  readonly hostedChanged: () => void;
  readonly dispose: () => void;
}

export function createOpenRequests<P>(deps: OpenRequestsDeps<P>): OpenRequests {
  let disposed = false;
  let latestSeen = 0;
  // Moves of the history that are not the current request's own navigation.
  let foreignMoves = 0;
  let current: Current | null = null;
  // Only after a late opened that the app cancelled; for the next request only (§4, last row).
  let origin: Origin | null = null;

  const send = (kind: HostOpenAnswer["kind"], requestId: number) => {
    if (!disposed) deps.answer({ kind, requestId });
  };

  const end = (request: Current) => {
    request.stopWaiting?.();
    request.stopWaiting = null;
    if (current === request) current = null;
  };

  // Chat's own navigation of this request, still pending and not overtaken: the newer navigation
  // to the place still shown wins, so the request's target never shows.
  const fence = (request: Current) => {
    if (request.phase !== "committed" || foreignMoves !== request.movesAtCommit) return;
    if (deps.shown().key === request.expected) return;
    void deps.navigate(request.origin.href, request.requestId, true);
  };

  const usableOrigin = (requestId: number, environmentId: string): Origin | null => {
    const kept = origin;
    if (kept === null || kept.forRequestId !== requestId) return null;
    if (kept.environmentId !== environmentId || kept.moves !== foreignMoves) return null;
    if (kept.place.key === null || !deps.isHosted(environmentId)) return null;
    return deps.isValidTarget(kept.place.key, environmentId) ? kept : null;
  };

  const alreadyThere = (environmentId: string) => {
    const shown = deps.shown();
    return (
      deps.settled() &&
      shown.environmentId === environmentId &&
      shown.key !== null &&
      deps.isValidTarget(shown.key, environmentId)
    );
  };

  const checkReady = (request: Current) => {
    if (current !== request || request.phase !== "prepared") return;
    if (deps.shown().key !== request.origin.key) {
      // The person moved before anything was written: Chat ends the request itself.
      end(request);
      send("cancelled", request.requestId);
      return;
    }
    if (
      alreadyThere(request.environmentId) ||
      usableOrigin(request.requestId, request.environmentId) !== null
    ) {
      request.phase = "ready";
      request.stopWaiting?.();
      request.stopWaiting = null;
      send("ready", request.requestId);
      return;
    }
    const search = deps.findProject(request.environmentId);
    if (search.kind === "failed") {
      end(request);
      send("failed", request.requestId);
      return;
    }
    if (search.kind === "found") {
      request.phase = "ready";
      request.stopWaiting?.();
      request.stopWaiting = null;
      send("ready", request.requestId);
      return;
    }
    // No project yet: wait for one, without a timer; the app's cancel ends the wait.
    request.stopWaiting ??= deps.subscribeProjects(() => checkReady(request));
  };

  const checkOpened = (request: Current) => {
    if (current !== request || request.phase !== "committed" || request.expected === null) return;
    const shown = deps.shown();
    if (shown.key === request.expected && deps.isValidTarget(shown.key, request.environmentId)) {
      request.phase = "opened";
      send("opened", request.requestId);
      return;
    }
    // The navigation ended elsewhere: the person moved on.
    if (deps.settled() && foreignMoves !== request.movesAtCommit) {
      end(request);
      send("cancelled", request.requestId);
    }
  };

  const commit = async (request: Current) => {
    request.phase = "committed";
    request.movesAtCommit = foreignMoves;
    const kept = usableOrigin(request.requestId, request.environmentId);
    origin = null;
    if (alreadyThere(request.environmentId)) {
      request.expected = deps.shown().key;
      checkOpened(request);
      return;
    }
    if (kept !== null) {
      request.expected = kept.place.key;
      await deps.navigate(kept.place.href, request.requestId, false);
      checkOpened(request);
      return;
    }
    const search = deps.findProject(request.environmentId);
    if (search.kind !== "found") {
      end(request);
      send("failed", request.requestId);
      return;
    }
    request.switchedAway = request.origin.environmentId !== request.environmentId;
    const started = await deps.startThread(search.project, request.requestId);
    if (current !== request) return;
    if (started === null) {
      end(request);
      send("failed", request.requestId);
      return;
    }
    request.expected = started.key;
    checkOpened(request);
  };

  const prepare = (requestId: number, environmentId: string) => {
    // A newer prepare ends an earlier request without keeping an origin (the app sends one only
    // after the earlier request ended for it).
    if (current !== null) {
      fence(current);
      end(current);
    }
    if (origin !== null && origin.forRequestId !== requestId) origin = null;
    const request: Current = {
      requestId,
      environmentId,
      origin: deps.shown(),
      movesAtPrepare: foreignMoves,
      phase: "prepared",
      expected: null,
      movesAtCommit: foreignMoves,
      switchedAway: false,
      originRemoved: false,
      stopWaiting: null,
    };
    current = request;
    if (!deps.isHosted(environmentId)) {
      end(request);
      send("failed", requestId);
      return;
    }
    checkReady(request);
  };

  const cancel = (requestId: number) => {
    const request = current;
    if (request === null || request.requestId !== requestId) {
      // Unknown, earlier or already ended: confirmed all the same, so the app never waits on it.
      send("cancelled", requestId);
      return;
    }
    if (request.phase === "opened") {
      // Shown already: nothing is taken back. Kept for the next explicit choice only.
      if (
        request.switchedAway &&
        !request.originRemoved &&
        foreignMoves === request.movesAtPrepare &&
        request.origin.environmentId !== null
      ) {
        origin = {
          place: request.origin,
          environmentId: request.origin.environmentId,
          moves: foreignMoves,
          forRequestId: requestId + 1,
        };
      }
    } else {
      fence(request);
    }
    end(request);
    send("cancelled", requestId);
  };

  return {
    order: (order) => {
      if (disposed) return;
      if (order.kind === "prepare") {
        if (order.requestId <= latestSeen) return;
        latestSeen = order.requestId;
        prepare(order.requestId, order.environmentId);
        return;
      }
      if (order.kind === "cancel") {
        cancel(order.requestId);
        return;
      }
      const request = current;
      if (request === null || request.requestId !== order.requestId) return;
      if (request.phase !== "ready") return;
      void commit(request);
    },
    shownChanged: () => {
      const request = current;
      if (request === null) return;
      if (request.phase === "prepared" || request.phase === "ready") {
        if (deps.shown().key !== request.origin.key) {
          end(request);
          send("cancelled", request.requestId);
        }
        return;
      }
      checkOpened(request);
    },
    historyMoved: (requestId) => {
      if (requestId === null) foreignMoves += 1;
    },
    hostedChanged: () => {
      // An Environment that left the list ends a kept origin; listed again, it does not return.
      if (origin !== null && !deps.isHosted(origin.environmentId)) origin = null;
      const request = current;
      const from = request?.origin.environmentId ?? null;
      if (request !== null && from !== null && !deps.isHosted(from)) request.originRemoved = true;
      if (
        request !== null &&
        request.phase === "prepared" &&
        !deps.isHosted(request.environmentId)
      ) {
        end(request);
        send("failed", request.requestId);
      }
    },
    dispose: () => {
      disposed = true;
      if (current !== null) end(current);
      origin = null;
    },
  };
}
