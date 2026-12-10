/* oxlint-disable t3code/no-untranslated-copy -- Lazurio overlay maintains its own Czech/English copy */
/**
 * Lazurio overlay: on Buddy's window origin (`lazurioBuddyOrigin` in the server config) the web
 * client shows Buddy's conversation with Buddy's header, Control Plane button, day pane and day
 * lines, while keeping T3's model/effort/mode picker and full-screen panels.
 */
import type { LegendListRef } from "@legendapp/list/react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  CalendarDays,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentShellStatus } from "~/state/shell";
import { useEnvironmentThread } from "~/state/threads";
import { isThreadRouteSnapshotAuthoritative, resolveThreadRouteRenderState } from "~/threadRoutes";
import { useChatShortcuts } from "~/components/chat/useChatShortcuts";
import { Button } from "~/components/ui/button";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { SidebarProvider } from "~/components/ui/sidebar";
import { Spinner } from "~/components/ui/spinner";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  isRichTextBoldShortcut,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "~/keybindings";
import { isPreviewFocused } from "~/lib/previewFocus";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { setHostLocale } from "~/i18n/runtime";
import { subscribeRenderedAppearance, syncBrowserChromeTheme, useTheme } from "~/hooks/useTheme";
import { applyThemePalette } from "~/themePalette";
import { selectThreadRightPanelState } from "~/rightPanelStore";
import { primaryServerConfigAtom, primaryServerKeybindingsAtom } from "~/state/server";
import { usePrimaryEnvironmentId } from "~/state/environments";
import "./buddy-window.css";
import { ControlPlaneButton, useControlPlane } from "./LazurioControlPlane";
import {
  knowBuddysThread,
  knownBuddysThread,
  openBuddyThread,
  setBuddysThread,
  subscribeBuddysThread,
} from "./buddysThread";
import { selectThreadTerminalUiState } from "~/terminalUiStateStore";
import {
  chatThreadLinkUrl,
  type ChatShortcutsInput,
  isBuddyWindowOrigin,
  leadsToBuddysThread,
  opensLink,
  withoutUnusedShortcuts,
} from "./buddySurfaceControls";
import { isPlainPrimaryClick } from "./environmentBrowser";
import { pageRecordOf, productionRecordOf } from "./buddySurfacePage";
import { useLinkedUnlistedProjectIds } from "./unlistedRows";
import { usePrefersCzech } from "./language";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import {
  buddyEscapeTaken,
  buddyHostOfWindow,
  buddyPanelOverWholeWindow,
  buddyPanelOverWindow,
  buddyKnownLayout,
  buddyPanelsOffered,
  buddyWindowInView,
} from "./buddySurfaceFrame";
import { buddyWindowOf } from "./buddySurfaceProtocol";
import { buddyOpensPanel, useBuddyFrame } from "./useBuddyFrame";

type BuddyConfig = { readonly lazurioBuddyOrigin?: string } | null;

/** Buddy's surface: Buddy's window on the shared server. */
const isBuddySurfaceConfig = (config: BuddyConfig) => isBuddyWindowOrigin(config);

/**
 * Buddy's surface; null until the primary server's config is known, false without one. With
 * `environmentId`, only for that Environment: another Environment's thread is never Buddy's.
 */
export function useBuddySurfaceMode(environmentId?: string): boolean | null {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(primaryServerConfigAtom);
  if (primaryEnvironmentId === null) return false;
  if (environmentId !== undefined && environmentId !== primaryEnvironmentId) return false;
  return config === null ? null : isBuddySurfaceConfig(config);
}

/**
 * Whether the thread view counts as the person looking: not in Buddy's hidden window. A page a host
 * of the bubble frames waits for the host's word from its first render, before the config is known.
 */
export function useBuddyWindowInView(environmentId: string): boolean {
  const framed = buddyHostOfWindow(window) !== null;
  const { shown, context } = useBuddyFrame(useBuddySurfaceMode(environmentId) === true || framed);
  return buddyWindowInView(framed, shown, context !== null);
}

/**
 * Buddy's window's panels: `offered` the right panel and the terminal, never in his small window;
 * `wholeWindow` the right panel opens over the whole window on a narrow screen only
 * (`buddyPanelOverWindow`), with `backLabel` on its control back to the
 * conversation. A wide window, and Chat elsewhere, keep T3's own layout.
 */
