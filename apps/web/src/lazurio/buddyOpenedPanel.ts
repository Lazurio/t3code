/**
 * Lazurio overlay: which open of a file or folder in the right panel Buddy's small window should
 * answer by going to full screen. Every person's open is a user action of the panel store, so its
 * revision tells a repeated tap on the same file or the workspace root apart.
 */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  type useRightPanelStore,
} from "../rightPanelStore";

type PanelState = ReturnType<typeof useRightPanelStore.getState>;

/** The open file or folder's user action, or null where the panel shows none. */
export function buddyOpenedPanelKey(
  state: Pick<PanelState, "byThreadKey" | "userActionRevisionByThreadKey">,
  ref: ScopedThreadRef | null | undefined,
): string | null {
  if (!ref || !selectThreadRightPanelState(state.byThreadKey, ref).isOpen) return null;
  const kind = selectActiveRightPanelSurface(state.byThreadKey, ref)?.kind;
  if (kind !== "file" && kind !== "files") return null;
  const key = scopedThreadKey(ref);
  return `${key}:${state.userActionRevisionByThreadKey[key] ?? 0}`;
}
