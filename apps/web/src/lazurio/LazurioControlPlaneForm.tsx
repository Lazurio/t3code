/**
 * Lazurio overlay (plan LZD-0051, C7): the Control Plane form in the right panel, drawn by the app
 * from Buddy's description, phone width first. Answers in progress stay per item id and content
 * digest; "Co se odešle" shows the exact message and one "Potvrdit" sends it to Buddy's thread.
 * Nothing of the description runs: every text is shown as text.
 */
import { ExternalLinkIcon } from "lucide-react";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { useStableCallback } from "~/hooks/useStableCallback";
import { newMessageId } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { useCzech } from "./BuddySurface";
import {
  type ControlPlaneFormView,
  type DraftValue,
  type Drafts,
  type FormItem,
  type Outgoing,
  confirmable,
  draftsAfterSend,
  type DraftChange,
  draftsFor,
  expiredRevert,
  expiryTimerDelay,
  formTime,
  normalizeDrafts,
  pressingItems,
  urgencyOf,
  reopened,
  type SettledItem,
  type SentAnswers,
  sentAfter,
  settledItems,
  type MessageChannel,
  type IrreversibleCategory,
  textParts,
  unfoldedFor,
  withChange,
  withFolded,
  groupedItems,
  nextBoundary,
  nextPressingId,
  outgoingMessage,
  parseControlPlaneForm,
  revertible,
} from "./controlPlaneForm.logic";
import { useControlPlaneSnapshot } from "./LazurioControlPlane";
import { beginSend, endSend, isSending, subscribeSending } from "./controlPlaneSending";

import "./controlPlanePhone.css";

/** "1 odpověď", "2 odpovědi", "5 odpovědí". */
const answersCs = (n: number) =>
  `${n} ${new Intl.PluralRules("cs").select(n) === "one" ? "odpověď" : n < 5 ? "odpovědi" : "odpovědí"}`;

const TEXT = {
  cs: {
    review: "Co se odešle",
    confirm: "Potvrdit",
    back: "Zpět",
    // With an irreversible step that goes alone, both counts: the answers behind it are kept, not
    // lost, and go with the next send (Lazurio/t3code#309).
    ready: (n: number, held = 0) =>
      held > 0
        ? `Připraveno: nevratný krok a ${answersCs(held)}, odešlou se zvlášť`
        : n === 0
          ? "Zatím nic nevyplněno"
          : `Připraveno: ${answersCs(n)}`,
    recommended: "doporučeno",
    own: "Vlastní odpověď nebo poznámka",
    writeOwn: "Napsat vlastní odpověď",
    other: "Jiná odpověď",
    otherAnswer: "Vaše odpověď",
    addNote: "Přidat poznámku",
    answer: "Vaše odpověď",
    keep: "Ponechat",
    messageTo: "Komu",
    toKind: { direct: "člověk", group: "skupina" },
    channels: {
      whatsapp: "WhatsApp",
      email: "E-mail",
      teams: "Teams",
      github: "GitHub",
      other: "jiný kanál",
    },
    subject: "Předmět",
    attachments: "Přílohy",
    sendWhen: "Odeslat",
    approve: "Schválit znění",
    edit: "Upravit",
    reject: "Zamítnout",
    irreversible: "Nevratné",
    categories: {
      delete: "Smazání",
      payment: "Platba",
      publish: "Zveřejnění",
      server: "Server",
      exception: "Výjimka",
      access: "Přístup",
    },
    lastsUntil: "Platí do",
    approveStep: "Schválit",
    stepToApprove: "Nevratný krok ke schválení",
    stepToReject: "Nevratný krok k zamítnutí",
    held: (n: number) =>
      `Nevratný krok se odešle sám. ${n === 1 ? "Další odpověď zůstává" : n < 5 ? `Další ${n} odpovědi zůstávají` : `Dalších ${n} odpovědí zůstává`} na další odeslání.`,
    edited: "Upravené znění",
    wordingToApprove: "Znění ke schválení",
    editedWording: "Upravené znění ke schválení",
    revert: "Vrátit",
    revertCost: "Vrácení stojí",
    until: "Vrátit jde do",
    locale: "cs",
    done: "Vyřízeno",
    waiting: "Čeká na Buddyho",
    settled: (n: number) => `Vyřízeno (${n})`,
    overdue: "Po termínu",
    today: "Dnes",
    pressing: (n: number) => `Spěchá: ${n}`,
    nextPressing: "Další spěchající",
    sentAt: "Odesláno",
    closedByBuddy: "Uzavřel Buddy",
    answerAgain: "Odpovědět znovu",
    copy: "Kopírovat",
    copied: "Zkopírováno",
    showMore: "Zobrazit celé",
    showLess: "Sbalit",
    pick: (min: number, max: number) => (min === max ? `Vyberte ${min}` : `Vyberte ${min}–${max}`),
    sending: "Odesílám…",
    sent: "Odesláno Buddymu.",
    failed: "Odeslání se nepovedlo. Odpovědi zůstaly vyplněné, zkuste to znovu.",
    changed: "Zpráva se mezitím změnila. Zkontrolujte ji a potvrďte znovu.",
    expired:
      "Vrátit už nejde, lhůta vypršela. Tato volba se neodešle; zvolte Ponechat, nebo ji zrušte.",
    loading: "Control Plane se načítá.",
    empty: "Nic nečeká.",
  },
  en: {
    review: "What will be sent",
    confirm: "Confirm",
    back: "Back",
    ready: (n: number, held = 0) =>
      held > 0
        ? `Ready: the irreversible step and ${held} ${held === 1 ? "answer" : "answers"}, sent separately`
        : n === 0
          ? "Nothing filled in yet"
          : `Ready: ${n} ${n === 1 ? "answer" : "answers"}`,
    recommended: "recommended",
    own: "Your own answer or note",
    writeOwn: "Write your own answer",
    other: "Other answer",
    otherAnswer: "Your answer",
    addNote: "Add a note",
    answer: "Your answer",
    keep: "Keep",
    messageTo: "To",
    toKind: { direct: "a person", group: "a group" },
    channels: {
      whatsapp: "WhatsApp",
      email: "Email",
      teams: "Teams",
      github: "GitHub",
      other: "another channel",
    },
    subject: "Subject",
    attachments: "Attachments",
    sendWhen: "Send",
    approve: "Approve the wording",
    edit: "Edit",
    reject: "Reject",
    irreversible: "Irreversible",
    categories: {
      delete: "Deletion",
      payment: "Payment",
      publish: "Publication",
      server: "Server",
      exception: "Exception",
      access: "Access",
    },
    lastsUntil: "Lasts until",
    approveStep: "Approve",
    stepToApprove: "Irreversible step to approve",
    stepToReject: "Irreversible step to reject",
    held: (n: number) =>
      `The irreversible step goes alone. ${n === 1 ? "One more answer waits" : `${n} more answers wait`} for the next send.`,
    edited: "Edited wording",
    wordingToApprove: "Wording to approve",
    editedWording: "Edited wording to approve",
    revert: "Revert",
    revertCost: "Reverting costs",
    until: "Revertible until",
    locale: "en",
    done: "Done",
    waiting: "Waiting for Buddy",
    settled: (n: number) => `Settled (${n})`,
    overdue: "Overdue",
    today: "Today",
    pressing: (n: number) => `Pressing: ${n}`,
    nextPressing: "Next pressing",
    sentAt: "Sent",
    closedByBuddy: "Closed by Buddy",
    answerAgain: "Answer again",
    copy: "Copy",
    copied: "Copied",
    showMore: "Show all",
    showLess: "Show less",
    pick: (min: number, max: number) => (min === max ? `Pick ${min}` : `Pick ${min}–${max}`),
    sending: "Sending…",
    sent: "Sent to Buddy.",
    failed: "Sending failed. The answers stay filled in; try again.",
    changed: "The message changed meanwhile. Check it and confirm again.",
    expired:
      "Revert is no longer possible: its time ran out. This choice will not be sent; pick Keep or clear it.",
    loading: "The Control Plane is loading.",
    empty: "Nothing is waiting.",
  },
} as const;
type Words = (typeof TEXT)[keyof typeof TEXT];

