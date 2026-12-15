/**
 * Lazurio overlay (plan LZD-0051, C7): the Control Plane form as the app reads it. The server checked
 * the description (apps/server/src/lazurio/controlPlaneForm.ts); this side still trusts nothing it
 * draws, keeps answers in progress by item id and content digest, and builds the exact messages
 * "Potvrdit" queues in order.
 */

export interface FormLink {
  readonly label: string;
  readonly url: string;
}
export interface FormCopy {
  readonly label: string;
  readonly value: string;
}
export interface FormOption {
  readonly id: string;
  readonly label: string;
  readonly sentence?: string;
}

interface FormItemBase {
  readonly id: string;
  readonly title: string;
  readonly contentDigest: string;
  readonly detail?: string;
  readonly deadline?: string;
  /** When the item is due, as a time; the form marks it today or overdue. */
  readonly deadlineAt?: string;
  readonly links: ReadonlyArray<FormLink>;
  readonly copy: ReadonlyArray<FormCopy>;
  readonly tags: ReadonlyArray<string>;
  readonly about?: string;
  readonly done: boolean;
}

export type FormItem =
  | (FormItemBase & {
      readonly kind: "decision";
      readonly options: ReadonlyArray<FormOption>;
      readonly recommended?: string;
      readonly note: boolean;
      readonly steps: ReadonlyArray<string>;
    })
  | (FormItemBase & {
      readonly kind: "choice";
      readonly options: ReadonlyArray<FormOption>;
      readonly min: number;
      readonly max: number;
    })
  | (FormItemBase & {
      readonly kind: "text";
      readonly placeholder?: string;
      readonly maxLength: number;
    })
  | (FormItemBase & {
      readonly kind: "reversible";
      readonly what: string;
      readonly revertCost?: string;
      readonly revertibleUntil?: string;
    })
  | (FormItemBase & { readonly kind: "info"; readonly tone?: "ok" | "warn" | "bad" })
  | (FormItemBase & {
      readonly kind: "message";
      readonly to: string;
      readonly toKind: "direct" | "group";
      readonly channel: MessageChannel;
      readonly subject?: string;
      readonly attachments: ReadonlyArray<string>;
      readonly text: string;
      readonly sendWhen?: string;
      /** The server's digest of recipient, channel, subject, attachments and text: what an
       * approval binds to. */
      readonly messageDigest: string;
    })
  | (FormItemBase & {
      readonly kind: "irreversible";
      /** The exact sentence of the step, the one an approval names. */
      readonly action: string;
      readonly category: IrreversibleCategory;
      /** How long an exception or an access lasts. */
      readonly expiresAt?: string;
    });

export type MessageChannel = "whatsapp" | "email" | "teams" | "github" | "other";
export type IrreversibleCategory =
  | "delete"
  | "payment"
  | "publish"
  | "server"
  | "exception"
  | "access";
const CATEGORIES: ReadonlySet<unknown> = new Set([
  "delete",
  "payment",
  "publish",
  "server",
  "exception",
  "access",
]);
const CHANNELS: ReadonlySet<unknown> = new Set(["whatsapp", "email", "teams", "github", "other"]);

export interface FormSection {
  readonly id: string;
  readonly title: string;
  readonly items: ReadonlyArray<FormItem>;
}

