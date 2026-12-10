/**
 * Lazurio overlay (root decision 0210, plan DEV-6676): the page Buddy is asked from, a chip above
 * the composer the person can remove. While it is there, a message carries the page as a record of
 * kind `lazurio-page` with a reference in its text, which the server gives the provider as a Czech
 * block (apps/server/src/lazurio/buddyPrompt.ts reads exactly this payload). Pure: no DOM.
 */
import type { OrchestrationMessageContext, UnknownContextRecord } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { ensureInlineContextReferences } from "~/lib/composerContextReferences";
import type { BuddyContext, BuddyWindow } from "./buddySurfaceProtocol";

export const LAZURIO_PAGE_KIND = "lazurio-page";

const APP_NAMES = {
  cs: { chat: "Chat", apps: "Apps", automate: "Automate", settings: "Nastavení" },
  en: { chat: "Chat", apps: "Apps", automate: "Automate", settings: "Settings" },
} as const;

/** 32-bit FNV-1a, as eight hex digits: a short id that stays the same for the same page. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** The chip's words for a Module's or an Application's window. */
const windowPlace = (window: BuddyWindow | null): string | null =>
  window?.kind === "staging"
    ? `STAGING ${window.module}`
    : window?.kind === "production"
      ? `PROD ${window.application}`
      : null;

/**
 * The record of the page in `context`, in `window` (`buddyWindowOf`): the same page gives the same
 * record, so a message refers to it by a stable id. None without an Environment, which a valid
 * context always names. The chip says a Module's or an Application's window by its kind and name.
 */
export function pageRecordOf(
  context: BuddyContext,
  window: BuddyWindow | null = null,
): UnknownContextRecord | null {
  const { environment, organization, app, page } = context;
  // An Application's page names no Environment; any other page always does.
  if (environment === null && window?.kind !== "production") return null;
  const facts = [
    environment?.id ?? "",
    environment?.kind ?? "",
    environment?.name ?? "",
    organization?.slug ?? "",
    organization?.name ?? "",
    app ?? "",
    page.path,
    ...(window === null ? [] : [JSON.stringify(window)]),
  ];
  const place =
    windowPlace(window) ??
    (app !== null ? APP_NAMES[context.lang][app] : (environment?.name ?? ""));
  return {
    version: 1,
    kind: LAZURIO_PAGE_KIND,
    contextId: toKindScopedComposerContextId(LAZURIO_PAGE_KIND, fnv1a(facts.join("\u0000"))),
    label: sanitizeComposerContextLabel(`${place} ${page.path}`, LAZURIO_PAGE_KIND),
    payload: {
      v: 1,
      environment,
      organization,
      app,
      page,
      ...(window === null ? {} : { window }),
    },
  };
}

/**
 * The record of an Application's window without the page's context (none yet, refused or removed):
 * no Environment, the Organization and the Application by the origin, the root path. It carries the
 * routing a question from that Application needs.
 */
export function productionRecordOf(
  window: Extract<BuddyWindow, { kind: "production" }>,
): UnknownContextRecord {
  const organization = { slug: window.organization, name: window.organization };
  return {
    version: 1,
    kind: LAZURIO_PAGE_KIND,
    contextId: toKindScopedComposerContextId(
      LAZURIO_PAGE_KIND,
      fnv1a(
        [
          "",
          "",
          "",
          window.organization,
          window.organization,
          "",
          "/",
          JSON.stringify(window),
        ].join("\u0000"),
      ),
    ),
    label: sanitizeComposerContextLabel(`PROD ${window.application}`, LAZURIO_PAGE_KIND),
    payload: {
      v: 1,
      environment: null,
      organization,
      app: null,
      page: { path: "/" },
      window,
    },
  };
}

/** Whether a page record is an Organization's Application's, which every message carries. */
export const isProductionPageRecord = (record: UnknownContextRecord): boolean => {
  const payload: unknown = "payload" in record ? record.payload : null;
  if (typeof payload !== "object" || payload === null) return false;
  const window = (payload as { readonly window?: unknown }).window;
  return (
    record.kind === LAZURIO_PAGE_KIND &&
    typeof window === "object" &&
    window !== null &&
    (window as { readonly kind?: unknown }).kind === "production"
  );
};

/** The prompt with a reference to the page, unless the person wrote nothing to send it with. */
export function withPageReference(prompt: string, record: UnknownContextRecord | null): string {
  if (record === null || prompt.trim() === "") return prompt;
  return ensureInlineContextReferences(prompt, [
    { kind: record.kind, contextId: record.contextId, label: record.label },
  ]);
}

/** The message's context with the page's record, when its text refers to the page. */
export function withPageRecord(
  context: OrchestrationMessageContext | undefined,
  record: UnknownContextRecord | null,
  text: string,
): OrchestrationMessageContext | undefined {
  if (record === null) return context;
  // An Application's record joins every message, also one with no text to refer to it, so that a
  // question from that Application is never answered elsewhere.
  const mandatory = isProductionPageRecord(record);
  const referred =
    mandatory ||
    collectComposerContextReferences(text).some(
      (occurrence) => occurrence.contextId === record.contextId,
    );
  const records = context?.records ?? [];
  if (!referred || records.some((existing) => existing.contextId === record.contextId))
    return context;
  return { version: 1, records: [...records, record] };
}
