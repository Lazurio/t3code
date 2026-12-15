/**
 * Lazurio overlay (plan LZD-0051, C7): per-thread send lock, live progress, last outcome, and
 * durable pending-attempt identities (`commandId` + `messageId`) keyed by item `(id, digest)` so
 * retries, edits, post-commit errors, or storage failures never duplicate an irreversible step.
 */
import * as Cause from "effect/Cause";

import { type Drafts, type Outgoing, normalizeDrafts } from "./controlPlaneForm.logic";

export interface SendProgress {
  readonly sentMessages: number;
  readonly totalMessages: number;
  readonly sentAnswers: number;
  readonly totalAnswers: number;
}

export interface PendingSendAttempt {
  readonly commandId: string;
  readonly messageId: string;
  readonly text: string;
  readonly ids: ReadonlyArray<string>;
  readonly said: Readonly<Record<string, string>>;
  readonly drafts: Drafts;
  readonly digests: Readonly<Record<string, string>>;
}

export type SendNotice =
  | {
      readonly kind: "sent";
      readonly totalMessages: number;
      readonly totalAnswers: number;
    }
  | {
      readonly kind: "verified";
      readonly totalMessages: number;
      readonly totalAnswers: number;
    }
  | {
      readonly kind: "stillUnproven";
      readonly confirmedMessages: number;
      readonly confirmedAnswers: number;
      readonly remainingMessages: number;
    }
  | {
      readonly kind: "verifyFailed";
    }
  | {
      readonly kind: "storageBlocked";
      readonly deliveredMessages: number;
      readonly totalMessages: number;
      readonly deliveredAnswers: number;
      readonly remainingAnswers: number;
      readonly remainingMessages: number;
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

const QUEUE_REJECTION = /queue|queued_messages|front|limit|full|capacity|merge-back|worktree/i;

// Only failures proven to precede commitCommand (mirroring ThreadMessageIntake.dispatchWasNotAccepted)
// plus pre-dispatch auth/capability refusals. Generic OrchestrationV2DispatchCommandError wrappers
// and OrchestratorDispatchError remain unconfirmed because post-commit errors wrap into them too.
const DEFINITE_REJECTION_TAGS: ReadonlySet<string> = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorThreadAlreadyExistsError",
  "OrchestratorProjectionError",
  "OrchestratorProviderAdapterError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadMovedError",
  "OrchestratorThreadAboveModeLimitError",
  "OrchestratorProviderSelectionBusyError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "ThreadManagementProviderInstanceDisabledError",
  "ThreadManagementWorktreeRestoreError",
  "CommandPolicyCapabilityUnsupportedError",
  "EnvironmentAuthorizationError",
  "HostedChatActionBlockedError",
  "HostedChatActionRefusedError",
]);

function hasDefiniteRejectionTag(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if ("_tag" in value && typeof value._tag === "string" && DEFINITE_REJECTION_TAGS.has(value._tag))
    return true;
  if ("name" in value && typeof value.name === "string" && DEFINITE_REJECTION_TAGS.has(value.name))
    return true;
  return false;
}

/**
 * True only when the error carries a provable pre-commit rejection tag (never for transport drops,
 * generic OrchestrationV2DispatchCommandError wrappers, or post-commit OrchestratorDispatchError).
 */
export function isDefiniteRejection(value: unknown, depth = 0): boolean {
  if (depth > 5 || typeof value !== "object" || value === null) return false;
  if (hasDefiniteRejectionTag(value)) return true;
  if ("cause" in value && value.cause !== undefined) {
    const cause = value.cause;
    if (Cause.isCause(cause)) {
      if (Cause.hasInterruptsOnly(cause)) return false;
      return isDefiniteRejection(Cause.squash(cause), depth + 1);
    }
    return isDefiniteRejection(cause, depth + 1);
  }
  if ("error" in value && value.error !== undefined)
    return isDefiniteRejection(value.error, depth + 1);
  return false;
}

