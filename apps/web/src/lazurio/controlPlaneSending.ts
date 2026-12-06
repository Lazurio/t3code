/**
 * Lazurio overlay (plan LZD-0051, C7): one send of the Control Plane form at a time per thread,
 * held outside the form, so switching the panel's tab or reopening the form mid-send cannot send
 * the same answers twice.
 */
const sending = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

/** Starts the thread's send; false while one is already running. */
export function beginSend(thread: string): boolean {
  if (sending.has(thread)) return false;
  sending.add(thread);
  notify();
  return true;
}

export function endSend(thread: string) {
  if (sending.delete(thread)) notify();
}

export const isSending = (thread: string): boolean => sending.has(thread);

export function subscribeSending(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