const draftsKey = (thread: string) => `lazurio:control-plane-drafts:v1:${thread}`;
const draftsByThread = new Map<string, Drafts>();
const draftListeners = new Set<() => void>();
const EMPTY: Drafts = {};

function readStoredDrafts(thread: string): Drafts {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(draftsKey(thread)) ?? "null");
    if (typeof value !== "object" || value === null || Array.isArray(value)) return EMPTY;
    // Drafts kept in an earlier shape are stored again in today's, once.
    const drafts = normalizeDrafts(value as Drafts);
    if (JSON.stringify(drafts) !== JSON.stringify(value))
      localStorage.setItem(draftsKey(thread), JSON.stringify(drafts));
    return drafts;
  } catch {
    return EMPTY;
  }
}

function draftsOf(thread: string): Drafts {
  if (!draftsByThread.has(thread)) draftsByThread.set(thread, readStoredDrafts(thread));
  return draftsByThread.get(thread) ?? EMPTY;
}

function setDrafts(thread: string, drafts: Drafts) {
  draftsByThread.set(thread, drafts);
  try {
    if (Object.keys(drafts).length === 0) localStorage.removeItem(draftsKey(thread));
    else localStorage.setItem(draftsKey(thread), JSON.stringify(drafts));
  } catch {
    // Without storage the answers last until the page reloads.
  }
  for (const listener of draftListeners) listener();
}

// The answers that went, per thread, beside the drafts and with the same listeners.
const sentKey = (thread: string) => `lazurio:control-plane-sent:v1:${thread}`;
const sentByThread = new Map<string, SentAnswers>();
const NOTHING_SENT: SentAnswers = {};

function sentOf(thread: string): SentAnswers {
  if (!sentByThread.has(thread)) {
    let read: SentAnswers = NOTHING_SENT;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(sentKey(thread)) ?? "null");
      if (typeof value === "object" && value !== null && !Array.isArray(value))
        read = value as SentAnswers;
    } catch {
      // Unreadable storage: nothing went, as far as this page knows.
    }
    sentByThread.set(thread, read);
  }
  return sentByThread.get(thread) ?? NOTHING_SENT;
}

function setSent(thread: string, sent: SentAnswers) {
  sentByThread.set(thread, sent);
  try {
    if (Object.keys(sent).length === 0) localStorage.removeItem(sentKey(thread));
    else localStorage.setItem(sentKey(thread), JSON.stringify(sent));
  } catch {
    // Without storage "Vyřízeno" lasts until the page reloads.
  }
  for (const listener of draftListeners) listener();
}

// The open sections the person folded, per thread, kept in this browser beside the drafts.
const foldedKey = (thread: string) => `lazurio:control-plane-folded:v1:${thread}`;
const foldedByThread = new Map<string, ReadonlyArray<string>>();
const NOTHING_FOLDED: ReadonlyArray<string> = [];

function foldedOf(thread: string): ReadonlyArray<string> {
  if (!foldedByThread.has(thread)) {
    let read = NOTHING_FOLDED;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(foldedKey(thread)) ?? "null");
      if (Array.isArray(value)) read = value.filter((id): id is string => typeof id === "string");
    } catch {
      // Unreadable storage: every section open.
    }
    foldedByThread.set(thread, read);
  }
  return foldedByThread.get(thread) ?? NOTHING_FOLDED;
}