function describeFailure(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    const parts: Array<string> = [value.message];
    if ("detail" in value && typeof value.detail === "string") parts.push(value.detail);
    if ("cause" in value && value.cause !== undefined) {
      const inner = describeFailure(value.cause);
      if (inner) parts.push(inner);
    }
    return parts.join(" ");
  }
  if (typeof value !== "object" || value === null) return "";
  if ("cause" in value && value.cause !== undefined) {
    const cause = value.cause;
    return describeFailure(Cause.isCause(cause) ? Cause.squash(cause) : cause);
  }
  if ("error" in value && value.error !== undefined) return describeFailure(value.error);
  const parts: Array<string> = [];
  if ("capability" in value && typeof value.capability === "string") parts.push(value.capability);
  if ("detail" in value && typeof value.detail === "string") parts.push(value.detail);
  if ("message" in value && typeof value.message === "string") parts.push(value.message);
  return parts.join(" ");
}

export const isQueueBlockedFailure = (value: unknown): boolean =>
  QUEUE_REJECTION.test(describeFailure(value));

const sending = new Map<string, SendProgress>();
const notices = new Map<string, SendNotice>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

const attemptsKey = (thread: string) => `lazurio:control-plane-attempts:v1:${thread}`;
const attemptsByThread = new Map<string, ReadonlyArray<PendingSendAttempt>>();
export const NO_PENDING_ATTEMPTS: ReadonlyArray<PendingSendAttempt> = [];

function readStringRecord(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string" || entry.length === 0) return null;
    record[key] = entry;
  }
  return Object.keys(record).length > 0 ? record : null;
}

function readStoredAttempt(raw: unknown): PendingSendAttempt | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const digests = readStringRecord(entry.digests);
  const said = readStringRecord(entry.said);
  if (
    typeof entry.commandId !== "string" ||
    entry.commandId.length === 0 ||
    typeof entry.messageId !== "string" ||
    entry.messageId.length === 0 ||
    typeof entry.text !== "string" ||
    entry.text.length === 0 ||
    !Array.isArray(entry.ids) ||
    entry.ids.length === 0 ||
    !entry.ids.every((id): id is string => typeof id === "string" && id.length > 0) ||
    digests === null ||
    said === null ||
    typeof entry.drafts !== "object" ||
    entry.drafts === null ||
    Array.isArray(entry.drafts)
  ) {
    return null;
  }
  return {
    commandId: entry.commandId,
    messageId: entry.messageId,
    text: entry.text,
    ids: entry.ids,
    said,
    drafts: normalizeDrafts(entry.drafts as Drafts),
    digests,
  };
}

function readStoredAttempts(thread: string): ReadonlyArray<PendingSendAttempt> {
  if (typeof localStorage === "undefined") return NO_PENDING_ATTEMPTS;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(attemptsKey(thread)) ?? "null");
    if (!Array.isArray(raw)) return NO_PENDING_ATTEMPTS;
    const valid: Array<PendingSendAttempt> = [];
    for (const entry of raw) {
      const parsed = readStoredAttempt(entry);
      if (parsed !== null) valid.push(parsed);
    }
    return valid.length === 0 ? NO_PENDING_ATTEMPTS : valid;
  } catch {
    return NO_PENDING_ATTEMPTS;
  }
}

function attemptsOf(thread: string): ReadonlyArray<PendingSendAttempt> {
  if (!attemptsByThread.has(thread)) attemptsByThread.set(thread, readStoredAttempts(thread));
  return attemptsByThread.get(thread) ?? NO_PENDING_ATTEMPTS;
}

function setAttempts(thread: string, attempts: ReadonlyArray<PendingSendAttempt>): boolean {
  const normalized = attempts.length === 0 ? NO_PENDING_ATTEMPTS : attempts;
  let persisted = true;
  if (typeof localStorage !== "undefined") {
    try {
      if (normalized.length === 0) localStorage.removeItem(attemptsKey(thread));
      else localStorage.setItem(attemptsKey(thread), JSON.stringify(normalized));
    } catch {
      persisted = false;
    }
  }
  attemptsByThread.set(thread, normalized);
  notify();
  return persisted;
}

