/**
 * Lazurio overlay (root decision 0210, plan DEV-6676): Buddy's surface reads its frame here. The
 * frame (buddySurfaceFrame.ts) starts once per page, the first time Buddy's surface asks for it,
 * and then outlives the components that read it, so a page context is never lost between them.
 */
import { useSyncExternalStore } from "react";

import { type BuddyFrame, buddyWholeWindowForPanel, startBuddyFrame } from "./buddySurfaceFrame";
import { buddyHostElsewhere, buddyNewTabRefused } from "./buddySurfaceProtocol";

let frame: BuddyFrame | null = null;

/** The page's frame, started on first use. */
export function buddyFrame(): BuddyFrame {
  frame ??= startBuddyFrame(window);
  return frame;
}

/** A link opens the right panel: Buddy's small window goes to full screen first; elsewhere nothing. */
export const buddyOpensPanel = (): void => buddyWholeWindowForPanel(frame);

/** Whether Buddy's window sits on another Environment's page; never outside his T3 Code. */
export const buddyOnAnotherEnvironment = (): boolean =>
  frame !== null && buddyHostElsewhere(frame.hostOrigin, window.location.origin);

/** Why Buddy's window cannot show Nová karta on its page (`buddyNewTabRefused`); null outside it. */
export const buddyNewTabRefusal = (): "environment" | "module" | "application" | null =>
  frame === null ? null : buddyNewTabRefused(frame.hostOrigin, window.location.origin);

/** Outside Buddy's window the page never talks to a host, even when it is framed. */
const NO_FRAME: Omit<BuddyFrame, "stop"> = {
  hostOrigin: null,
  context: () => null,
  layout: () => "panel",
  shown: () => null,
  mode: () => null,
  subscribe: () => () => {},
  requestLayout: () => {},
};

/** The last valid page context, and the size the surface asked for last. */
export function useBuddyFrame(buddy: boolean) {
  const current = buddy ? buddyFrame() : NO_FRAME;
  const context = useSyncExternalStore(current.subscribe, current.context, () => null);
  const layout = useSyncExternalStore(current.subscribe, current.layout, () => "panel" as const);
  const shown = useSyncExternalStore(current.subscribe, current.shown, () => null);
  const mode = useSyncExternalStore(current.subscribe, current.mode, () => null);
  return {
    framed: current.hostOrigin !== null,
    context,
    layout,
    shown,
    mode,
    requestLayout: current.requestLayout,
  };
}