export interface ControlPlaneFormView {
  readonly title: string;
  readonly revision: string;
  readonly sections: ReadonlyArray<FormSection>;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const optionalText = (value: unknown): string | undefined => (isText(value) ? value : undefined);
const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

const linksOf = (value: unknown): ReadonlyArray<FormLink> =>
  list(value).flatMap((entry) => {
    const link = record(entry);
    return link && isText(link.label) && isText(link.url) && isHttps(link.url)
      ? [{ label: link.label, url: link.url }]
      : [];
  });
const copyOf = (value: unknown): ReadonlyArray<FormCopy> =>
  list(value).flatMap((entry) => {
    const copy = record(entry);
    return copy && isText(copy.label) && isText(copy.value)
      ? [{ label: copy.label, value: copy.value }]
      : [];
  });
const optionsOf = (value: unknown): ReadonlyArray<FormOption> =>
  list(value).flatMap((entry) => {
    const option = record(entry);
    if (!option || !isText(option.id) || !isText(option.label)) return [];
    const sentence = optionalText(option.sentence);
    return [{ id: option.id, label: option.label, ...(sentence ? { sentence } : {}) }];
  });
const count = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;

const ANSWERED: ReadonlySet<unknown> = new Set([
  "decision",
  "choice",
  "text",
  "reversible",
  "info",
]);
const DRAWN_AS_INFO: ReadonlySet<unknown> = new Set(["irreversible", "message", "metric"]);

/** One item; a known kind this cut does not draw (metric), or one that lost what it needs, reads
 * as info. */
function itemOf(value: unknown): FormItem | null {
  const item = record(value);
  if (!item || !isText(item.id) || !isText(item.title) || !isText(item.contentDigest)) return null;
  const detail = optionalText(item.detail);
  const deadline = optionalText(item.deadline);
  const deadlineAt = optionalText(item.deadlineAt);
  const about = optionalText(item.about);
  const base: FormItemBase = {
    id: item.id,
    title: item.title,
    contentDigest: item.contentDigest,
    ...(detail ? { detail } : {}),
    ...(deadline ? { deadline } : {}),
    ...(deadlineAt && !Number.isNaN(Date.parse(deadlineAt)) ? { deadlineAt } : {}),
    links: linksOf(item.links),
    copy: copyOf(item.copy),
    tags: list(item.tags).filter(isText),
    ...(about ? { about } : {}),
    done: item.state === "done",
  };
  switch (item.kind) {
    case "decision": {
      const options = optionsOf(item.options);
      if (options.length < 1) break;
      const recommended = optionalText(item.recommended);
      return {
        ...base,
        kind: "decision",
        options,
        ...(recommended && options.some((option) => option.id === recommended)
          ? { recommended }
          : {}),
        note: item.note === true,
        steps: list(item.steps).filter(isText),
      };
    }
    case "choice": {
      const options = optionsOf(item.options);
      if (options.length < 2) break;
      const max = Math.min(count(item.max, options.length) || options.length, options.length);
      return { ...base, kind: "choice", options, min: Math.min(count(item.min, 0), max), max };
    }
    case "text": {
      const placeholder = optionalText(item.placeholder);
      return {
        ...base,
        kind: "text",
        ...(placeholder ? { placeholder } : {}),
        maxLength: Math.min(count(item.maxLength, 2000) || 2000, 2000),
      };
    }
    case "reversible": {
      if (!isText(item.what)) break;
      const revertCost = optionalText(item.revertCost);
      const revertibleUntil = optionalText(item.revertibleUntil);
      return {
        ...base,
        kind: "reversible",
        what: item.what,
        ...(revertCost ? { revertCost } : {}),
        ...(revertibleUntil ? { revertibleUntil } : {}),
      };
    }
    case "info": {
      const tone =
        item.tone === "ok" || item.tone === "warn" || item.tone === "bad" ? item.tone : undefined;
      return { ...base, kind: "info", ...(tone ? { tone } : {}) };
    }
    case "message": {
      if (
        !isText(item.to) ||
        !isText(item.text) ||
        !isText(item.messageDigest) ||
        (item.toKind !== "direct" && item.toKind !== "group") ||
        !CHANNELS.has(item.channel)
      )
        break;
      const subject = optionalText(item.subject);
      const sendWhen = optionalText(item.sendWhen);
      return {
        ...base,
        kind: "message",
        to: item.to,
        toKind: item.toKind,
        channel: item.channel as MessageChannel,
        ...(subject ? { subject } : {}),
        attachments: list(item.attachments).filter(isText),
        text: item.text,
        ...(sendWhen ? { sendWhen } : {}),
        messageDigest: item.messageDigest,
      };
    }
    case "irreversible": {
      if (!isText(item.action) || !CATEGORIES.has(item.category)) break;
      const expiresAt = optionalText(item.expiresAt);
      return {
        ...base,
        kind: "irreversible",
        action: item.action,
        category: item.category as IrreversibleCategory,
        ...(expiresAt && !Number.isNaN(Date.parse(expiresAt)) ? { expiresAt } : {}),
      };
    }
  }
  // The server refuses any other kind, so one here comes from no form it accepted.
  if (!DRAWN_AS_INFO.has(item.kind) && !ANSWERED.has(item.kind)) return null;
  // A kind this cut does not answer, or one that lost what it needs: title, detail and links.
  const text = optionalText(item.action) ?? optionalText(item.text) ?? optionalText(item.what);
  return {
    ...base,
    ...(base.detail === undefined && text ? { detail: text } : {}),
    kind: "info",
  };
}

/** The form of a snapshot, or null when it carries none the app can draw. */
export function parseControlPlaneForm(value: unknown): ControlPlaneFormView | null {
  const form = record(value);
  if (!form || form.schema !== 1 || !isText(form.title) || !isText(form.revision)) return null;
  const sections = list(form.sections).flatMap((entry) => {
    const section = record(entry);
    if (!section || !isText(section.id) || !isText(section.title)) return [];
    const items = list(section.items).flatMap((item) => {
      const parsed = itemOf(item);
      return parsed ? [parsed] : [];
    });
    return [{ id: section.id, title: section.title, items }];
  });
  return { title: form.title, revision: form.revision, sections };
}

/** Items in reading order: one that names another with `about` follows it, as its group. */
export function groupedItems(section: FormSection): ReadonlyArray<{
  readonly item: FormItem;
  readonly grouped: boolean;
}> {
  const byId = new Map(section.items.map((item) => [item.id, item]));
  // A group is one level: an item under a top item of this section. Any other `about` (missing,
  // itself, a chain or a cycle) leaves the item at the top, so every item is drawn exactly once.
  const parentOf = (item: FormItem): string | null => {
    if (item.about === undefined || item.about === item.id) return null;
    const parent = byId.get(item.about);
    return parent !== undefined && parent.about === undefined ? parent.id : null;
  };
  return section.items.flatMap((item) =>
    parentOf(item) !== null
      ? []
      : [
          { item, grouped: false },
          ...section.items
            .filter((child) => parentOf(child) === item.id)
            .map((child) => ({ item: child, grouped: true })),
        ],
  );
}

export type DraftValue =
  | { readonly kind: "decision"; readonly option: string | null }
  | { readonly kind: "choice"; readonly options: ReadonlyArray<string> }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "reversible"; readonly keep: boolean | null }
  /** A message to people: its wording approved as it is, approved as edited, or rejected. */
  | {
      readonly kind: "message";
      readonly choice: "approve" | "edit" | "reject";
      readonly text: string;
    }
  /** An irreversible step: approved on exactly its sentence, or rejected. */
  | { readonly kind: "irreversible"; readonly choice: "approve" | "reject" };