export function useBuddyPanels() {
  const framed = buddyHostOfWindow(window) !== null;
  const narrow = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const { mode, layout } = useBuddyFrame(framed);
  const czech = useCzech(framed);
  const onApplication = buddyWindowOf(buddyHostOfWindow(window), null)?.kind === "production";
  const offered = buddyPanelsOffered(framed, buddyKnownLayout(mode, layout), narrow, onApplication);
  return {
    framed,
    offered,
    wholeWindow: buddyPanelOverWindow(framed, offered, narrow),
    backLabel: TEXT[czech ? "cs" : "en"].backToConversation,
  };
}

/**
 * A file or folder opened in Buddy's small window (`opened` changes with each open, `buddyOpenedPanel.ts`)
 * takes his window to full screen, where the right panel shows it; elsewhere nothing.
 */
export function useBuddyWholeWindowForOpenedFile(opened: string | null) {
  const last = useRef(opened);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the host page, outside React, for full screen when a file opens
  useEffect(() => {
    if (opened === last.current) return;
    last.current = opened;
    if (opened !== null) buddyOpensPanel();
  }, [opened]);
}

/** In Buddy's window, the way from the right panel over the whole window back to the conversation. */
export function BuddyBackToConversation(props: {
  readonly label: string;
  readonly onBack: () => void;
}) {
  return (
    <Button
      aria-label={props.label}
      onClick={props.onBack}
      size="icon-sm"
      title={props.label}
      variant="ghost"
    >
      <MessageSquare />
    </Button>
  );
}

/**
 * Escape over the right panel that covers Buddy's window goes back to the conversation, before the
 * frame would make the window small (buddySurfaceFrame.ts). A field or a dialog keeps its own.
 */
export function useBuddyPanelEscape(active: boolean, back: () => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the window's keys while the panel covers it.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (buddyEscapeTaken(document)) return;
      back();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, back]);
}

/** Buddy's surface, read outside React when a command runs: false until the config is known. */
export const isBuddySurfaceNow = (): boolean =>
  isBuddySurfaceConfig(appAtomRegistry.get(primaryServerConfigAtom));

const BUDDY_DAYS_ROUTE = "/api/lazurio/buddy/days";

interface BuddyDay {
  readonly day: string;
  readonly firstMessageId: string;
  readonly preview: string;
  readonly messages: number;
}

/**
 * The surface's effective language: follows the unified i18n resolution (explicit user language
 * setting first; when `"system"`, the host page's language in a frame, else the browser/OS
 * preference) so Buddy's own controls always agree with the active catalog.
 */
export function useCzech(buddy: boolean): boolean {
  const { context } = useBuddyFrame(buddy);
  return usePrefersCzech(context?.lang ?? null);
}

const TEXT = {
  cs: {
    fullscreen: "Na celou obrazovku",
    backToConversation: "Zpět k rozhovoru",
    panel: "Zmenšit do panelu",
    close: "Zavřít",
    days: "Dny",
    hideDays: "Skrýt dny",
    showDays: "Ukázat dny",
    today: "Dnes",
    yesterday: "Včera",
    opening: "Otevírám Buddyho…",
    notReady: "Buddy se teprve instaluje.",
    failed: "Buddyho se nepodařilo otevřít.",
    retry: "Zkusit znovu",
    removePage: "Neposílat stránku",
    placeholder: "Napište Buddymu…",
  },
  en: {
    fullscreen: "Full screen",
    backToConversation: "Back to the conversation",
    panel: "Back to the panel",
    close: "Close",
    days: "Days",
    hideDays: "Hide days",
    showDays: "Show days",
    today: "Today",
    yesterday: "Yesterday",
    opening: "Opening Buddy…",
    notReady: "Buddy is still being set up.",
    failed: "Buddy could not be opened.",
    retry: "Try again",
    removePage: "Don't send the page",
    placeholder: "Message Buddy…",
  },
} as const;

const NO_REMOVED_PAGES: ReadonlySet<string> = new Set();

/**
 * The page the next message in Buddy's composer carries: the last valid page context of the host,
 * unless the person removed that page's chip, which stays removed while the surface is open.
 * Another page shows its own chip. None outside Buddy's window or in a thread of another
 * Environment than Buddy's.
 */