export const pendingAttemptsOf = (thread: string): ReadonlyArray<PendingSendAttempt> =>
  attemptsOf(thread);

/**
 * Checks read-only live thread projection for a previously dispatched message id without sending
 * any new command to the server.
 */
export function projectionHasMessageId(
  projection: {
    readonly messages?: ReadonlyArray<{ readonly id: string }>;
    readonly runs?: ReadonlyArray<{ readonly userMessageId: string }>;
  },
  messageId: string,
): boolean {
  return (
    projection.messages?.some((message) => message.id === messageId) === true ||
    projection.runs?.some((run) => run.userMessageId === messageId) === true
  );
}

/** Extracts `{ [id]: digest }` for every item covered by an outgoing message part. */
export function digestsOfPart(
  part: Pick<Outgoing, "ids" | "drafts">,
): Readonly<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const id of part.ids) {
    const digest = part.drafts[id]?.digest;
    if (digest) digests[id] = digest;
  }
  return digests;
}

/** Returns every unresolved attempt whose `(id, digest)` pairs overlap `digests`. */
export function attemptsForDigests(
  attempts: ReadonlyArray<PendingSendAttempt>,
  digests: Readonly<Record<string, string>>,
): ReadonlyArray<PendingSendAttempt> {
  if (attempts.length === 0) return NO_PENDING_ATTEMPTS;
  const matched = attempts.filter((attempt) =>
    Object.entries(attempt.digests).some(([id, digest]) => digests[id] === digest),
  );
  return matched.length === 0 ? NO_PENDING_ATTEMPTS : matched;
}

/**
 * True only when `part` answers the exact same items, content digests, and rendered answer lines
 * as `attempt` (independent of the outer Control Plane revision header).
 */
export function isExactAttemptMatch(
  attempt: PendingSendAttempt,
  part: Pick<Outgoing, "ids" | "drafts" | "said">,
): boolean {
  return (
    attempt.ids.length === part.ids.length &&
    attempt.ids.every(
      (id, index) =>
        part.ids[index] === id &&
        attempt.digests[id] === part.drafts[id]?.digest &&
        attempt.said[id] === part.said[id],
    )
  );
}

/**
 * Persists a new unconfirmed send attempt before dispatch. Returns false (leaving stored attempts
 * unchanged) when localStorage refuses the write so no command dispatches without durable recovery.
 */
export function recordSendAttempt(thread: string, attempt: PendingSendAttempt): boolean {
  const current = attemptsOf(thread);
  const rest = current.filter((existing) => existing.commandId !== attempt.commandId);
  const next = [...rest, attempt];
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(attemptsKey(thread), JSON.stringify(next));
    } catch {
      return false;
    }
  }
  attemptsByThread.set(thread, next);
  notify();
  return true;
}

/** Drops an attempt by `commandId` once `sent` is durable in storage or pre-commit rejection is proven. */
export function clearSendAttempt(thread: string, commandId: string) {
  const current = attemptsOf(thread);
  const rest = current.filter((existing) => existing.commandId !== commandId);
  if (rest.length === current.length) return;
  setAttempts(thread, rest);
}

/**
 * Drops persisted attempts once none of their `(id, digest)` items remain open and unpersisted in
 * storage (closed by Buddy, content digest changed, or durably stored in `sent`).
 */
export function pruneSendAttempts(
  thread: string,
  unresolvedOpenDigests: Readonly<Record<string, string>>,
) {
  const current = attemptsOf(thread);
  if (current.length === 0) return;
  const kept = current.filter((attempt) =>
    Object.entries(attempt.digests).some(([id, digest]) => unresolvedOpenDigests[id] === digest),
  );
  if (kept.length !== current.length) setAttempts(thread, kept);
}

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

/** Clears in-memory send caches without touching localStorage, simulating a browser page reload. */
export function __resetSendStateForTests(thread: string) {
  sending.delete(thread);
  notices.delete(thread);
  attemptsByThread.delete(thread);
  notify();
}