/** An answer in progress, bound to exactly the item content it answers: a choice, the person's
 * own text, or both. */
export interface Draft {
  readonly digest: string;
  readonly value?: DraftValue;
  readonly own?: string;
  /** "Jiná odpověď" is chosen: none of the options, the own text is the answer. */
  readonly other?: boolean;
}
export type Drafts = Readonly<Record<string, Draft>>;

const isAnswerable = (item: FormItem): boolean => !item.done;

// A decision's note from before every item had its own text becomes that text.
const withOwn = (draft: Draft): Draft => {
  const value = draft.value as (DraftValue & { readonly note?: unknown }) | undefined;
  if (value?.kind !== "decision" || !("note" in value)) return draft;
  const { note, ...rest } = value;
  return {
    ...draft,
    value: rest,
    ...(draft.own === undefined && typeof note === "string" && note.length > 0
      ? { own: note }
      : {}),
  };
};

/** Drafts as stored before every item had its own text, in today's shape: read once and kept. */
export function normalizeDrafts(drafts: Drafts): Drafts {
  return Object.fromEntries(Object.entries(drafts).map(([id, draft]) => [id, withOwn(draft)]));
}

export type DraftChange =
  | { readonly value: DraftValue | null }
  | { readonly own: string }
  | { readonly other: boolean };

/**
 * The drafts after one change to an item. An option and "Jiná odpověď" exclude each other; the
 * own text stays with either, as a note to the option or as the other answer. An item with none
 * of them has no draft.
 */
export function withChange(drafts: Drafts, item: FormItem, change: DraftChange): Drafts {
  const before = drafts[item.id];
  const other =
    "other" in change
      ? change.other
      : "value" in change && change.value !== null
        ? false
        : (before?.other ?? false);
  const value = "value" in change ? change.value : other ? null : (before?.value ?? null);
  const own = "own" in change ? change.own : (before?.own ?? "");
  const next: Record<string, Draft> = { ...drafts };
  if (value === null && own === "" && !other) delete next[item.id];
  else
    next[item.id] = {
      digest: item.contentDigest,
      ...(value === null ? {} : { value }),
      ...(own === "" ? {} : { own }),
      ...(other ? { other } : {}),
    };
  return next;
}

/**
 * The drafts that still apply to a form: the same item id with the same content digest. Anything
 * Buddy changed shows as a new item and its earlier answer is dropped.
 */
