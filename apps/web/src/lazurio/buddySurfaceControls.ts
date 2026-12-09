/**
 * Lazurio overlay: the controls and routing helpers of Buddy's window on the shared server.
 * T3's keys for the terminal and right panel stay the browser's while those panels are hidden;
 * the model, effort and mode picker stays T3's own.
 */
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";

import type { useChatShortcuts } from "~/components/chat/useChatShortcuts";

/** T3's shortcuts for the terminal and the right panel, which Buddy's small window hides. */
const UNUSED_PANEL_SHORTCUTS: ReadonlySet<KeybindingCommand> = new Set([
  "terminal.toggle",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.new",
  "terminal.close",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "rightPanel.close",
  "threadPanel.toggle",
  "diff.toggle",
]);

const NO_KEYBINDINGS: ResolvedKeybindingsConfig = [];

/**
 * The thread details rows a developer uses and a person talking to Buddy does not: where the
 * thread runs (Local checkout, a worktree), opening its folder in an editor, and project scripts.
 * Buddy's window hides them; Chat keeps them.
 */
const DEVELOPER_DETAILS = ["environment", "openIn", "scripts"] as const;

/**
 * The rows the thread details' menu offers in Buddy's window: none of the developer rows, which
 * his window never shows, so no choice there is a dead one. Chat offers them all.
 */
export function buddyThreadDetailsItems<I extends { readonly id: string }>(
  items: readonly I[],
  buddy: boolean,
): readonly I[] {
  if (!buddy) return items;
  return items.filter((item) => !(DEVELOPER_DETAILS as readonly string[]).includes(item.id));
}

/** The thread details' visibility in Buddy's window: the developer rows off, the rest as set. */
export function buddyThreadDetailsVisibility<V extends Readonly<Record<string, boolean>>>(
  visible: V,
  buddy: boolean,
): V {
  if (!buddy) return visible;
  const hidden: Record<string, boolean> = { ...visible };
  for (const id of DEVELOPER_DETAILS) if (id in hidden) hidden[id] = false;
  return hidden as V;
}

export type ChatShortcutsInput = Parameters<typeof useChatShortcuts>[0];

/**
 * The chat's shortcuts without the bindings of the terminal and right panel, and without project
 * scripts, which run in a terminal. Without a binding no key matches them, not even the chat's
 * guards that hold Mod+W for a closing terminal before any command runs, so their keys reach the
 * browser, as on any page that has no use for them.
 */
export function withoutUnusedShortcuts(input: ChatShortcutsInput): ChatShortcutsInput {
  return {
    ...input,
    keybindings: input.keybindings.filter(
      (binding) => !UNUSED_PANEL_SHORTCUTS.has(binding.command),
    ),
    scriptKeybindings: NO_KEYBINDINGS,
  };
}

/**
 * Whether a thread route leads to Buddy's thread: another project's thread, decided once it and
 * Buddy's project are known, or one the server confirmed missing, also on a server with no thread,
 * where Chat's redirect home does not run.
 */
export function leadsToBuddysThread(input: {
  readonly threadId: string;
  readonly buddyThreadId: string | null;
  readonly projectId: string | undefined;
  readonly missing: boolean;
  readonly buddyProjectIds: ReadonlySet<string>;
}): boolean {
  if (input.threadId === input.buddyThreadId) return false;
  if (input.missing) return true;
  if (input.projectId === undefined || input.buddyProjectIds.size === 0) return false;
  return !input.buddyProjectIds.has(input.projectId);
}

/**
 * Whether this page is Buddy's window on the shared server: the page's origin is the one the
 * server names for Buddy's window. On Chat's origin it is Chat.
 */
export function isBuddyWindowOrigin(
  config: { readonly lazurioBuddyOrigin?: string } | null | undefined,
  origin: string = globalThis.location?.origin ?? "",
): boolean {
  return config?.lazurioBuddyOrigin !== undefined && config.lazurioBuddyOrigin === origin;
}

/**
 * In Buddy's window, the address in Chat of a link to another thread of Buddy's Environment, as a
 * thread chip writes it on this page's origin (`/<environmentId>/<threadId>`, or `/threads/…`):
 * the window shows only Buddy's thread and leads every other one back to it. Null for any other
 * link, Buddy's own thread, another Environment's, or without Chat's origin.
 */
export function chatThreadLinkUrl(
  href: string,
  here: {
    readonly pageOrigin: string;
    readonly chatOrigin: string | undefined;
    readonly environmentId: string | null;
    readonly buddysThreadId: string | null;
  },
): string | null {
  if (here.chatOrigin === undefined || here.environmentId === null) return null;
  let url: URL;
  try {
    url = new URL(href, here.pageOrigin);
  } catch {
    return null;
  }
  if (url.origin !== here.pageOrigin) return null;
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  const [environmentId, threadId, ...rest] =
    segments[0] === "threads" ? segments.slice(1) : segments;
  if (environmentId === undefined || threadId === undefined || rest.length > 0) return null;
  const decoded = (segment: string) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return null;
    }
  };
  if (decoded(environmentId) !== here.environmentId) return null;
  if (here.buddysThreadId !== null && decoded(threadId) === here.buddysThreadId) return null;
  return `${here.chatOrigin}/${environmentId}/${threadId}`;
}

/**
 * The clicks that open a link: the primary button's `click` and the middle button's `auxclick`.
 * A right click (`auxclick` with button 2) keeps the browser's own menu.
 */
export const opensLink = (event: { readonly type: string; readonly button: number }): boolean =>
  (event.type === "click" && event.button === 0) ||
  (event.type === "auxclick" && event.button === 1);
