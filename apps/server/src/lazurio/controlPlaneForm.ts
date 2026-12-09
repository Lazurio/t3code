// @effect-diagnostics nodeBuiltinImport:off -- the digests are synchronous SHA-256 of the item.
/**
 * Lazurio overlay (plan LZD-0051, C7): schema v1 of the Control Plane form Buddy publishes, the
 * checks a schema cannot express, and the digests that bind an answer to exactly what was shown.
 */

import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

/** The same key the item has in Buddy's Brain (`buddy/ceka`). */
const CONTROL_PLANE_FORM_ID_PATTERN = /^[a-z0-9-]{1,48}$/;
export const CONTROL_PLANE_FORM_MAX_ITEMS = 120;
const CONTROL_PLANE_FORM_MAX_SECTIONS = 12;
const CONTROL_PLANE_FORM_MAX_BYTES = 256 * 1024;
export const CONTROL_PLANE_FORM_MAX_DETAIL = 8192;

const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const optionalText = (max: number) => Schema.optional(text(max));
const formId = Schema.String.check(Schema.isPattern(CONTROL_PLANE_FORM_ID_PATTERN));
const isoTime = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/),
);

const Link = Schema.Struct({ label: text(80), url: text(2048) });
const Copy = Schema.Struct({ label: text(80), value: text(1024) });

const common = {
  id: formId,
  title: text(200),
  // Long enough for what the person needs to decide; the form shows a long one folded.
  detail: optionalText(CONTROL_PLANE_FORM_MAX_DETAIL),
  deadline: optionalText(80),
  deadlineAt: Schema.optional(isoTime),
  since: Schema.optional(isoTime),
  unblocks: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  links: Schema.optional(Schema.Array(Link).check(Schema.isMaxLength(5))),
  copy: Schema.optional(Schema.Array(Copy).check(Schema.isMaxLength(5))),
  about: Schema.optional(formId),
  tags: Schema.optional(Schema.Array(text(24)).check(Schema.isMaxLength(3))),
  state: Schema.optional(Schema.Literals(["waiting", "done"])),
};

const Option = Schema.Struct({ id: formId, label: text(120), sentence: optionalText(2048) });

export const DecisionItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("decision"),
  // One option is a yes the person switches on; unanswered, the item is not sent.
  options: Schema.Array(Option).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  recommended: Schema.optional(formId),
  note: Schema.optional(Schema.Boolean),
  steps: Schema.optional(Schema.Array(text(300)).check(Schema.isMaxLength(10))),
});
export const ChoiceItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("choice"),
  options: Schema.Array(Option).check(Schema.isMinLength(2), Schema.isMaxLength(12)),
  min: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  max: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
});
export const TextItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("text"),
  placeholder: optionalText(200),
  maxLength: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 2000 })),
  ),
});
export const ReversibleItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("reversible"),
  what: text(1024),
  decidedAt: Schema.optional(isoTime),
  revertCost: optionalText(200),
  revertibleUntil: Schema.optional(isoTime),
});
export const InfoItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("info"),
  tone: Schema.optional(Schema.Literals(["ok", "warn", "bad"])),
});
export const IrreversibleItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("irreversible"),
  action: text(1024),
  category: Schema.Literals(["delete", "payment", "publish", "server", "exception", "access"]),
  expiresAt: Schema.optional(isoTime),
});
export const MessageItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("message"),
  to: text(200),
  toKind: Schema.Literals(["direct", "group"]),
  channel: Schema.Literals(["whatsapp", "email", "teams", "github", "other"]),
  subject: optionalText(300),
  attachments: Schema.optional(Schema.Array(text(200)).check(Schema.isMaxLength(20))),
  text: text(8192),
  sendWhen: optionalText(200),
});
const Threshold = Schema.Struct({
  at: Schema.Number,
  tone: Schema.Literals(["ok", "warn", "bad"]),
});
const Series = Schema.Struct({
  label: text(80),
  points: Schema.Array(
    Schema.Tuple([Schema.Union([Schema.Number, isoTime]), Schema.Number]),
  ).annotate({
    description: "Each point is [x, y]: x a number or ISO time, y a number.",
  }),
});
export const MetricItem = Schema.Struct({
  ...common,
  kind: Schema.Literal("metric"),
  view: Schema.Literals(["gauge", "line", "bar", "number"]),
  unit: optionalText(16),
  value: Schema.optional(Schema.Number),
  min: Schema.optional(Schema.Number),
  max: Schema.optional(Schema.Number),
  thresholds: Schema.optional(Schema.Array(Threshold).check(Schema.isMaxLength(5))),
  series: Schema.optional(Schema.Array(Series).check(Schema.isMaxLength(4))),
  asOf: Schema.optional(isoTime),
});

export const ControlPlaneItem = Schema.Union([
  DecisionItem,
  ChoiceItem,
  TextItem,
  ReversibleItem,
  InfoItem,
  IrreversibleItem,
  MessageItem,
  MetricItem,
]);
export type ControlPlaneItem = typeof ControlPlaneItem.Type;