function setFolded(thread: string, folded: ReadonlyArray<string>) {
  foldedByThread.set(thread, folded);
  try {
    if (folded.length === 0) localStorage.removeItem(foldedKey(thread));
    else localStorage.setItem(foldedKey(thread), JSON.stringify(folded));
  } catch {
    // Without storage a fold lasts until the page reloads.
  }
  for (const listener of draftListeners) listener();
}

const subscribeDrafts = (listener: () => void) => {
  draftListeners.add(listener);
  return () => draftListeners.delete(listener);
};

export function LazurioControlPlaneForm(props: {
  readonly threadRef: ScopedThreadRef | undefined;
}) {
  const threadRef = props.threadRef ?? null;
  const snapshot = useControlPlaneSnapshot(threadRef);
  // The Environment's language where the server knows it; else the window's, as elsewhere in Buddy.
  const windowCzech = useCzech(true);
  const czech = snapshot?.lang === undefined ? windowCzech : snapshot.lang === "cs";
  const words = TEXT[czech ? "cs" : "en"];
  const form = snapshot?.form === undefined ? null : parseControlPlaneForm(snapshot.form);
  const thread = threadRef === null ? null : `${threadRef.environmentId}:${threadRef.threadId}`;
  const stored = useSyncExternalStore(subscribeDrafts, () =>
    thread === null ? EMPTY : draftsOf(thread),
  );
  const storedSent = useSyncExternalStore(subscribeDrafts, () =>
    thread === null ? NOTHING_SENT : sentOf(thread),
  );
  const folded = useSyncExternalStore(subscribeDrafts, () =>
    thread === null ? NOTHING_FOLDED : foldedOf(thread),
  );
  // What went for exactly this content is settled; the rest is open and answered below.
  const split = form === null ? null : settledItems(form, storedSent);
  const open = split?.open ?? null;
  // An answer whose item changed or went is forgotten for good, also across reloads, so it cannot
  // settle the item again if its old content comes back.
  const pruned =
    split !== null && Object.keys(split.sent).length !== Object.keys(storedSent).length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the pruned answers in the browser's storage, outside React
  useEffect(() => {
    if (thread !== null && split !== null && pruned) setSent(thread, split.sent);
  }, [thread, split, pruned]);
  // Only answers to exactly the content shown now count; the rest is dropped on the next change.
  const drafts = open === null ? EMPTY : draftsFor(open, stored);
  // The exact message "Co se odešle" showed; "Potvrdit" sends only that one.
  const [reviewed, setReviewed] = useState<Outgoing | null>(null);
  const [status, setStatus] = useState<"idle" | "sent" | "failed" | "changed">("idle");
  // One send per thread, also across a form mounted again while it runs.
  const sending = useSyncExternalStore(subscribeSending, () =>
    thread === null ? false : isSending(thread),
  );
  // The form's clock: it moves on at the next moment the form looks different by the clock alone
  // ("Vrátit" running out, an item becoming due today or overdue), and with every new revision.
  const [ticked, setNow] = useState(() => Date.now());
  const [currentPressing, setCurrentPressing] = useState<string | null>(null);
  // A revision that arrived later is judged by when it arrived, not by when the form mounted.
  const now = Math.max(ticked, snapshot?.receivedAt ?? 0);
  const expiry = form === null ? null : nextBoundary(form, now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer to the next moment the clock changes the form
  useEffect(() => {
    if (expiry === null || expiry <= now) return;
    // Measured from the real clock: `now` may be from long before (a revision with a new deadline
    // arriving later). Each step moves `now`, which schedules the next step until the deadline.
    const timer = setTimeout(() => setNow(Date.now()), expiryTimerDelay(expiry, Date.now()));
    return () => clearTimeout(timer);
  }, [expiry, now]);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });

  const review = useStableCallback(() => {
    if (snapshot === null || open === null) return;
    const at = Date.now();
    setNow(at);
    const message = outgoingMessage(open, snapshot.revision, drafts, czech, at);
    // Nothing left to send (a "Vrátit" ran out at this moment): the form says so at the item.
    setStatus(message === null ? "changed" : "idle");
    setReviewed(message);
  });

  const send = useStableCallback(async () => {
    if (threadRef === null || thread === null || snapshot === null || open === null) return;
    if (reviewed === null || isSending(thread)) return;
    // Checked again at the click: if the answers give another message now (a reversible item
    // expired, a new revision arrived), the person reviews the new one before anything is sent.
    const current = outgoingMessage(open, snapshot.revision, drafts, czech, Date.now());
    if (!confirmable(reviewed, current)) {
      setReviewed(current);
      setStatus("changed");
      return;
    }
    const outgoing = reviewed;
    if (!beginSend(thread)) return;
    const result = await startTurn({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        message: { messageId: newMessageId(), role: "user", text: outgoing.text, attachments: [] },
        titleSeed: deriveThreadTitleSeed({ text: outgoing.text, attachments: [] }),
        runtimeMode: "full-access",
        interactionMode: "default",
        // Behind what Buddy is doing now, never into it.
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      },
    }).finally(() => endSend(thread));
    if (result._tag === "Failure") {
      setStatus("failed");
      return;
    }
    setSent(thread, sentAfter(sentOf(thread), outgoing, new Date().toISOString()));
    setDrafts(thread, draftsAfterSend(draftsOf(thread), outgoing));
    setReviewed(null);
    setStatus("sent");
  });

  if (threadRef === null || thread === null || snapshot === null || split === null || open === null)
    return <p className="p-4 text-muted-foreground text-sm">{words.loading}</p>;

  const outgoing = outgoingMessage(open, snapshot.revision, drafts, czech, now);
  // Open items due today or overdue; the bar steps through them in order.
  const pressing = pressingItems(open, now);
  const nextPressing = () => {
    // The pressing item after the last one the bar went to, whatever the scroll allows.
    const id = nextPressingId(pressing, currentPressing);
    if (id === null) return;
    setCurrentPressing(id);
    // A folded section opens first, so the item it holds can be scrolled to.
    const unfolded = unfoldedFor(folded, open, id);
    if (unfolded !== folded) flushSync(() => setFolded(thread, unfolded));
    const element = document.querySelector<HTMLElement>(
      `[data-lazurio-control-plane-form] [data-lazurio-control-plane-item="${CSS.escape(id)}"]`,
    );
    element?.scrollIntoView({ block: "start" });
    element?.focus({ preventScroll: true });
  };
  const answerAgain = (id: string) => {
    if (sending) return;
    const next = reopened(sentOf(thread), draftsOf(thread), id);
    // Its section opens too, also one that left the form when its last item settled.
    if (form !== null) setFolded(thread, unfoldedFor(folded, form, id));
    setStatus("idle");
    setDrafts(thread, next.drafts);
    setSent(thread, next.sent);
  };
  const setDraft = (item: FormItem, change: DraftChange) => {
    if (sending) return;
    const next = withChange(drafts, item, change);
    setStatus("idle");
    setDrafts(thread, next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-lazurio-control-plane-form>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {reviewed !== null ? (
          <section aria-label={words.review} className="flex flex-col gap-3 p-4">
            <h2 className="font-semibold text-base">{words.review}</h2>
            <pre className="whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 font-sans text-sm wrap-anywhere">
              {reviewed.text}
            </pre>
            {reviewed.step ? (
              <section
                aria-label={`${reviewed.step.approved ? words.stepToApprove : words.stepToReject}: ${reviewed.step.title}`}
                className="flex flex-col gap-1 rounded-md border border-destructive/48 border-l-4 border-l-destructive p-3"
              >
                <h3 className="font-medium text-sm">
                  {reviewed.step.approved ? words.stepToApprove : words.stepToReject}:{" "}
                  {reviewed.step.title}
                </h3>
                <IrreversibleStep step={reviewed.step} now={now} words={words} />
              </section>
            ) : null}
            {reviewed.held > 0 ? (
              <p className="text-muted-foreground text-sm">{words.held(reviewed.held)}</p>
            ) : null}
            {/* Every wording this send approves, whole: what is approved is what is seen. */}
            {reviewed.wordings.map((wording) => (
              <section
                aria-label={`${wording.edited ? words.editedWording : words.wordingToApprove}: ${wording.title}`}
                className="flex flex-col gap-1 rounded-md border p-3"
                key={wording.id}
              >
                <h3 className="font-medium text-sm">
                  {wording.edited ? words.editedWording : words.wordingToApprove}: {wording.title}
                </h3>
                <MessageHeader message={wording} words={words} />
                <p className="whitespace-pre-wrap text-sm wrap-anywhere">{wording.text}</p>
              </section>
            ))}
          </section>
        ) : (
          <>
            <FormBody
              current={currentPressing}
              drafts={drafts}
              folded={folded}
              form={open}
              now={now}
              setDraft={setDraft}
              setFold={(sectionId, fold) => setFolded(thread, withFolded(folded, sectionId, fold))}
              words={words}
            />
            <SettledSection
              answerAgain={answerAgain}
              now={now}
              settled={split.settled}
              words={words}
            />
          </>
        )}
      </div>
      <div
        className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-background px-4 pt-3"
        data-lazurio-control-plane-bar
      >
        {/* Its own row above the bar, so a phone keeps the status and the button on one line. */}
        {reviewed === null && pressing.length > 0 ? (
          <Button
            className="basis-full justify-start"
            onClick={nextPressing}
            size="sm"
            variant="ghost"
          >
            {words.pressing(pressing.length)} · {words.nextPressing}
          </Button>
        ) : null}
        <span className="min-w-0 flex-1 text-muted-foreground text-sm" role="status">
          {sending
            ? words.sending
            : status === "sent"
              ? // From the answers valid now: a later revision may close what the step left behind.
                outgoing === null
                ? words.sent
                : `${words.sent} ${words.ready(outgoing.ids.length, outgoing.held)}`
              : status === "failed"
                ? words.failed
                : status === "changed"
                  ? words.changed
                  : words.ready(
                      (reviewed ?? outgoing)?.ids.length ?? 0,
                      (reviewed ?? outgoing)?.held ?? 0,
                    )}
        </span>
        {reviewed !== null ? (
          <>
            <Button
              disabled={sending}
              onClick={() => {
                setReviewed(null);
                setStatus("idle");
              }}
              variant="outline"
            >
              {words.back}
            </Button>
            <Button disabled={sending} onClick={() => void send()}>
              {words.confirm}
            </Button>
          </>
        ) : (
          <Button disabled={outgoing === null || sending} onClick={review}>
            {words.review}
          </Button>
        )}
      </div>
    </div>
  );
}

