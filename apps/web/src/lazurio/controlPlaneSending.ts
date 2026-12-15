/**
 * Lazurio overlay (plan LZD-0051, C7): per-thread send lock, live progress, last outcome, and
 * persisted request identity (`commandId` + `messageId`) held outside React so remounts or lost
 * confirmations reuse the exact server receipt identity and never duplicate an irreversible step.
 */
export interface SendProgress {
  readonly sentMessages: number;
  readonly totalMessages: number;
  readonly sentAnswers: number;
  readonly totalAnswers: number;
}

export interface PendingSendAttempt {
  readonly commandId: string;
  readonly messageId: string;
  readonly digests: Readonly<Record<string, string>>;
}

export type SendNotice =
  | {
      readonly kind: "sent";
      readonly totalMessages: number;
      readonly totalAnswers: number;
    }
  | {
      readonly kind: "failed";
      readonly queueBlocked: boolean;
      readonly deliveredMessages: number;
      readonly totalMessages: number;
      readonly deliveredAnswers: number;
      readonly remainingAnswers: number;
      readonly remainingMessages: number;
    }
  | {
      readonly kind: "unconfirmed";
      readonly deliveredMessages: number;
      readonly totalMessages: number;
      readonly deliveredAnswers: number;
      readonly remainingAnswers: number;
      readonly remainingMessages: number;
    }
  | {
      readonly kind: "changed";
      readonly deliveredMessages: number;
      readonly totalMessages: number;
      readonly deliveredAnswers: number;
      readonly remainingAnswers: number;
      readonly remainingMessages: number;
    };

const sending = new Map<string, SendProgress>();
const notices = new Map<string, SendNotice>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

const attemptsKey = (thread: string) => `lazurio:control-plane-attempts:v1:${thread}`;
const attemptsByThread = new Map<string, Readonly<Record<string, PendingSendAttempt>>>();
export const NO_PENDING_ATTEMPTS: Readonly<Record<string, PendingSendAttempt>> = {};

/**
 * Canonical key for one outgoing message's answers (item ids, content digests, and rendered lines)
 * independent of the outer Control Plane revision header, so retries keep the same commandId even
 * if an earlier settled step triggers a newer revision while this item's digest is unchanged.
 */
export function sendAttemptKey(part: {
  readonly ids: ReadonlyArray<string>;
  readonly drafts: Readonly<Record<string, { readonly digest: string }>>;
  readonly said: Readonly<Record<string, string>>;
}): string {
  return JSON.stringify(
    part.ids.map((id) => [id, part.drafts[id]?.digest ?? "", part.said[id] ?? ""]),
  );
}

function readStoredDigests(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const digests: Record<string, string> = {};
  for (const [id, digest] of Object.entries(value as Record<string, unknown>)) {
    if (typeof digest !== "string" || digest.length === 0) return null;
    digests[id] = digest;
  }
  return Object.keys(digests).length > 0 ? digests : null;
}

function readStoredAttempts(thread: string): Readonly<Record<string, PendingSendAttempt>> {
  if (typeof localStorage === "undefined") return NO_PENDING_ATTEMPTS;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(attemptsKey(thread)) ?? "null");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return NO_PENDING_ATTEMPTS;
    const valid: Record<string, PendingSendAttempt> = {};
    for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      const digests = readStoredDigests(record.digests);
      if (
        typeof record.commandId === "string" &&
        record.commandId.length > 0 &&
        typeof record.messageId === "string" &&
        record.messageId.length > 0 &&
        digests !== null
      ) {
        valid[key] = {
          commandId: record.commandId,
          messageId: record.messageId,
          digests,
        };
      }
    }
    return Object.keys(valid).length === 0 ? NO_PENDING_ATTEMPTS : valid;
  } catch {
    return NO_PENDING_ATTEMPTS;
  }
}

function attemptsOf(thread: string): Readonly<Record<string, PendingSendAttempt>> {
  if (!attemptsByThread.has(thread)) attemptsByThread.set(thread, readStoredAttempts(thread));
  return attemptsByThread.get(thread) ?? NO_PENDING_ATTEMPTS;
}

function setAttempts(thread: string, attempts: Readonly<Record<string, PendingSendAttempt>>) {
  const normalized = Object.keys(attempts).length === 0 ? NO_PENDING_ATTEMPTS : attempts;
  attemptsByThread.set(thread, normalized);
  if (typeof localStorage !== "undefined") {
    try {
      if (normalized === NO_PENDING_ATTEMPTS) localStorage.removeItem(attemptsKey(thread));
      else localStorage.setItem(attemptsKey(thread), JSON.stringify(normalized));
    } catch {
      // Without storage the attempt identity still holds for this page session.
    }
  }
  notify();
}

export const pendingAttemptsOf = (thread: string): Readonly<Record<string, PendingSendAttempt>> =>
  attemptsOf(thread);

/**
 * Returns the persisted `{ commandId, messageId }` for an outgoing attempt key, or creates and
 * stores one before dispatch so retrying after a lost confirmation hits server receipt replay.
 */
export function getOrCreateSendAttempt(
  thread: string,
  key: string,
  create: () => PendingSendAttempt,
): PendingSendAttempt {
  const current = attemptsOf(thread);
  const existing = current[key];
  if (existing !== undefined) return existing;
  const created = create();
  setAttempts(thread, { ...current, [key]: created });
  return created;
}

/** Drops the persisted attempt identity once the server confirmed acceptance or definite refusal. */
export function clearSendAttempt(thread: string, key: string) {
  const current = attemptsOf(thread);
  if (current[key] === undefined) return;
  const { [key]: _gone, ...rest } = current;
  setAttempts(thread, rest);
}

/** Drops persisted unconfirmed attempts whose items are no longer open with the same content digests. */
export function pruneSendAttempts(thread: string, openDigests: Readonly<Record<string, string>>) {
  const current = attemptsOf(thread);
  const entries = Object.entries(current);
  if (entries.length === 0) return;
  const kept: Record<string, PendingSendAttempt> = {};
  let changed = false;
  for (const [key, attempt] of entries) {
    const stillOpen = Object.entries(attempt.digests).every(
      ([id, digest]) => openDigests[id] === digest,
    );
    if (stillOpen) kept[key] = attempt;
    else changed = true;
  }
  if (changed) setAttempts(thread, kept);
}

export const hasPendingSendAttempt = (thread: string, key: string): boolean =>
  attemptsOf(thread)[key] !== undefined;

/** Starts the thread's send; false while one is already running. */
export function beginSend(thread: string, totalMessages = 1, totalAnswers = 1): boolean {
  if (sending.has(thread)) return false;
  sending.set(thread, { sentMessages: 0, totalMessages, sentAnswers: 0, totalAnswers });
  notices.delete(thread);
  notify();
  return true;
}

export function updateSendProgress(thread: string, sentMessages: number, sentAnswers: number) {
  const current = sending.get(thread);
  if (current === undefined) return;
  sending.set(thread, { ...current, sentMessages, sentAnswers });
  notify();
}

export function endSend(thread: string) {
  if (sending.delete(thread)) notify();
}

export const isSending = (thread: string): boolean => sending.has(thread);

export const sendProgressOf = (thread: string): SendProgress | null => sending.get(thread) ?? null;

export function setSendNotice(thread: string, notice: SendNotice) {
  notices.set(thread, notice);
  notify();
}

export function clearSendNotice(thread: string) {
  if (notices.delete(thread)) notify();
}

export const sendNoticeOf = (thread: string): SendNotice | null => notices.get(thread) ?? null;

export function subscribeSending(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