export const ControlPlaneSection = Schema.Struct({
  id: formId,
  title: text(120),
  items: Schema.Array(ControlPlaneItem),
});

export const ControlPlaneForm = Schema.Struct({
  schema: Schema.Literal(1),
  title: text(200),
  revision: text(64),
  queue: Schema.optional(
    Schema.Struct({
      waiting: Schema.optional(Schema.Number),
      stepsHeld: Schema.optional(Schema.Number),
      oldestHours: Schema.optional(Schema.Number),
    }),
  ),
  sections: Schema.Array(ControlPlaneSection).check(Schema.isMinLength(1)),
});
export type ControlPlaneForm = typeof ControlPlaneForm.Type;

export type NormalizedItem = ControlPlaneItem & {
  readonly contentDigest: string;
  readonly messageDigest?: string;
};
export interface NormalizedForm extends Omit<ControlPlaneForm, "sections"> {
  readonly sections: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly items: ReadonlyArray<NormalizedItem>;
  }>;
}

const sha256 = (value: unknown): string =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const messageDigest = (item: typeof MessageItem.Type): string =>
  sha256([
    item.to,
    item.toKind,
    item.channel,
    item.subject ?? null,
    item.attachments ?? [],
    item.text,
  ]);

/** All of an item but its state and chart data, which `control_plane_update` may change; a draft
 * answer is carried to a new revision only under the same id and digest. */
export const contentDigest = (item: ControlPlaneItem): string => {
  const { state: _state, ...rest } = item as ControlPlaneItem & { state?: unknown };
  const content: Record<string, unknown> = { ...rest };
  if (item.kind === "metric") {
    for (const key of ["value", "series", "asOf"]) delete content[key];
  }
  const ordered = Object.fromEntries(
    Object.entries(content).toSorted(([a], [b]) => a.localeCompare(b)),
  );
  return sha256(ordered);
};

const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

/** Every problem at once, so Buddy fixes the description in one go; else the form with digests. */
export const normalizeControlPlaneForm = (
  form: ControlPlaneForm,
): { readonly problems: ReadonlyArray<string>; readonly form: NormalizedForm | null } => {
  const problems: Array<string> = [];
  const bytes = Buffer.byteLength(JSON.stringify(form), "utf8");
  if (bytes > CONTROL_PLANE_FORM_MAX_BYTES)
    problems.push(`the description is ${bytes} bytes, at most ${CONTROL_PLANE_FORM_MAX_BYTES}`);
  if (form.sections.length > CONTROL_PLANE_FORM_MAX_SECTIONS)
    problems.push(`${form.sections.length} sections, at most ${CONTROL_PLANE_FORM_MAX_SECTIONS}`);
  const items = form.sections.flatMap((section) => section.items);
  if (items.length > CONTROL_PLANE_FORM_MAX_ITEMS)
    problems.push(`${items.length} items, at most ${CONTROL_PLANE_FORM_MAX_ITEMS}`);

  const ids = new Set<string>();
  for (const id of [
    ...form.sections.map((section) => section.id),
    ...items.map((item) => item.id),
  ]) {
    if (ids.has(id)) problems.push(`the id "${id}" is used twice`);
    ids.add(id);
  }
  const itemKinds = new Map(items.map((item) => [item.id, item.kind]));
  const itemAbout = new Map(items.map((item) => [item.id, item.about]));
  const sectionOf = new Map(
    form.sections.flatMap((section) => section.items.map((item) => [item.id, section.id] as const)),
  );

  for (const item of items) {
    const where = `item "${item.id}"`;
    for (const link of item.links ?? [])
      if (!isHttps(link.url)) problems.push(`${where}: a link must be https:`);
    if (item.about !== undefined) {
      const target = itemKinds.get(item.about);
      if (target === undefined) problems.push(`${where}: about "${item.about}" is no item`);
      else if (target !== "info" && target !== "decision")
        problems.push(`${where}: about must name an info or a decision item`);
      else if (item.about === item.id) problems.push(`${where}: about names itself`);
      // One level, in one section: a group is an item and the items under it, so none hides.
      else if (itemAbout.get(item.about) !== undefined)
        problems.push(`${where}: about names "${item.about}", which is itself under another item`);
      else if (sectionOf.get(item.about) !== sectionOf.get(item.id))
        problems.push(`${where}: about names an item in another section`);
    }
    if (item.kind === "decision" || item.kind === "choice") {
      const optionIds = new Set<string>();
      for (const option of item.options) {
        if (optionIds.has(option.id))
          problems.push(`${where}: the option "${option.id}" is used twice`);
        optionIds.add(option.id);
      }
      if (
        item.kind === "decision" &&
        item.recommended !== undefined &&
        !optionIds.has(item.recommended)
      )
        problems.push(`${where}: recommended "${item.recommended}" is no option`);
      if (item.kind === "choice") {
        const min = item.min ?? 0;
        const max = item.max ?? item.options.length;
        if (min > max || max > item.options.length)
          problems.push(
            `${where}: min and max must satisfy 0 ≤ min ≤ max ≤ ${item.options.length}`,
          );
      }
    }
    if (item.kind === "message" && item.channel === "email" && item.subject === undefined)
      problems.push(`${where}: an email needs a subject`);
    if (
      item.kind === "irreversible" &&
      item.expiresAt !== undefined &&
      item.category !== "exception" &&
      item.category !== "access"
    )
      problems.push(`${where}: expiresAt belongs to an exception or an access`);
    if (item.kind === "metric") {
      const points = (item.series ?? []).reduce((sum, series) => sum + series.points.length, 0);
      if (points > 500) problems.push(`${where}: ${points} points, at most 500`);
      if ((item.view === "gauge" || item.view === "number") && item.value === undefined)
        problems.push(`${where}: a ${item.view} needs a value`);
      if ((item.view === "line" || item.view === "bar") && (item.series ?? []).length === 0)
        problems.push(`${where}: a ${item.view} needs series`);
    }
  }
  if (problems.length > 0) return { problems, form: null };

  return {
    problems,
    form: {
      ...form,
      sections: form.sections.map((section) => ({
        id: section.id,
        title: section.title,
        items: section.items.map((item) => ({
          ...item,
          contentDigest: contentDigest(item),
          ...(item.kind === "message" ? { messageDigest: messageDigest(item) } : {}),
        })),
      })),
    },
  };
};