function FormBody(props: {
  readonly form: ControlPlaneFormView;
  readonly drafts: Drafts;
  readonly words: Words;
  readonly now: number;
  readonly current: string | null;
  readonly setDraft: (item: FormItem, change: DraftChange) => void;
  /** The open sections the person folded, by section id. */
  readonly folded: ReadonlyArray<string>;
  readonly setFold: (sectionId: string, fold: boolean) => void;
}) {
  const { form, words } = props;
  const items = form.sections.reduce((sum, section) => sum + section.items.length, 0);
  return (
    <div className="flex flex-col gap-5 p-4">
      <h1 className="text-balance font-semibold text-lg">{form.title}</h1>
      {items === 0 ? <p className="text-muted-foreground text-sm">{words.empty}</p> : null}
      {form.sections.map((section) => {
        const isFolded = props.folded.includes(section.id);
        return (
          <section aria-label={section.title} key={section.id}>
            <details
              data-lazurio-control-plane-section={section.id}
              onToggle={(event) => {
                const fold = !event.currentTarget.open;
                if (fold !== isFolded) props.setFold(section.id, fold);
              }}
              open={!isFolded}
            >
              <summary className="cursor-pointer touch-manipulation py-1 font-medium text-muted-foreground text-sm">
                <h2 className="inline">
                  {section.title}
                  {isFolded ? ` (${section.items.length})` : null}
                </h2>
              </summary>
              <div className="mt-2 flex flex-col gap-3">
                {groupedItems(section).map(({ item, grouped }) => (
                  <FormItemCard
                    draft={props.drafts[item.id]?.value}
                    own={props.drafts[item.id]?.own ?? ""}
                    other={props.drafts[item.id]?.other === true}
                    current={props.current === item.id}
                    grouped={grouped}
                    item={item}
                    key={item.id}
                    now={props.now}
                    setDraft={(value) => props.setDraft(item, { value })}
                    setOwn={(own) => props.setDraft(item, { own })}
                    setOther={(other) => props.setDraft(item, { other })}
                    words={words}
                  />
                ))}
              </div>
            </details>
          </section>
        );
      })}
    </div>
  );
}