export function draftsFor(form: ControlPlaneFormView, drafts: Drafts): Drafts {
  const kept: Record<string, Draft> = {};
  for (const section of form.sections)
    for (const item of section.items) {
      const draft = drafts[item.id];
      if (
        draft &&
        isAnswerable(item) &&
        draft.digest === item.contentDigest &&
        (draft.value === undefined || draft.value.kind === item.kind)
      )
        kept[item.id] = withOwn(draft);
    }
  return kept;
}

/** Whether a reversible item can still be reverted at `now`. */
export const revertible = (item: Extract<FormItem, { kind: "reversible" }>, now: number): boolean =>
  item.revertibleUntil === undefined || !(Date.parse(item.revertibleUntil) <= now);

/** The item's answer as the message says it: a choice's sentence word for word, else the title
 * and the answer; null while it is not answered. */
function answerOf(
  item: FormItem,
  value: DraftValue | undefined,
  czech: boolean,
  now: number,
): string | null {
  if (value === undefined || value.kind !== item.kind) return null;
  const said = (option: FormOption) => option.sentence ?? `${item.title}: ${option.label}`;
  switch (item.kind) {
    case "decision": {
      if (value.kind !== "decision") return null;
      const option = item.options.find((candidate) => candidate.id === value.option);
      return option ? said(option) : null;
    }
    case "choice": {
      if (value.kind !== "choice") return null;
      const chosen = item.options.filter((option) => value.options.includes(option.id));
      if (chosen.length === 0 || chosen.length < item.min || chosen.length > item.max) return null;
      return `${item.title}: ${chosen.map((option) => option.sentence ?? option.label).join("; ")}`;
    }
    case "text": {
      if (value.kind !== "text") return null;
      const text = value.text.trim().slice(0, item.maxLength);
      return text.length > 0 ? `${item.title}: ${text}` : null;
    }
    case "reversible": {
      if (value.kind !== "reversible" || value.keep === null) return null;
      if (value.keep) return `${item.title}: ${czech ? "Ponechat." : "Keep it."}`;
      if (!revertible(item, now)) return null;
      return `${item.title}: ${czech ? "Vrátit" : "Revert"}: ${item.what}`;
    }
    case "message": {
      if (value.kind !== "message") return null;
      // The digest names the exact wording shown; an edit carries the person's wording instead.
      const digest = `${czech ? "otisk" : "digest"} ${item.messageDigest}`;
      if (value.choice === "approve")
        return `${item.title}: ${czech ? "Schválit znění" : "Approve the wording"} (${digest}).`;
      if (value.choice === "reject")
        return `${item.title}: ${czech ? "Zamítnout znění" : "Reject the wording"} (${digest}).`;
      if (value.text.trim() === "") return null;
      return `${item.title}: ${czech ? "Upravit znění" : "Edit the wording"} (${digest}). ${
        czech ? "Nové znění" : "New wording"
      }:\n    ${value.text.split("\n").join("\n    ")}`;
    }
    case "irreversible": {
      if (value.kind !== "irreversible") return null;
      // The item's digest names the step shown: its sentence, category and duration.
      const digest = `${czech ? "otisk" : "digest"} ${item.contentDigest}`;
      if (value.choice === "reject")
        return `${item.title}: ${czech ? "Zamítnout nevratný krok" : "Reject the irreversible step"} (${digest}).`;
      return `${item.title}: ${czech ? "Schválit nevratný krok" : "Approve the irreversible step"} (${digest}). ${
        czech ? "Krok" : "Step"
      }:\n    ${item.action.split("\n").join("\n    ")}`;
    }
  }
  return null;
}

export interface Outgoing {
  readonly text: string;
  readonly ids: ReadonlyArray<string>;
  /** Each answered item's lines of the message, as "Vyřízeno" shows what went. */
  readonly said: Readonly<Record<string, string>>;
  /** The drafts the message was written from, to keep answers the person changed after it. */
  readonly drafts: Drafts;
  /** Every message to people this send approves, with the full wording it approves, so "Co se
   * odešle" shows it whole beside the lines. */
  readonly wordings: ReadonlyArray<ApprovedWording>;
  /** The irreversible step this send answers, whole: it goes alone (`held`). */
  readonly step: AnsweredStep | null;
  /** Answers kept for the next send because an irreversible step goes alone. */
  readonly held: number;
}

export interface AnsweredStep {
  readonly id: string;
  readonly title: string;
  readonly digest: string;
  readonly action: string;
  readonly category: IrreversibleCategory;
  readonly expiresAt?: string;
  readonly approved: boolean;
  readonly own?: string;
}

/**
 * Everything "Co se odešle" shows and one "Potvrdit" queues in order: each answered irreversible
 * step as its own standalone message first, then one message for all remaining answers.
 */