/** Changes with every different form. */
export const controlPlaneFormRevision = (form: NormalizedForm): string => sha256(form).slice(0, 16);

/** What a form item's digests are, so Buddy can check the digest an answer carries. */
export const itemDigests = (
  form: NormalizedForm,
): ReadonlyArray<{
  readonly id: string;
  readonly contentDigest: string;
  readonly messageDigest?: string;
}> =>
  form.sections.flatMap((section) =>
    section.items.map((item) => ({
      id: item.id,
      contentDigest: item.contentDigest,
      ...(item.messageDigest === undefined ? {} : { messageDigest: item.messageDigest }),
    })),
  );

/** One item to put in place: an existing id is replaced where it stands, or moved when `section`
 * names another one; a new id goes at the end of `section`, which `sectionTitle` may create. */
export const ControlPlaneItemChange = Schema.Struct({
  section: Schema.optional(formId),
  sectionTitle: optionalText(120),
  item: ControlPlaneItem,
});
export type ControlPlaneItemChange = typeof ControlPlaneItemChange.Type;

export interface ControlPlaneFormChanges {
  readonly set?: ReadonlyArray<ControlPlaneItemChange> | undefined;
  readonly remove?: ReadonlyArray<string> | undefined;
  readonly title?: string | undefined;
  readonly revision?: string | undefined;
}

const withoutDigests = (item: NormalizedItem): ControlPlaneItem => {
  const { contentDigest: _content, messageDigest: _message, ...rest } = item;
  return rest as ControlPlaneItem;
};

/**
 * The form after changes by id, every problem at once; the result is checked whole again by
 * `normalizeControlPlaneForm`, as a published form is.
 */
export const applyControlPlaneChanges = (
  current: NormalizedForm,
  changes: ControlPlaneFormChanges,
): { readonly problems: ReadonlyArray<string>; readonly form: ControlPlaneForm | null } => {
  const problems: Array<string> = [];
  const sections = current.sections.map((section) => ({
    id: section.id,
    title: section.title,
    items: section.items.map(withoutDigests),
  }));
  const sectionWith = (itemId: string) =>
    sections.find((section) => section.items.some((item) => item.id === itemId));
  for (const id of changes.remove ?? []) {
    const holder = sectionWith(id);
    if (holder === undefined) problems.push(`remove: "${id}" is no item`);
    else holder.items = holder.items.filter((item) => item.id !== id);
  }
  for (const change of changes.set ?? []) {
    const { item } = change;
    const where = `set "${item.id}"`;
    const holder = sectionWith(item.id);
    let target =
      change.section === undefined ? undefined : sections.find((s) => s.id === change.section);
    if (change.section !== undefined && target === undefined) {
      if (change.sectionTitle === undefined) {
        problems.push(
          `${where}: section "${change.section}" is no section; give sectionTitle to add it`,
        );
        continue;
      }
      target = { id: change.section, title: change.sectionTitle, items: [] };
      sections.push(target);
    }
    if (holder !== undefined && (target === undefined || target === holder)) {
      holder.items = holder.items.map((existing) => (existing.id === item.id ? item : existing));
      continue;
    }
    if (target === undefined) {
      problems.push(`${where}: a new item needs section`);
      continue;
    }
    if (holder !== undefined)
      holder.items = holder.items.filter((existing) => existing.id !== item.id);
    target.items = [...target.items, item];
  }
  if (problems.length > 0) return { problems, form: null };
  const { sections: _sections, ...rest } = current;
  const kept = sections.filter((section) => section.items.length > 0);
  return {
    problems,
    form: {
      ...rest,
      ...(changes.title === undefined ? {} : { title: changes.title }),
      ...(changes.revision === undefined ? {} : { revision: changes.revision }),
      // A section whose last item went is gone; the form keeps at least one.
      sections: kept.length > 0 ? kept : sections.slice(0, 1),
    },
  };
};