const TONE = {
  ok: "border-l-success",
  warn: "border-l-warning",
  bad: "border-l-destructive",
} as const;

function FormItemCard(props: {
  readonly item: FormItem;
  readonly draft: DraftValue | undefined;
  readonly own: string;
  readonly other: boolean;
  readonly grouped: boolean;
  /** The item "Další spěchající" went to last. */
  readonly current: boolean;
  readonly words: Words;
  readonly now: number;
  readonly setDraft: (value: DraftValue | null) => void;
  readonly setOwn: (own: string) => void;
  readonly setOther: (other: boolean) => void;
}) {
  const { item, words } = props;
  const tone =
    item.kind === "irreversible"
      ? TONE.bad
      : item.kind === "info" && item.tone
        ? TONE[item.tone]
        : "";
  return (
    <article
      aria-label={item.title}
      aria-current={props.current ? "true" : undefined}
      data-lazurio-control-plane-item={item.id}
      tabIndex={-1}
      className={`flex min-w-0 flex-col gap-2 rounded-lg border p-3 outline-none ${props.current ? "ring-2 ring-ring" : ""} ${props.grouped ? "ml-3" : ""} ${tone ? `border-l-4 ${tone}` : ""} ${item.done ? "opacity-64" : ""}`}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="min-w-0 text-balance font-medium text-base wrap-anywhere">{item.title}</h3>
        {item.deadline ? (
          <span className="text-muted-foreground text-xs">{item.deadline}</span>
        ) : null}
        {item.deadlineAt ? (
          <DueMark at={item.deadlineAt} item={item} now={props.now} words={words} />
        ) : null}
        {item.done ? <span className="text-muted-foreground text-xs">{words.done}</span> : null}
        {item.kind === "irreversible" ? (
          <span className="rounded-sm bg-destructive/12 px-1.5 py-0.5 font-medium text-destructive text-xs">
            {words.irreversible}
          </span>
        ) : null}
      </div>
      {item.tags.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {item.tags.map((tag) => (
            <span
              className="rounded-sm bg-muted px-1.5 py-0.5 text-muted-foreground text-xs"
              key={tag}
            >
              {tag}
            </span>
          ))}
        </div>
      ) : null}
      {item.detail ? <ItemDetail detail={item.detail} words={words} /> : null}
      {item.kind === "decision" && item.steps.length > 0 ? (
        <ol className="list-decimal pl-5 text-sm">
          {item.steps.map((step, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- the steps are a fixed list in their order
            <li className="wrap-anywhere" key={index}>
              <LinkedText text={step} />
            </li>
          ))}
        </ol>
      ) : null}
      {/* Where a step says what to do, the place to do it is right under the steps. */}
      {item.kind === "decision" && item.steps.length > 0 && item.links.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {item.links.map((link) => (
            <Button
              className="max-w-full"
              key={link.url}
              render={<a href={link.url} rel="noopener noreferrer" target="_blank" />}
              size="sm-multiline"
              variant="secondary"
            >
              <span className="min-w-0 text-left wrap-anywhere">{link.label}</span>
              <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0" />
            </Button>
          ))}
        </div>
      ) : null}
      {item.kind === "message" ? <MessageWording item={item} words={words} /> : null}
      {item.kind === "irreversible" ? (
        <IrreversibleStep step={item} now={props.now} words={words} />
      ) : null}
      {item.kind === "reversible" ? (
        <div className="flex flex-col gap-1 text-sm">
          <p className="whitespace-pre-wrap wrap-anywhere">{item.what}</p>
          {item.revertCost ? (
            <p className="text-muted-foreground">
              {words.revertCost}: {item.revertCost}
            </p>
          ) : null}
          {item.revertibleUntil ? (
            <p className="text-muted-foreground">
              {words.until}:{" "}
              <time dateTime={item.revertibleUntil}>
                {formTime(item.revertibleUntil, words.locale, props.now)}
              </time>
            </p>
          ) : null}
        </div>
      ) : null}
      {item.links.length > 0 && !(item.kind === "decision" && item.steps.length > 0) ? (
        <ul className="flex flex-col gap-1 text-sm">
          {item.links.map((link) => (
            <li className="min-w-0" key={link.url}>
              <a
                className="text-primary underline underline-offset-4 wrap-anywhere"
                href={link.url}
                rel="noopener noreferrer"
                target="_blank"
              >
                {link.label}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {item.copy.map((copy) => (
        <CopyRow copy={copy} key={copy.label} words={words} />
      ))}
      {item.done ? null : (
        <ItemAnswer
          draft={props.draft}
          item={item}
          now={props.now}
          other={props.other}
          setDraft={props.setDraft}
          setOther={props.setOther}
          words={words}
        />
      )}
      {/* A text item's answer is already the person's own words. */}
      {item.done || item.kind === "text" ? null : item.kind === "info" ? (
        <OwnAnswer
          folded={props.words.writeOwn}
          label={words.own}
          own={props.own}
          setOwn={props.setOwn}
          title={item.title}
        />
      ) : props.other ? (
        <OwnText
          autoFocus
          label={words.otherAnswer}
          own={props.own}
          setOwn={props.setOwn}
          title={item.title}
        />
      ) : props.draft !== undefined || props.own !== "" ? (
        <OwnAnswer
          folded={words.addNote}
          label={words.own}
          own={props.own}
          setOwn={props.setOwn}
          title={item.title}
        />
      ) : null}
    </article>
  );
}

/** Text with its https addresses as links that open in a new tab; nothing else of it is markup. */
/** Beyond this a detail starts folded, so a long one does not push the options off the screen. */
const FOLDED_DETAIL_CHARS = 480;
const FOLDED_DETAIL_LINES = 6;

function ItemDetail(props: { readonly detail: string; readonly words: Words }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const folds =
    props.detail.length > FOLDED_DETAIL_CHARS ||
    props.detail.split("\n").length > FOLDED_DETAIL_LINES;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <p
        className={`whitespace-pre-wrap text-pretty text-sm wrap-anywhere ${folds && !open ? "line-clamp-6" : ""}`}
        id={id}
      >
        <LinkedText text={props.detail} />
      </p>
      {folds ? (
        <Button
          aria-controls={id}
          aria-expanded={open}
          className="touch-manipulation"
          onClick={() => setOpen((value) => !value)}
          size="sm"
          variant="link"
        >
          {open ? props.words.showLess : props.words.showMore}
        </Button>
      ) : null}
    </div>
  );
}

function LinkedText({ text }: { readonly text: string }) {
  return textParts(text).map((part, index) =>
    "url" in part ? (
      <a
        className="text-primary underline underline-offset-4 wrap-anywhere"
        href={part.url}
        // oxlint-disable-next-line react/no-array-index-key -- the parts are a fixed split of one text
        key={index}
        rel="noopener noreferrer"
        target="_blank"
      >
        {part.url}
      </a>
    ) : (
      part.text
    ),
  );
}

/** Who a message goes to, how and when, as the person checks it before approving. */
function MessageHeader(props: {
  readonly message: {
    readonly to: string;
    readonly toKind: "direct" | "group";
    readonly channel: MessageChannel;
    readonly subject?: string;
    readonly attachments: ReadonlyArray<string>;
    readonly sendWhen?: string;
  };
  readonly words: Words;
}) {
  const { message, words } = props;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-sm">
      <dt className="text-muted-foreground">{words.messageTo}</dt>
      <dd className="wrap-anywhere">
        {message.to} · {words.toKind[message.toKind]} · {words.channels[message.channel]}
      </dd>
      {message.subject ? (
        <>
          <dt className="text-muted-foreground">{words.subject}</dt>
          <dd className="wrap-anywhere">{message.subject}</dd>
        </>
      ) : null}
      {message.attachments.length > 0 ? (
        <>
          <dt className="text-muted-foreground">{words.attachments}</dt>
          <dd className="wrap-anywhere">{message.attachments.join(", ")}</dd>
        </>
      ) : null}
      {message.sendWhen ? (
        <>
          <dt className="text-muted-foreground">{words.sendWhen}</dt>
          <dd className="wrap-anywhere">{message.sendWhen}</dd>
        </>
      ) : null}
    </dl>
  );
}

/** An irreversible step as it would be done: its kind, its exact sentence whole, and how long an
 * exception or an access lasts. */
function IrreversibleStep(props: {
  readonly step: {
    readonly action: string;
    readonly category: IrreversibleCategory;
    readonly expiresAt?: string;
  };
  readonly now: number;
  readonly words: Words;
}) {
  const { step, words } = props;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="text-muted-foreground">{words.categories[step.category]}</p>
      <p className="whitespace-pre-wrap font-medium wrap-anywhere">{step.action}</p>
      {step.expiresAt ? (
        <p className="text-muted-foreground">
          {words.lastsUntil}:{" "}
          <time dateTime={step.expiresAt}>{formTime(step.expiresAt, words.locale, props.now)}</time>
        </p>
      ) : null}
    </div>
  );
}