export interface OutgoingBatch {
  readonly revision: string;
  readonly formRevision: string;
  readonly messages: ReadonlyArray<Outgoing>;
  readonly ids: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<AnsweredStep>;
  readonly wordings: ReadonlyArray<ApprovedWording>;
}

export interface ApprovedWording {
  readonly id: string;
  readonly title: string;
  readonly to: string;
  readonly toKind: "direct" | "group";
  readonly channel: MessageChannel;
  readonly subject?: string;
  readonly attachments: ReadonlyArray<string>;
  readonly sendWhen?: string;
  readonly text: string;
  readonly edited: boolean;
}

/**
 * What "Potvrdit" may send: the reviewed message only while the answers still give exactly that
 * message now. Anything else (a reversible item that expired, a new revision) goes back to review.
 */
export const confirmable = (reviewed: Outgoing, now: Outgoing | null): boolean =>
  now !== null && now.text === reviewed.text;

/**
 * What one "Potvrdit" may queue: the whole reviewed batch only while revision and every outgoing
 * message match verbatim now.
 */
export const confirmableBatch = (reviewed: OutgoingBatch, now: OutgoingBatch | null): boolean =>
  now !== null &&
  now.revision === reviewed.revision &&
  now.formRevision === reviewed.formRevision &&
  now.messages.length === reviewed.messages.length &&
  reviewed.messages.every((part, index) => now.messages[index]?.text === part.text);

/** The drafts after a send: a sent answer goes, one the person changed since stays. */
export function draftsAfterSend(current: Drafts, sent: Outgoing): Drafts {
  const left: Record<string, Draft> = { ...current };
  for (const id of sent.ids)
    if (JSON.stringify(current[id]) === JSON.stringify(sent.drafts[id])) delete left[id];
  return left;
}

const ownOnly = (item: FormItem, czech: boolean) =>
  czech
    ? `${item.title}: bez volby, jen vlastní text.`
    : `${item.title}: no option, own text only.`;

// The person's words go on their own line under the item, verbatim; later lines are indented so
// they stay with it and cannot be read as an option's sentence.
const ownLine = (own: string, czech: boolean) =>
  `  ${czech ? "Vlastní text" : "Own text"}: ${own.split("\n").join("\n    ")}`;

interface AnsweredEntry {
  readonly item: FormItem;
  readonly draft: Draft;
  readonly answer: string | null;
  readonly own: string | undefined;
  readonly lines: string;
}

function buildOutgoing(head: string, going: ReadonlyArray<AnsweredEntry>, held: number): Outgoing {
  const wordings: Array<ApprovedWording> = [];
  const saidOf: Record<string, string> = {};
  const used: Record<string, Draft> = {};
  for (const { item, draft, answer, lines } of going) {
    saidOf[item.id] = lines;
    used[item.id] = draft;
    if (item.kind === "message" && draft.value?.kind === "message" && answer !== null) {
      const value = draft.value;
      if (value.choice !== "reject")
        wordings.push({
          id: item.id,
          title: item.title,
          to: item.to,
          toKind: item.toKind,
          channel: item.channel,
          ...(item.subject ? { subject: item.subject } : {}),
          attachments: item.attachments,
          ...(item.sendWhen ? { sendWhen: item.sendWhen } : {}),
          text: value.choice === "edit" ? value.text : item.text,
          edited: value.choice === "edit",
        });
    }
  }
  const single = going.length === 1 ? going[0] : undefined;
  const step: AnsweredStep | null =
    single !== undefined &&
    single.item.kind === "irreversible" &&
    single.draft.value?.kind === "irreversible" &&
    single.answer !== null
      ? {
          id: single.item.id,
          title: single.item.title,
          digest: single.item.contentDigest,
          action: single.item.action,
          category: single.item.category,
          ...(single.item.expiresAt ? { expiresAt: single.item.expiresAt } : {}),
          approved: single.draft.value.choice === "approve",
          ...(single.own !== undefined ? { own: single.own } : {}),
        }
      : null;
  return {
    text: [head, ...going.map(({ lines }) => lines)].join("\n"),
    ids: going.map(({ item }) => item.id),
    said: saidOf,
    drafts: used,
    wordings,
    step,
    held,
  };
}

/**
 * All messages one "Potvrdit" queues in order: each answered irreversible step goes as its own
 * standalone message first (in reading order), followed by one message with all remaining answers.
 * Own text without an approve/reject choice on an irreversible step is not consent and stays in
 * the regular message. Null while nothing is answered.
 */