export function useBuddyPage(environmentId: string) {
  const buddy = useBuddySurfaceMode(environmentId) === true;
  const { context } = useBuddyFrame(buddy);
  const text = useCzech(buddy) ? TEXT.cs : TEXT.en;
  const [removed, setRemoved] = useState<ReadonlySet<string>>(NO_REMOVED_PAGES);
  // The window by the parent's origin, as the browser checked it.
  const hostWindow = buddyWindowOf(buddyHostOfWindow(window), context?.environment?.id);
  // On an Application the routing record never depends on the page's context, which may come late,
  // be refused or be removed: a question from there must never be answered here by mistake.
  const production = hostWindow?.kind === "production" ? hostWindow : null;
  const fromContext = context === null ? null : pageRecordOf(context, hostWindow);
  const page = fromContext ?? (production === null ? null : productionRecordOf(production));
  const record =
    page !== null && (production !== null || !removed.has(page.contextId)) ? page : null;
  return {
    record,
    // An Application's chip stays: it carries where Buddy may work.
    removeLabel: production === null ? text.removePage : null,
    remove: () => {
      if (page !== null && production === null)
        setRemoved((current) => new Set([...current, page.contextId]));
    },
  };
}

const localDayOf = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** A day as the pane and the date lines name it: today, yesterday, else its date. */
function dayLabel(day: string, czech: boolean, now = new Date()): string {
  const text = czech ? TEXT.cs : TEXT.en;
  if (day === localDayOf(now)) return text.today;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day === localDayOf(yesterday)) return text.yesterday;
  const [year, month, date] = day.split("-").map(Number);
  return new Intl.DateTimeFormat(czech ? "cs-CZ" : "en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1));
}

let requestedMessageId: string | null = null;
const jumpListeners = new Set<() => void>();
/** Ask Buddy's timeline to bring a message into view; null takes back a request. */
export const requestJump = (messageId: string | null) => {
  requestedMessageId = messageId;
  for (const listener of jumpListeners) listener();
};
const subscribeJump = (listener: () => void) => {
  jumpListeners.add(listener);
  return () => jumpListeners.delete(listener);
};

const subscribeNothing = () => () => {};
const noTarget = () => null;

/**
 * Inside the timeline: brings the message a day pane asked for into view, loading earlier history
 * through it first when it is not loaded yet. Like the timeline's minimap, it first turns off
 * following the conversation's end, which would pin the list back to the bottom.
 */
export function useBuddyDayJump(input: {
  readonly buddy: boolean;
  readonly rows: ReadonlyArray<{
    readonly kind: string;
    readonly id: string;
    readonly message?: { readonly id: string };
  }>;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly onManualNavigation: () => void;
  readonly history?:
    | {
        readonly hasMoreHistory: boolean;
        readonly loading: boolean;
        readonly onLoadEarlier: (throughEntryId?: string) => void;
      }
    | undefined;
}) {
  // Another timeline, of another Environment or outside Buddy's window, never takes the jump.
  const target = useSyncExternalStore(
    input.buddy ? subscribeJump : subscribeNothing,
    input.buddy ? () => requestedMessageId : noTarget,
    noTarget,
  );
  const { rows, listRef, onManualNavigation, history } = input;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list, outside React, once the requested day's row is loaded
  useEffect(() => {
    if (target === null) return;
    onManualNavigation();
    const index = rows.findIndex((row) => row.kind === "message" && row.message?.id === target);
    if (index >= 0) {
      void listRef.current?.scrollToIndex({
        index,
        animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        viewOffset: 24,
      });
      requestJump(null);
      return;
    }
    if (history?.hasMoreHistory && !history.loading) history.onLoadEarlier(target);
    else if (!history?.hasMoreHistory) requestJump(null);
  }, [history, listRef, onManualNavigation, rows, target]);
}

const NO_DAY_LINES: ReadonlyMap<string, string> = new Map();

