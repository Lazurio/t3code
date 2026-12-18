import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { LayoutDashboard } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { useRightPanelStore } from "~/rightPanelStore";

import "./controlPlanePhone.css";

import {
  CONTROL_PLANE_NAME,
  CONTROL_PLANE_ROUTE,
  type ControlPlaneSnapshot,
  controlPlaneAttachment,
  parseControlPlaneSnapshot,
  withControlPlaneOpen,
  withControlPlaneRevision,
} from "./controlPlane";

const parseData = (data: unknown): unknown => {
  if (typeof data !== "string") return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
};

const snapshots = new Map<string, ControlPlaneSnapshot>();
const snapshotListeners = new Set<() => void>();
const subscribeSnapshots = (listener: () => void) => {
  snapshotListeners.add(listener);
  return () => snapshotListeners.delete(listener);
};

/** A revision Buddy's window received; the panel's form reads the thread's latest one. */
export function receiveControlPlaneSnapshot(environmentId: string, snapshot: ControlPlaneSnapshot) {
  // When it arrived, so an open form judges its due times by then at the latest.
  snapshots.set(`${environmentId}:${snapshot.threadId}`, { ...snapshot, receivedAt: Date.now() });
  for (const listener of snapshotListeners) listener();
}

/** The thread's latest snapshot outside React, so an async send loop checks live revisions. */
export function getControlPlaneSnapshot(threadKey: string): ControlPlaneSnapshot | null {
  return snapshots.get(threadKey) ?? null;
}

/** The thread's latest Control Plane revision as Buddy's window received it, for the panel's form. */
export function useControlPlaneSnapshot(
  threadRef: ScopedThreadRef | null,
): ControlPlaneSnapshot | null {
  const key = threadRef === null ? null : `${threadRef.environmentId}:${threadRef.threadId}`;
  return useSyncExternalStore(subscribeSnapshots, () =>
    key === null ? null : (snapshots.get(key) ?? null),
  );
}

/** The thread's Control Plane as published now; each new revision replaces its open tab in place. */
export function useControlPlane(threadRef: ScopedThreadRef | null): ControlPlaneSnapshot | null {
  const [latest, setLatest] = useState<ControlPlaneSnapshot | null>(null);
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the server's EventSource of the thread's Control Plane
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const ref = scopeThreadRef(environmentId, threadId);
    const events = new EventSource(
      `${CONTROL_PLANE_ROUTE}/events?threadId=${encodeURIComponent(threadId)}`,
    );
    events.addEventListener("snapshot", (event) => {
      const next = parseControlPlaneSnapshot(parseData(event.data));
      if (next === null || next.threadId !== threadId) return;
      setLatest(next);
      receiveControlPlaneSnapshot(environmentId, next);
      useRightPanelStore
        .getState()
        .lazurio(ref, true, (current) =>
          withControlPlaneRevision(current, controlPlaneAttachment(next)),
        );
    });
    return () => events.close();
  }, [environmentId, threadId]);
  // Another thread's last page is not this one's.
  return latest !== null && latest.threadId === threadId ? latest : null;
}

/** Opens the Control Plane in the right panel; in Buddy's small window it first asks for the full one. */
export function ControlPlaneButton(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly snapshot: ControlPlaneSnapshot | null;
  readonly panelsOffered: boolean;
  readonly requestFullscreen: () => void;
}) {
  const { snapshot, threadRef } = props;
  return (
    <Button
      aria-label={CONTROL_PLANE_NAME}
      disabled={snapshot === null || threadRef === null}
      onClick={() => {
        if (snapshot === null || threadRef === null) return;
        if (!props.panelsOffered) props.requestFullscreen();
        useRightPanelStore
          .getState()
          .lazurio(threadRef, false, (current) =>
            withControlPlaneOpen(current, controlPlaneAttachment(snapshot)),
          );
      }}
      size="icon-sm"
      title={CONTROL_PLANE_NAME}
      variant="ghost"
    >
      <LayoutDashboard />
    </Button>
  );
}