export function outgoingBatch(
  form: ControlPlaneFormView,
  revision: string,
  drafts: Drafts,
  czech: boolean,
  now: number,
): OutgoingBatch | null {
  const answered: Array<AnsweredEntry> = [];
  // In reading order, as the form draws it.
  for (const section of form.sections)
    for (const { item } of groupedItems(section)) {
      if (!isAnswerable(item)) continue;
      const draft = drafts[item.id];
      if (!draft || draft.digest !== item.contentDigest) continue;
      const answer = answerOf(item, draft.value, czech, now);
      // The person's words go as written; trimming only decides whether there are any.
      const own = draft.own ?? "";
      const said = own.trim() !== "";
      if (answer === null && !said) continue;
      const itemLines = [`- [${item.id}] ${answer ?? ownOnly(item, czech)}`];
      if (said) itemLines.push(ownLine(own, czech));
      answered.push({
        item,
        draft,
        answer,
        own: said ? own : undefined,
        lines: itemLines.join("\n"),
      });
    }
  if (answered.length === 0) return null;
  const head = czech
    ? `Odpovědi z Control Plane (${form.title}, revize ${form.revision}, ${revision}):`
    : `Answers from the Control Plane (${form.title}, revision ${form.revision}, ${revision}):`;
  const irreversibleSteps: Array<AnsweredEntry> = [];
  const regular: Array<AnsweredEntry> = [];
  for (const entry of answered) {
    if (entry.item.kind === "irreversible" && entry.answer !== null) irreversibleSteps.push(entry);
    else regular.push(entry);
  }
  const messages: Array<Outgoing> = [];
  let remaining = answered.length;
  for (const entry of irreversibleSteps) {
    remaining -= 1;
    messages.push(buildOutgoing(head, [entry], remaining));
  }
  if (regular.length > 0) messages.push(buildOutgoing(head, regular, 0));
  return {
    revision,
    formRevision: form.revision,
    messages,
    ids: messages.flatMap((part) => part.ids),
    steps: messages.flatMap((part) => (part.step === null ? [] : [part.step])),
    wordings: messages.flatMap((part) => part.wordings),
  };
}

/**
 * Before dispatching one message of a reviewed batch, verify against live state that the revision
 * did not change, none of its items were already sent, the drafts still match verbatim, and
 * rebuilding only its items at `now` yields the exact reviewed text (catching expired reverts or
 * changed item content mid-send).
 */
export function canDispatchBatchPart(
  part: Outgoing,
  expectedRevision: string,
  expectedFormRevision: string,
  liveSnapshot: { readonly revision: string; readonly form?: unknown } | null,
  currentDrafts: Drafts,
  currentSent: SentAnswers,
  czech: boolean,
  now: number,
): boolean {
  if (liveSnapshot === null || liveSnapshot.revision !== expectedRevision) return false;
  const liveForm = parseControlPlaneForm(liveSnapshot.form);
  if (liveForm === null || liveForm.revision !== expectedFormRevision) return false;
  const onlyPartDrafts: Record<string, Draft> = {};
  for (const id of part.ids) {
    const draft = part.drafts[id];
    if (!draft) return false;
    if (currentSent[id]?.digest === draft.digest) return false;
    if (JSON.stringify(currentDrafts[id]) !== JSON.stringify(draft)) return false;
    onlyPartDrafts[id] = draft;
  }
  const { open } = settledItems(liveForm, currentSent);
  const rebuilt = outgoingBatch(open, liveSnapshot.revision, onlyPartDrafts, czech, now);
  return (
    rebuilt !== null && rebuilt.messages.length === 1 && rebuilt.messages[0]?.text === part.text
  );
}

/**
 * The next message "Potvrdit" would send alone: kept for callers inspecting one message at a time
 * (first answered irreversible step in reading order, or all regular answers). Null while nothing
 * is answered.
 */
export function outgoingMessage(
  form: ControlPlaneFormView,
  revision: string,
  drafts: Drafts,
  czech: boolean,
  now: number,
): Outgoing | null {
  return outgoingBatch(form, revision, drafts, czech, now)?.messages[0] ?? null;
}

/** The next moment a reversible item stops offering "Vrátit", so the open form updates then. */
function nextExpiry(form: ControlPlaneFormView, now: number): number | null {
  let next: number | null = null;
  for (const section of form.sections)
    for (const item of section.items) {
      if (item.kind !== "reversible" || item.revertibleUntil === undefined) continue;
      const at = Date.parse(item.revertibleUntil);
      if (at > now && (next === null || at < next)) next = at;
    }
  return next;
}