/** The id of each user message that opens a local day, with the day's label; none outside Buddy. */
export function useBuddyDayLines(
  rows: ReadonlyArray<{
    readonly kind: string;
    readonly id: string;
    readonly message?: { readonly role: string; readonly createdAt: string };
  }>,
  buddy: boolean,
): ReadonlyMap<string, string> {
  const czech = useCzech(buddy);
  if (!buddy) return NO_DAY_LINES;
  const lines = new Map<string, string>();
  let previous: string | null = null;
  for (const row of rows) {
    if (row.kind !== "message" || row.message?.role !== "user") continue;
    const day = localDayOf(new Date(row.message.createdAt));
    if (day !== previous) lines.set(row.id, dayLabel(day, czech));
    previous = day;
  }
  return lines;
}

export function BuddyDayLine({ label }: { readonly label: string }) {
  return (
    <div className="my-3 flex items-center gap-3 text-muted-foreground text-xs" role="separator">
      <span className="h-px flex-1 bg-border" />
      <span className="first-letter:uppercase">{label}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/** Buddy's composer: the message box asks for a message to Buddy. As T3's elsewhere. */
export function useBuddyComposer(environmentId: string) {
  const buddy = useBuddySurfaceMode(environmentId) === true;
  const text = useCzech(buddy) ? TEXT.cs : TEXT.en;
  return { placeholder: buddy ? text.placeholder : null };
}

type TerminalUiState = ReturnType<typeof selectThreadTerminalUiState>;

/**
 * The thread's terminal drawer as the chat reads it: in Buddy's surface closed and empty, whatever
 * the thread holds, since the surface has no terminal, so the composer keeps its focus. The stored
 * state and the shells stay as they are. As T3's elsewhere.
 */
export const buddyTerminalUiState = (buddy: boolean, state: TerminalUiState): TerminalUiState =>
  buddy ? selectThreadTerminalUiState({}, null) : state;

type RightPanelState = ReturnType<typeof selectThreadRightPanelState>;

/**
 * The thread's right panel as the chat reads it: closed and empty in Buddy's surface, which is only
 * the conversation (root decision 0210, addendum of HumanAndMachines/Lazurio#648); maximized over
 * his whole window (`wholeWindow`). The stored panel stays as it is. As T3's elsewhere.
 */
export const buddyRightPanelState = (
  buddy: boolean,
  state: RightPanelState,
  wholeWindow = false,
): RightPanelState => {
  if (buddy) return selectThreadRightPanelState({}, null);
  return wholeWindow ? buddyPanelOverWholeWindow(state) : state;
};

/** The chat's shortcuts, without those Buddy's small window hides. */
export function useBuddyChatShortcuts(buddy: boolean, input: ChatShortcutsInput) {
  useChatShortcuts(buddy ? withoutUnusedShortcuts(input) : input);
}

type DaySheet = { readonly open: boolean; readonly setOpen: (open: boolean) => void };

const BUDDY_THREAD_RETRIES = 5;
const BUDDY_THREAD_RETRY_MS = 5000;

type DayPaneToggle = { readonly shown: boolean; readonly toggle: () => void };

function BuddyHeader({
  daySheet,
  dayPane,
}: {
  readonly daySheet: DaySheet | null;
  readonly dayPane: DayPaneToggle | null;
}) {
  const { framed, layout, requestLayout } = useBuddyFrame(true);
  const { offered } = useBuddyPanels();
  const czech = useCzech(true);
  const text = czech ? TEXT.cs : TEXT.en;
  const environmentId = usePrimaryEnvironmentId();
  const threadId = useSyncExternalStore(subscribeBuddysThread, knownBuddysThread, noTarget);
  const [asked, setAsked] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for Buddy's thread when the window opened on it directly
  useEffect(() => {
    if (environmentId === null || threadId !== null) return;
    let timer: number | undefined;
    void knowBuddysThread().then((known) => {
      // A failed answer is asked again a few times, five seconds apart, not for ever.
      if (!known && asked < BUDDY_THREAD_RETRIES)
        timer = window.setTimeout(() => setAsked(asked + 1), BUDDY_THREAD_RETRY_MS);
    });
    return () => window.clearTimeout(timer);
  }, [environmentId, threadId, asked]);
  const threadRef =
    environmentId === null || threadId === null
      ? null
      : scopeThreadRef(environmentId, threadId as ThreadId);
  const controlPlane = useControlPlane(threadRef);
  return (
    <header
      className="flex h-12 shrink-0 items-center gap-2 border-b px-3"
      data-buddy-window-header
    >
      {dayPane === null ? null : <DayPaneButton {...dayPane} />}
      <span className="min-w-0 flex-1 truncate font-medium text-sm" data-buddy-window-title>
        Buddy
      </span>
      {daySheet === null ? null : <BuddyDaySheet {...daySheet} />}
      <ControlPlaneButton
        panelsOffered={offered}
        requestFullscreen={() => requestLayout("fullscreen")}
        snapshot={controlPlane}
        threadRef={threadRef}
      />
      {framed ? (
        <>
          <Button
            aria-label={layout === "fullscreen" ? text.panel : text.fullscreen}
            onClick={() => requestLayout(layout === "fullscreen" ? "panel" : "fullscreen")}
            size="icon-sm"
            title={layout === "fullscreen" ? text.panel : text.fullscreen}
            variant="ghost"
          >
            {layout === "fullscreen" ? <Minimize2 /> : <Maximize2 />}
          </Button>
          <Button
            aria-label={text.close}
            onClick={() => requestLayout("closed")}
            size="icon-sm"
            title={text.close}
            variant="ghost"
          >
            <X />
          </Button>
        </>
      ) : null}
    </header>
  );
}

const NO_DAYS: ReadonlyArray<BuddyDay> = [];
let days = NO_DAYS;
const dayListeners = new Set<() => void>();
let dayTimer: number | null = null;

async function readDays() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const response = await fetch(`${BUDDY_DAYS_ROUTE}?tz=${encodeURIComponent(zone)}`, {
    credentials: "same-origin",
  }).catch(() => null);
  if (!response?.ok) return;
  const body = (await response.json().catch(() => null)) as {
    days?: ReadonlyArray<BuddyDay>;
  } | null;
  days = body?.days ?? NO_DAYS;
  for (const listener of dayListeners) listener();
}

const readDaysWhenSeen = () => {
  if (document.visibilityState === "visible") void readDays();
};

/** The days, read while a pane shows them: on open, and every minute and on return while seen. */
function subscribeDays(listener: () => void) {
  dayListeners.add(listener);
  if (dayListeners.size === 1) {
    void readDays();
    dayTimer = window.setInterval(readDaysWhenSeen, 60_000);
    document.addEventListener("visibilitychange", readDaysWhenSeen);
  }
  return () => {
    dayListeners.delete(listener);
    if (dayListeners.size > 0) return;
    if (dayTimer !== null) window.clearInterval(dayTimer);
    dayTimer = null;
    document.removeEventListener("visibilitychange", readDaysWhenSeen);
  };
}

function useBuddyDays() {
  return useSyncExternalStore(
    subscribeDays,
    () => days,
    () => NO_DAYS,
  );
}

function BuddyDayList({ onPick }: { readonly onPick?: () => void }) {
  const czech = useCzech(true);
  const shown = useBuddyDays();
  return (
    <ul className="flex flex-col gap-0.5 px-1.5 pb-3">
      {shown.map((day) => (
        <li key={day.day}>
          <button
            className="flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => {
              onPick?.();
              requestJump(day.firstMessageId);
            }}
            type="button"
          >
            <span className="text-sm first-letter:uppercase">{dayLabel(day.day, czech)}</span>
            <span className="w-full truncate text-muted-foreground text-xs">{day.preview}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function BuddyDayPane() {
  const text = useCzech(true) ? TEXT.cs : TEXT.en;
  return (
    <nav aria-label={text.days} className="flex w-56 shrink-0 flex-col overflow-y-auto border-r">
      <h2 className="px-3 pt-3 pb-1 font-medium text-muted-foreground text-xs">{text.days}</h2>
      <BuddyDayList />
    </nav>
  );
}

/** Hides and shows the day pane beside the conversation, as T3's own button does its sidebar. */
function DayPaneButton({ shown, toggle }: DayPaneToggle) {
  const text = useCzech(true) ? TEXT.cs : TEXT.en;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = shortcutLabelForCommand(keybindings, "sidebar.toggle");
  const label = shown ? text.hideDays : text.showDays;
  return (
    <Button
      aria-label={label}
      aria-pressed={shown}
      onClick={toggle}
      size="icon-sm"
      title={shortcut ? `${label} (${shortcut})` : label}
      variant="ghost"
    >
      {shown ? <PanelLeftCloseIcon /> : <PanelLeftIcon />}
    </Button>
  );
}

const DAY_PANE_KEY = "lazurio:buddy-day-pane:v1";

/** The person's last choice to show or hide the day pane, or null when they made none. */
function readDayPane(): boolean | null {
  try {
    const value = localStorage.getItem(DAY_PANE_KEY);
    return value === "shown" ? true : value === "hidden" ? false : null;
  } catch {
    return null;
  }
}

/**
 * The day pane beside the conversation: shown by default where a wide window has room for it and
 * the right panel too, else hidden; the person's choice is kept and wins. T3's sidebar shortcut
 * toggles it, since Buddy's window has no T3 sidebar.
 */
function useDayPane(room: boolean): DayPaneToggle | null {
  const wide = useMediaQuery("lg");
  const [choice, setChoice] = useState(readDayPane);
  const shown = choice ?? wide;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const toggle = useStableCallback(() => {
    const next = !shown;
    setChoice(next);
    try {
      localStorage.setItem(DAY_PANE_KEY, next ? "shown" : "hidden");
    } catch {
      // Without storage the choice lasts until the page reloads.
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the sidebar shortcut, which toggles the day pane here
  useEffect(() => {
    if (!room) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]"))
        return;
      // The rich-text composer claims Mod+B only to bold selected text.
      if (
        isRichTextBoldShortcut(event, window.getSelection()) &&
        event.target instanceof HTMLElement &&
        event.target.closest('[data-composer-rich-text="true"]')
      )
        return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: { terminalFocus: isTerminalFocused(), previewFocus: isPreviewFocused() },
      });
      if (command !== "sidebar.toggle") return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [room, keybindings, toggle]);
  return room ? { shown, toggle } : null;
}

/** Where the conversation has no room beside it, the days open from the header over it. */
function BuddyDaySheet({ open, setOpen }: DaySheet) {
  const text = useCzech(true) ? TEXT.cs : TEXT.en;
  return (
    <>
      <Button
        aria-label={text.days}
        onClick={() => setOpen(true)}
        size="icon-sm"
        title={text.days}
        variant="ghost"
      >
        <CalendarDays />
      </Button>
      <Sheet onOpenChange={setOpen} open={open}>
        <SheetPopup side="left">
          <nav aria-label={text.days} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <SheetHeader>
              <SheetTitle>{text.days}</SheetTitle>
            </SheetHeader>
            <BuddyDayList onPick={() => setOpen(false)} />
          </nav>
        </SheetPopup>
      </Sheet>
    </>
  );
}

/**
 * In the bubble the surface wears the host page's appearance, through T3's own appearance
 * preference, judged by what T3 then resolves. Where T3 cannot wear it (storage blocked, or a saved
 * single-appearance theme), the document wears T3's standard palette in the host's appearance.
 */
function useHostTheme() {
  const { context } = useBuddyFrame(true);
  const host = context?.theme ?? null;
  const { resolvedTheme, appearanceMode, setAppearanceMode, refreshTheme } = useTheme();
  const standIn = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the host page's appearance, which arrives over postMessage, to the document
  useEffect(() => {
    if (host === null) return;
    if (resolvedTheme === host) {
      // T3 wears the host's appearance itself: it takes the document back.
      if (standIn.current) refreshTheme();
      standIn.current = false;
      return;
    }
    // The effect runs again with what T3 resolves once the preference is stored.
    if (appearanceMode !== host && setAppearanceMode(host)) return;
    standIn.current = true;
    const wear = () => {
      // "system" is T3's default theme, whose palette has both appearances.
      applyThemePalette("system", host);
      document.documentElement.classList.toggle("dark", host === "dark");
      syncBrowserChromeTheme();
    };
    wear();
    // T3 applies its saved theme again (another tab, a reload of its themes) without a new
    // snapshot when nothing it resolves changed, so the stand-in follows every application.
    return subscribeRenderedAppearance(wear);
  }, [host, resolvedTheme, appearanceMode, setAppearanceMode, refreshTheme]);
}

/** The conversation's timeline (MessagesTimeline), which holds the chat's links. */
const CONVERSATION = "[data-timeline-root]";

/** A link T3 opens away from its page, as the chat draws a web link: a `_blank` http(s) link. */
const isWebLink = (link: HTMLAnchorElement) =>
  link.target === "_blank" && (link.protocol === "https:" || link.protocol === "http:");

/**
 * A web link in Buddy's conversation opens in a new browser tab, never in T3's preview or right
 * panel. A plain click opens it there without an opener or referrer; a click with a modifier goes
 * to the browser as on any page. The window's capture phase runs before every handler of T3 that
 * would take the link into the app: the chat's own, and the Environment browser's on the document.
 */
function useLinksInNewTab() {
  const environmentId = usePrimaryEnvironmentId();
  const chatOrigin = useAtomValue(primaryServerConfigAtom)?.lazurioChatOrigin;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a window capture listener that must run before T3's own link handlers
  useEffect(() => {
    // A link to another thread opens it in Chat, in a new tab: this window leads it back to Buddy's.
    const toChat = (event: MouseEvent) => {
      if (!opensLink(event) || !(event.target instanceof Element)) return;
      const link = event.target.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      const url = chatThreadLinkUrl(link.getAttribute("href") ?? "", {
        pageOrigin: window.location.origin,
        chatOrigin,
        environmentId,
        buddysThreadId: knownBuddysThread(),
      });
      if (url === null) return;
      event.stopPropagation();
      event.preventDefault();
      window.open(url, "_blank", "noopener,noreferrer");
    };
    const open = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const link = event.target.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement) || !isWebLink(link)) return;
      if (link.closest(CONVERSATION) === null) return;
      event.stopPropagation();
      if (!isPlainPrimaryClick(event)) return;
      event.preventDefault();
      window.open(link.href, "_blank", "noopener,noreferrer");
    };
    window.addEventListener("click", toChat, true);
    window.addEventListener("auxclick", toChat, true);
    window.addEventListener("click", open, true);
    return () => {
      window.removeEventListener("click", toChat, true);
      window.removeEventListener("auxclick", toChat, true);
      window.removeEventListener("click", open, true);
    };
  }, [chatOrigin, environmentId]);
}

/**
 * In the bubble the i18n runtime follows the host page's language (`cs`/`en`) when the user's own
 * language preference is `"system"`, so Czech Environments show Czech UI copy even when the
 * browser itself is set to English.
 */
function useHostLanguage() {
  const { context } = useBuddyFrame(true);
  const hostLang = context?.lang ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the host page's language, which arrives over postMessage, to the i18n runtime
  useEffect(() => {
    setHostLocale(hostLang);
    return () => {
      setHostLocale(null);
    };
  }, [hostLang]);
}

/**
 * The app around Buddy's thread, in place of T3's sidebar and command palette. The day pane is
 * beside the conversation where the window has room for it, as in full screen, and opens from the
 * header elsewhere. A link in the conversation opens in a new tab.
 */
export function BuddySurfaceLayout({ children }: { readonly children: ReactNode }) {
  useHostTheme();
  useHostLanguage();
  useLinksInNewTab();
  const roomForDays = useMediaQuery("sm");
  const { framed } = useBuddyFrame(true);
  // T3's thread controls sit fixed at the window's top right, in Buddy's header: they move left of
  // Buddy's own buttons there (Control Plane, days, size, close: an icon-sm button and the header's
  // gap each), and the open day sheet
  // covers them. Their row moves up to the header's centre line, so both sets sit at one height.
  const ownControls = 1 + (roomForDays ? 0 : 1) + (framed ? 2 : 0);
  const [daysOpen, setDaysOpen] = useState(false);
  const dayPane = useDayPane(roomForDays);
  return (
    <div
      className="flex h-dvh w-full min-w-0 flex-col bg-background [--workspace-controls-right:calc(env(safe-area-inset-right)+0.75rem+var(--buddy-own-controls)*2.5rem)] sm:[--workspace-controls-right:calc(env(safe-area-inset-right)+0.75rem+var(--buddy-own-controls)*2.25rem)] [&[data-buddy-days-open]_[data-workspace-titlebar-controls]]:hidden"
      data-buddy-days-open={daysOpen && !roomForDays ? "" : undefined}
      data-lazurio-buddy-surface
      data-buddy-window-design=""
      style={
        {
          "--buddy-own-controls": ownControls,
          // Centred on the header's content box: h-12 less its bottom border.
          "--workspace-controls-top": "calc((3rem - 1px - var(--workspace-topbar-height)) / 2)",
        } as CSSProperties
      }
    >
      <BuddyHeader
        dayPane={dayPane}
        daySheet={roomForDays ? null : { open: daysOpen, setOpen: setDaysOpen }}
      />
      <div className="flex min-h-0 flex-1">
        {dayPane?.shown ? <BuddyDayPane /> : null}
        {/* T3's routes keep their sidebar parts (the settings nav's menu buttons read
            useSidebar), but Buddy's window shows no sidebar: the context without its frame
            (Lazurio/t3code#311). */}
        <SidebarProvider className="contents">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        </SidebarProvider>
      </div>
    </div>
  );
}

type Opening = { readonly attempt: number; readonly outcome: "not-ready" | "failed" };

/**
 * Whether a thread route leads to Buddy's thread instead (BuddySurfaceIndex, as `/` does): in
 * Buddy's window every thread of its Environment but the one the server named Buddy's. A thread of
 * another Environment stays T3's.
 */
export function useLeadsToBuddysThread(
  threadRef: { readonly environmentId: string; readonly threadId: string } | null,
): boolean {
  const buddy = useBuddySurfaceMode(threadRef?.environmentId) === true;
  const known = useSyncExternalStore(subscribeBuddysThread, knownBuddysThread, noTarget);
  const shell = useThreadShell(
    threadRef === null
      ? null
      : scopeThreadRef(threadRef.environmentId as EnvironmentId, threadRef.threadId as ThreadId),
  );
  const environmentId = (threadRef?.environmentId ?? null) as EnvironmentId | null;
  // Buddy's project from the server's Buddy folder, known on a fresh load before `/` ever ran.
  const buddyProjectIds = useLinkedUnlistedProjectIds(environmentId);
  // Whether the server confirmed the thread missing, as ThreadRouteView decides it.
  const shellStatus = useEnvironmentShellStatus(environmentId);
  const asked = buddy && shell === null && threadRef !== null;
  const detail = useEnvironmentThread(
    asked ? environmentId : null,
    asked ? (threadRef.threadId as ThreadId) : null,
  );
  const draftThread = useComposerDraftStore((store) =>
    asked
      ? store.getDraftThreadByRef(
          scopeThreadRef(threadRef.environmentId as EnvironmentId, threadRef.threadId as ThreadId),
        )
      : null,
  );
  if (threadRef === null || !buddy) return false;
  const missing =
    resolveThreadRouteRenderState({
      bootstrapComplete: isThreadRouteSnapshotAuthoritative(shellStatus),
      serverThreadExists: shell !== null,
      serverThreadDeleted: shell?.deletedAt != null,
      unlistedThreadDetail: detail,
      draftThreadExists: draftThread !== null,
    }) === "missing";
  return leadsToBuddysThread({
    threadId: threadRef.threadId,
    buddyThreadId: known,
    projectId: shell?.projectId,
    missing,
    buddyProjectIds,
  });
}

/** `/` and every other thread in Buddy's window: Buddy's thread, found or made by the server. */
export function BuddySurfaceIndex() {
  const environmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  const text = useCzech(true) ? TEXT.cs : TEXT.en;
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<Opening | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for Buddy's thread when the surface opens or retries
  useEffect(() => {
    if (environmentId === null) return;
    let current = true;
    void openBuddyThread().then((outcome) => {
      if (!current) return;
      if (outcome === "not-ready" || outcome === "failed") {
        setFailure({ attempt, outcome });
        return;
      }
      setBuddysThread(outcome.threadId);
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: outcome.threadId },
        replace: true,
      });
    });
    return () => {
      current = false;
    };
  }, [attempt, environmentId, navigate]);
  const outcome = failure?.attempt === attempt ? failure.outcome : "opening";
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      {outcome === "opening" ? (
        <>
          <Spinner />
          <p className="text-muted-foreground">{text.opening}</p>
        </>
      ) : (
        <>
          <p>{outcome === "not-ready" ? text.notReady : text.failed}</p>
          <Button onClick={() => setAttempt((current) => current + 1)} variant="ghost">
            {text.retry}
          </Button>
        </>
      )}
    </div>
  );
}