/** A message to people as it would go: its header and its whole wording, never folded, since the
 * person approves what they read. */
function MessageWording(props: {
  readonly item: Extract<FormItem, { kind: "message" }>;
  readonly words: Words;
}) {
  const { item, words } = props;
  return (
    <div className="flex flex-col gap-2">
      <MessageHeader message={item} words={words} />
      <blockquote className="rounded-md border-l-4 bg-muted/40 px-3 py-2 text-sm">
        <p className="whitespace-pre-wrap wrap-anywhere">{item.text}</p>
      </blockquote>
    </div>
  );
}

/** When the item is due, marked when it is today or already past. */
function DueMark(props: {
  readonly item: FormItem;
  readonly at: string;
  readonly now: number;
  readonly words: Words;
}) {
  const urgency = urgencyOf(props.item, props.now);
  const time =
    urgency === "today"
      ? `${props.words.today} ${new Intl.DateTimeFormat(props.words.locale, {
          hour: "numeric",
          minute: "2-digit",
        }).format(Date.parse(props.at))}`
      : formTime(props.at, props.words.locale, props.now);
  const label = urgency === "overdue" ? `${props.words.overdue} · ${time}` : time;
  if (urgency === null)
    return (
      <time className="text-muted-foreground text-xs" dateTime={props.at}>
        {label}
      </time>
    );
  return (
    <Badge
      render={<time dateTime={props.at} />}
      size="sm"
      variant={urgency === "overdue" ? "error" : "warning"}
    >
      {label}
    </Badge>
  );
}