/** A timer step: browsers fire a timeout over 2^31 - 1 ms at once, so a far deadline is reached
 * in steps of at most a day, each one scheduling the next. */
export const EXPIRY_STEP_MS = 24 * 60 * 60 * 1000;
export const expiryTimerDelay = (expiry: number, now: number): number =>
  Math.min(Math.max(0, expiry - now) + 50, EXPIRY_STEP_MS);

/** A chosen "Vrátit" whose time ran out: shown as such and never sent. */
export const expiredRevert = (
  item: FormItem,
  value: DraftValue | undefined,
  now: number,
): boolean =>
  item.kind === "reversible" &&
  value?.kind === "reversible" &&
  value.keep === false &&
  !revertible(item, now);

/**
 * A form time for a person: weekday, day, month and time in their own zone, the year only when it is not this
 * year's. Text that is not a time stays as written.
 */
export function formTime(iso: string, locale: string, now: number, timeZone?: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const zone = timeZone ? { timeZone } : {};
  const year = (t: number) =>
    new Intl.DateTimeFormat("en-US", { year: "numeric", ...zone }).format(t);
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(year(at) === year(now) ? {} : { year: "numeric" }),
    ...zone,
  }).format(at);
}

const CLOSING: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };
const occurrences = (text: string, char: string) => text.split(char).length - 1;

/** An address without the sentence's punctuation after it: a full stop, comma or the like, and a
 * closing bracket the address did not open, as in "(see https://example.com/a)". A bracket the
 * address opened is its own, as in "https://en.wikipedia.org/wiki/Function_(mathematics)". */
function withoutTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1]!;
    const opening = CLOSING[last];
    const body = url.slice(0, end);
    if (
      ".,;:!?".includes(last) ||
      (opening !== undefined && occurrences(body, last) > occurrences(body, opening))
    )
      end -= 1;
    else break;
  }
  return url.slice(0, end);
}

export type TextPart = { readonly text: string } | { readonly url: string };

const HTTPS_IN_TEXT = /https:\/\/[^\s<>"'`]+/g;

/** Text with its https addresses as links, so a step can carry the address the person needs; any
 * other text, and an address that is not https, stays text. A trailing full stop or bracket is
 * the sentence's, not the address's. */
export function textParts(text: string): ReadonlyArray<TextPart> {
  const parts: Array<TextPart> = [];
  let at = 0;
  for (const match of text.matchAll(HTTPS_IN_TEXT)) {
    const url = withoutTrailingPunctuation(match[0]);
    const start = match.index;
    if (start > at) parts.push({ text: text.slice(at, start) });
    parts.push(isHttps(url) ? { url } : { text: url });
    at = start + url.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** An answer that went: the item content it answered, when, its lines and the draft it came from,
 * so "Odpovědět znovu" starts from it. */
export interface Sent {
  readonly digest: string;
  readonly at: string;
  readonly said: string;
  readonly draft: Draft;
}
export type SentAnswers = Readonly<Record<string, Sent>>;

/** The answers that went, after a send at `at`. */
export function sentAfter(sent: SentAnswers, outgoing: Outgoing, at: string): SentAnswers {
  const next: Record<string, Sent> = { ...sent };
  for (const id of outgoing.ids) {
    const draft = outgoing.drafts[id];
    if (draft) next[id] = { digest: draft.digest, at, said: outgoing.said[id] ?? "", draft };
  }
  return next;
}

/**
 * An answer that went still waits for Buddy: own text without a choice (a question, "Jiná
 * odpověď"), or "Upravit znění", which is no consent until Buddy publishes the new wording.
 */
export function awaitsBuddy(item: FormItem, draft: Draft): boolean {
  const value = draft.other === true ? undefined : draft.value;
  if (value === undefined || value.kind !== item.kind) return true;
  switch (value.kind) {
    case "decision":
      return value.option === null;
    case "choice":
      return value.options.length === 0;
    case "text":
      return value.text.trim() === "";
    case "reversible":
      return value.keep === null;
    case "message":
      return value.choice === "edit";
    case "irreversible":
      return false;
  }
}

export interface SettledItem {
  readonly item: FormItem;
  readonly sent: Sent | null;
  /** "Odpovědět znovu" is offered: an answer went and Buddy has not closed the item. */
  readonly reopenable: boolean;
  /** Its answer went and waits for Buddy (`awaitsBuddy`): a question, or an edited wording. */
  readonly waiting: boolean;
}

/**
 * Open items, and "Vyřízeno": every answer that went for exactly this content, and every item
 * Buddy closed. An answer that waits for Buddy folds too, marked so, until Buddy changes the item.
 * Changed content opens an item again and forgets its old answer. A section without open items is
 * not shown.
 */
export function settledItems(
  form: ControlPlaneFormView,
  sent: SentAnswers,
): {
  readonly open: ControlPlaneFormView;
  readonly settled: ReadonlyArray<SettledItem>;
  readonly sent: SentAnswers;
} {
  const kept: Record<string, Sent> = {};
  const settled: Array<SettledItem> = [];
  const sections = form.sections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => {
        const answer = sent[item.id];
        const went = answer !== undefined && answer.digest === item.contentDigest ? answer : null;
        if (went) kept[item.id] = went;
        if (!item.done && went === null) return true;
        // An item Buddy closed stays closed: what went for it shows, but it does not open again.
        settled.push({
          item,
          sent: went,
          reopenable: went !== null && !item.done,
          waiting: went !== null && !item.done && awaitsBuddy(item, went.draft),
        });
        return false;
      }),
    }))
    // A section whose items all went to "Vyřízeno" has nothing to head; an empty one never had.
    .filter((section) => section.items.length > 0);
  return { open: { ...form, sections }, settled, sent: kept };
}

