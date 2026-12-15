/**
 * Lazurio overlay (plan LZD-0051, C7): one send of the Control Plane form at a time per thread,
 * plus its live progress and last outcome held outside the form, so switching tabs or reopening
 * the panel mid-send or after partial delivery keeps the lock, counts and unsent state intact.
 */
export interface SendProgress {
  readonly sentMessages: number;
  readonly totalMessages: number;
  readonly sentAnswers: number;
  readonly totalAnswers: number;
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