/** Answered and closed items, folded at the form's end: what went and when, and a way back. */
function SettledSection(props: {
  readonly settled: ReadonlyArray<SettledItem>;
  readonly words: Words;
  readonly now: number;
  readonly answerAgain: (id: string) => void;
}) {
  const { settled, words } = props;
  if (settled.length === 0) return null;
  return (
    <details className="mx-4 mb-4 rounded-lg border" data-lazurio-control-plane-settled>
      <summary className="cursor-pointer px-3 py-2 font-medium text-muted-foreground text-sm">
        {words.settled(settled.length)}
      </summary>
      <ul className="flex flex-col gap-3 border-t p-3">
        {settled.map(({ item, sent, reopenable, waiting }) => (
          <li className="flex min-w-0 flex-col gap-1" key={item.id}>
            <span className="text-balance font-medium text-sm wrap-anywhere">{item.title}</span>
            <span className="text-muted-foreground text-xs">
              {sent === null ? null : (
                <>
                  {words.sentAt}{" "}
                  <time dateTime={sent.at}>{formTime(sent.at, words.locale, props.now)}</time>
                </>
              )}
              {sent !== null && (item.done || waiting) ? " · " : null}
              {item.done ? words.closedByBuddy : waiting ? words.waiting : null}
            </span>
            {sent === null ? null : (
              <p className="whitespace-pre-wrap text-sm wrap-anywhere">{sent.said}</p>
            )}
            {reopenable ? (
              <Button
                className="self-start"
                onClick={() => props.answerAgain(item.id)}
                size="sm"
                variant="outline"
              >
                {words.answerAgain}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

function CopyRow(props: {
  readonly copy: { label: string; value: string };
  readonly words: Words;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-start gap-2">
      <div className="min-w-0 flex-1">
        <div className="text-muted-foreground text-xs">{props.copy.label}</div>
        <code className="block whitespace-pre-wrap font-mono text-xs wrap-anywhere">
          {props.copy.value}
        </code>
      </div>
      <Button
        onClick={() =>
          void navigator.clipboard?.writeText(props.copy.value).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
        size="xs"
        variant="outline"
      >
        {copied ? props.words.copied : props.words.copy}
      </Button>
    </div>
  );
}

/** The person's own words: an info item's answer, or a note to a chosen option; folded to one line
 * until opened, so a long form stays short. */
function OwnAnswer(props: {
  readonly folded: string;
  readonly label: string;
  readonly own: string;
  readonly title: string;
  readonly setOwn: (own: string) => void;
}) {
  const [opened, setOpened] = useState(false);
  if (!opened && props.own === "")
    return (
      <Button
        aria-expanded={false}
        className="self-start"
        onClick={() => setOpened(true)}
        size="sm"
        variant="ghost"
      >
        {props.folded}
      </Button>
    );
  return <OwnText autoFocus={opened} {...props} />;
}

function OwnText(props: {
  readonly autoFocus: boolean;
  readonly label: string;
  readonly own: string;
  readonly title: string;
  readonly setOwn: (own: string) => void;
}) {
  return (
    <Textarea
      aria-label={`${props.label}: ${props.title}`}
      autoFocus={props.autoFocus && props.own === ""}
      maxLength={2000}
      onChange={(event) => props.setOwn(event.target.value)}
      placeholder={props.label}
      value={props.own}
    />
  );
}

function ItemAnswer(props: {
  readonly item: FormItem;
  readonly draft: DraftValue | undefined;
  readonly words: Words;
  readonly now: number;
  readonly other: boolean;
  readonly setDraft: (value: DraftValue | null) => void;
  readonly setOther: (other: boolean) => void;
}) {
  const { item, draft, words, setDraft } = props;
  // "Jiná odpověď": the last option of every item with options, shaped like the others.
  const otherOption = (role: "radio" | "pressed", size: "sm-multiline" | "default") => (
    <Button
      {...(role === "pressed"
        ? { "aria-pressed": props.other }
        : { "aria-checked": props.other, role: "radio" })}
      className={size === "sm-multiline" ? "w-full justify-start" : undefined}
      onClick={() => props.setOther(!props.other)}
      size={size}
      variant={props.other ? "default" : "outline"}
    >
      {words.other}
    </Button>
  );
  switch (item.kind) {
    case "decision": {
      const value =
        draft?.kind === "decision" ? draft : { kind: "decision" as const, option: null };
      // One option is a switch: on, it is sent; off, the item is not answered.
      const single = item.options.length === 1;
      return (
        <div className="flex flex-col gap-2">
          <div
            aria-label={item.title}
            className="flex flex-col gap-2"
            role={single ? "group" : "radiogroup"}
          >
            {item.options.map((option) => {
              const chosen = value.option === option.id;
              return (
                <Button
                  {...(single
                    ? { "aria-pressed": chosen }
                    : { "aria-checked": chosen, role: "radio" })}
                  className="w-full justify-start"
                  key={option.id}
                  onClick={() => setDraft({ ...value, option: chosen ? null : option.id })}
                  size="sm-multiline"
                  variant={chosen ? "default" : "outline"}
                >
                  <span className="min-w-0 text-left wrap-anywhere">
                    {option.label}
                    {item.recommended === option.id ? ` · ${words.recommended}` : ""}
                    {option.sentence ? (
                      <span className="line-clamp-3 font-normal text-xs opacity-80">
                        {option.sentence}
                      </span>
                    ) : null}
                  </span>
                </Button>
              );
            })}
            {otherOption(single ? "pressed" : "radio", "sm-multiline")}
          </div>
        </div>
      );
    }
    case "choice": {
      const chosen = draft?.kind === "choice" ? draft.options : [];
      return (
        <div aria-label={item.title} className="flex flex-col gap-2" role="group">
          <span className="text-muted-foreground text-xs">
            {words.pick(item.min || 1, item.max)}
          </span>
          {item.options.map((option) => {
            const on = chosen.includes(option.id);
            return (
              <Button
                aria-pressed={on}
                className="w-full justify-start"
                disabled={!on && chosen.length >= item.max}
                key={option.id}
                onClick={() => {
                  const next = on
                    ? chosen.filter((id) => id !== option.id)
                    : [...chosen, option.id];
                  setDraft(next.length === 0 ? null : { kind: "choice", options: next });
                }}
                size="sm-multiline"
                variant={on ? "default" : "outline"}
              >
                <span className="min-w-0 text-left wrap-anywhere">
                  {option.label}
                  {option.sentence ? (
                    <span className="line-clamp-3 font-normal text-xs opacity-80">
                      {option.sentence}
                    </span>
                  ) : null}
                </span>
              </Button>
            );
          })}
          {otherOption("pressed", "sm-multiline")}
        </div>
      );
    }
    case "text": {
      const text = draft?.kind === "text" ? draft.text : "";
      return (
        <Textarea
          aria-label={item.title}
          maxLength={item.maxLength}
          onChange={(event) =>
            setDraft(
              event.target.value.length === 0 ? null : { kind: "text", text: event.target.value },
            )
          }
          placeholder={item.placeholder ?? words.answer}
          value={text}
        />
      );
    }
    case "reversible": {
      const keep = draft?.kind === "reversible" ? draft.keep : null;
      const choose = (next: boolean) =>
        setDraft(keep === next ? null : { kind: "reversible", keep: next });
      return (
        <div aria-label={item.title} className="flex flex-wrap gap-2" role="radiogroup">
          <Button
            aria-checked={keep === true}
            onClick={() => choose(true)}
            role="radio"
            variant={keep === true ? "default" : "outline"}
          >
            {words.keep}
          </Button>
          {revertible(item, props.now) || keep === false ? (
            <Button
              aria-checked={keep === false}
              onClick={() => choose(false)}
              role="radio"
              variant={keep === false ? "destructive" : "outline"}
            >
              {words.revert}
            </Button>
          ) : null}
          {otherOption("radio", "default")}
          {expiredRevert(item, draft, props.now) ? (
            <p className="w-full text-destructive text-sm" role="alert">
              {words.expired}
            </p>
          ) : null}
        </div>
      );
    }
    case "message": {
      const value =
        draft?.kind === "message"
          ? draft
          : {
              kind: "message" as const,
              choice: null as "approve" | "edit" | "reject" | null,
              text: "",
            };
      const choose = (choice: "approve" | "edit" | "reject") =>
        setDraft(
          value.choice === choice
            ? null
            : {
                kind: "message",
                choice,
                text: choice === "edit" && value.text === "" ? item.text : value.text,
              },
        );
      const option = (choice: "approve" | "edit" | "reject", label: string) => (
        <Button
          aria-checked={value.choice === choice}
          className="w-full justify-start"
          onClick={() => choose(choice)}
          role="radio"
          size="sm-multiline"
          variant={
            value.choice === choice ? (choice === "reject" ? "destructive" : "default") : "outline"
          }
        >
          {label}
        </Button>
      );
      return (
        <div className="flex flex-col gap-2">
          <div aria-label={item.title} className="flex flex-col gap-2" role="radiogroup">
            {option("approve", words.approve)}
            {option("edit", words.edit)}
            {option("reject", words.reject)}
            {otherOption("radio", "sm-multiline")}
          </div>
          {value.choice === "edit" ? (
            <Textarea
              aria-label={`${words.edited}: ${item.title}`}
              maxLength={8192}
              onChange={(event) =>
                setDraft({ kind: "message", choice: "edit", text: event.target.value })
              }
              value={value.text}
            />
          ) : null}
        </div>
      );
    }
    case "irreversible": {
      const choice = draft?.kind === "irreversible" ? draft.choice : null;
      const option = (next: "approve" | "reject", label: string) => (
        <Button
          aria-checked={choice === next}
          className="w-full justify-start"
          onClick={() => setDraft(choice === next ? null : { kind: "irreversible", choice: next })}
          role="radio"
          size="sm-multiline"
          variant={choice === next ? (next === "approve" ? "destructive" : "default") : "outline"}
        >
          {label}
        </Button>
      );
      return (
        <div aria-label={item.title} className="flex flex-col gap-2" role="radiogroup">
          {option("approve", words.approveStep)}
          {option("reject", words.reject)}
          {otherOption("radio", "sm-multiline")}
        </div>
      );
    }
    case "info":
      return null;
  }
}