/** "Odpovědět znovu": the item opens again with the answer that went, to change and send again. */
export function reopened(
  sent: SentAnswers,
  drafts: Drafts,
  id: string,
): { readonly sent: SentAnswers; readonly drafts: Drafts } {
  const answer = sent[id];
  if (answer === undefined) return { sent, drafts };
  const { [id]: _gone, ...rest } = sent;
  return { sent: rest, drafts: { ...drafts, [id]: answer.draft } };
}

export type Urgency = "overdue" | "today";

const dayOf = (at: number, timeZone?: string) =>
  new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  }).format(at);

/** Whether an item presses: its due time has passed, or it is due later today in the person's zone. */
export function urgencyOf(item: FormItem, now: number, timeZone?: string): Urgency | null {
  if (item.done || item.deadlineAt === undefined) return null;
  const due = Date.parse(item.deadlineAt);
  if (due <= now) return "overdue";
  return dayOf(due, timeZone) === dayOf(now, timeZone) ? "today" : null;
}

/** The open items that press, in reading order. */
export function pressingItems(
  form: ControlPlaneFormView,
  now: number,
  timeZone?: string,
): ReadonlyArray<string> {
  return form.sections.flatMap((section) =>
    groupedItems(section)
      .map(({ item }) => item)
      .filter((item) => urgencyOf(item, now, timeZone) !== null)
      .map((item) => item.id),
  );
}

/** The start of the local day of `at`, where "Dnes" begins for an item due that day. */
const startOfLocalDay = (at: number): number => {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};

/**
 * The next moment the open form looks different by the clock alone: a "Vrátit" running out, an item
 * becoming due today at its day's start, or going overdue at its due time.
 */
export function nextBoundary(form: ControlPlaneFormView, now: number): number | null {
  let next = nextExpiry(form, now);
  const consider = (at: number) => {
    if (at > now && (next === null || at < next)) next = at;
  };
  for (const section of form.sections)
    for (const item of section.items) {
      if (item.done || item.deadlineAt === undefined) continue;
      const due = Date.parse(item.deadlineAt);
      consider(startOfLocalDay(due));
      consider(due);
    }
  return next;
}

/** The pressing item after `current` in reading order, back to the first after the last. */
export const nextPressingId = (
  pressing: ReadonlyArray<string>,
  current: string | null,
): string | null =>
  pressing.length === 0
    ? null
    : (pressing[(pressing.indexOf(current ?? "") + 1) % pressing.length] ?? null);

/** The open sections the person folded, by section id, with `sectionId` folded or unfolded. */
export function withFolded(
  folded: ReadonlyArray<string>,
  sectionId: string,
  fold: boolean,
): ReadonlyArray<string> {
  const rest = folded.filter((id) => id !== sectionId);
  return fold ? [...rest, sectionId] : rest;
}

/** `folded` with the section that holds `itemId` unfolded, so the item can be shown. */
export function unfoldedFor(
  folded: ReadonlyArray<string>,
  form: ControlPlaneFormView,
  itemId: string,
): ReadonlyArray<string> {
  const section = form.sections.find((s) => s.items.some((item) => item.id === itemId));
  return section === undefined ? folded : withFolded(folded, section.id, false);
}
