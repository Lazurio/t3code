/**
 * Lazurio overlay (root decision 0210, plan DEV-6676): the controls of Buddy's chat. The composer
 * offers no model, effort, access or mode (the Platform sets them in Hermes's config, and Buddy has
 * full access), only Hermes's Normal / Fast where offered; the queue holds the person's messages, and
 * T3's keys for the terminal, right panel and those choices stay the browser's.
 */
import { getDescriptorStringValue } from "@t3tools/client-runtime/model-traits";
import type {
  KeybindingCommand,
  ModelSelection,
  ProviderDriverKind,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ResolvedKeybindingsConfig,
  ServerProviderModel,
} from "@t3tools/contracts";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";

import type { useChatShortcuts } from "~/components/chat/useChatShortcuts";
import { getProviderModelCapabilities } from "~/providerModels";

/** Hermes's ACP session option for its speed (Lazurio/hermes-agent), a select of these values. */
const BUDDY_SPEED_OPTION_ID = "fast";
const BUDDY_SPEEDS = ["normal", "fast"] as const;
export type BuddySpeed = (typeof BUDDY_SPEEDS)[number];

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

export const isBuddySpeed = (value: unknown): value is BuddySpeed =>
  BUDDY_SPEEDS.some((speed) => speed === value);

/** What the composer has chosen for its provider: the model and the options it holds for it. */
export interface BuddyComposerSelection {
  readonly provider: ProviderDriverKind;
  readonly model: string;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly modelOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
}

/**
 * Hermes's speed option for the composer's model, carrying the composer's choice, when Hermes offers
 * it with both speeds; null otherwise.
 */
export function buddySpeedOption(selection: BuddyComposerSelection): SelectDescriptor | null {
  const option = getProviderOptionDescriptors({
    caps: getProviderModelCapabilities(selection.models, selection.model, selection.provider),
    selections: selection.modelOptions,
  }).find(
    (descriptor): descriptor is SelectDescriptor =>
      descriptor.id === BUDDY_SPEED_OPTION_ID && descriptor.type === "select",
  );
  return option !== undefined &&
    BUDDY_SPEEDS.every((speed) => option.options.some((choice) => choice.id === speed))
    ? option
    : null;
}

/**
 * The speed the switch shows: the person's choice, else the speed of Hermes's session; null for a
 * value it cannot name.
 */
export function buddySpeedOf(
  option: SelectDescriptor,
  selection: ModelSelection | null,
  reported: ModelSelection | null | undefined,
): BuddySpeed | null {
  const value = getDescriptorStringValue(option, selection, reported);
  return isBuddySpeed(value) ? value : null;
}

/** The options of the composer's selection once the person picks a speed: the speed alone. */
export const buddySpeedSelection = (speed: BuddySpeed): ReadonlyArray<ProviderOptionSelection> => [
  { id: BUDDY_SPEED_OPTION_ID, value: speed },
];

/** T3's shortcuts for the terminal and the right panel, which Buddy's surface does not have. */
const PANEL_SHORTCUTS: ReadonlyArray<KeybindingCommand> = [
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
];

/** T3's shortcuts for the composer's choices Buddy's chat does not offer. */
const CHOICE_SHORTCUTS: ReadonlyArray<KeybindingCommand> = [
  "modelPicker.toggle",
  "composer.effort",
  "composer.increaseEffort",
  "composer.decreaseEffort",
  "composer.mode",
];

const UNUSED_SHORTCUTS: ReadonlySet<KeybindingCommand> = new Set([
  ...PANEL_SHORTCUTS,
  ...CHOICE_SHORTCUTS,
]);
/** Buddy's window on the shared server keeps T3's picker, so only the panels go (GEN4). */
const UNUSED_PANEL_SHORTCUTS: ReadonlySet<KeybindingCommand> = new Set(PANEL_SHORTCUTS);

const NO_KEYBINDINGS: ResolvedKeybindingsConfig = [];

export type ChatShortcutsInput = Parameters<typeof useChatShortcuts>[0];

/**
 * The chat's shortcuts without the bindings of the terminal, the right panel and the composer's
 * choices, and without project scripts, which run in a terminal. Without a binding no key matches
 * them, not even the chat's guards that hold Mod+W for a closing terminal before any command runs,
 * so their keys reach the browser, as on any page that has no use for them.
 */
export function withoutUnusedShortcuts(
  input: ChatShortcutsInput,
  keepsChoices = false,
): ChatShortcutsInput {
  const unused = keepsChoices ? UNUSED_PANEL_SHORTCUTS : UNUSED_SHORTCUTS;
  return {
    ...input,
    keybindings: input.keybindings.filter((binding) => !unused.has(binding.command)),
    scriptKeybindings: NO_KEYBINDINGS,
  };
}

/** A message as the thread's projection holds it, as far as who wrote it goes. */
export interface QueueMessage {
  readonly id: string;
  readonly createdBy: string;
}

/**
 * The queued runs whose message the person wrote. A run whose message an agent or T3 wrote is left
 * out; one whose message the page has not loaded yet stays, as T3 shows it.
 */
export function personsQueuedRuns<Queued extends { readonly messageId: string }>(
  queued: ReadonlyArray<Queued>,
  messages: ReadonlyArray<QueueMessage> | undefined,
): ReadonlyArray<Queued> {
  const notThePersons = new Set(
    (messages ?? []).filter((message) => message.createdBy !== "user").map((message) => message.id),
  );
  if (!queued.some((run) => notThePersons.has(run.messageId))) return queued;
  return queued.filter((run) => !notThePersons.has(run.messageId));
}

/**
 * Whether a thread route leads to Buddy's thread: in GEN4 only another project's thread, decided
 * once it and Buddy's project are known, or one the server confirmed missing, also on a server
 * with no thread, where Chat's redirect home does not run.
 */
export function leadsToBuddysThread(input: {
  readonly threadId: string;
  readonly buddyThreadId: string | null;
  readonly hermes: boolean;
  readonly projectId: string | undefined;
  readonly missing: boolean;
  readonly buddyProjectIds: ReadonlySet<string>;
}): boolean {
  if (input.threadId === input.buddyThreadId) return false;
  if (input.hermes || input.missing) return true;
  if (input.projectId === undefined || input.buddyProjectIds.size === 0) return false;
  return !input.buddyProjectIds.has(input.projectId);
}

/**
 * Whether this page is Buddy's window on the shared server (GEN4, plan LZD-0033 R3): the page's
 * origin is the one the server names for Buddy's window. On Chat's origin it is Chat.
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
