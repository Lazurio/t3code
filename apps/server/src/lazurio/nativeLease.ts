/**
 * Lazurio overlay: encodes native lease id and optional fixed session TTL in `auth_pairing_links.subject`
 * (`lazurio-native-lease:<leaseId>[;ttl=<seconds>]`) so zero SQLite migrations are required; `EnvironmentAuth`
 * strips `;ttl=` into the clean `auth_sessions.subject`.
 */
import * as Duration from "effect/Duration";

export const NATIVE_LEASE_SUBJECT_PREFIX = "lazurio-native-lease:";
export const NATIVE_LEASE_MIN_SESSION_TTL_SECONDS = 1;
export const NATIVE_LEASE_MAX_SESSION_TTL_SECONDS = 24 * 60 * 60;

const NATIVE_LEASE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const NATIVE_LEASE_SESSION_SUBJECT_RE = /^lazurio-native-lease:[A-Za-z0-9_-]{16,128}$/;
const NATIVE_LEASE_PAIRING_SUBJECT_RE =
  /^lazurio-native-lease:([A-Za-z0-9_-]{16,128})(?:;ttl=([1-9][0-9]{0,4}))?$/;

export interface ParsedNativeLeasePairingSubject {
  readonly leaseId: string;
  readonly sessionSubject: string;
  readonly sessionTtlSeconds?: number;
}

export function isValidNativeLeaseId(leaseId: string): boolean {
  return NATIVE_LEASE_ID_RE.test(leaseId);
}

export function isValidNativeLeaseSessionTtlSeconds(seconds: number): boolean {
  return (
    Number.isSafeInteger(seconds) &&
    seconds >= NATIVE_LEASE_MIN_SESSION_TTL_SECONDS &&
    seconds <= NATIVE_LEASE_MAX_SESSION_TTL_SECONDS
  );
}

export function nativeLeaseSessionTtlSecondsFromDuration(
  duration: Duration.Duration,
): number | null {
  const millis = Duration.toMillis(duration);
  if (!Number.isFinite(millis) || !Number.isSafeInteger(millis) || millis % 1_000 !== 0) {
    return null;
  }
  const seconds = millis / 1_000;
  return isValidNativeLeaseSessionTtlSeconds(seconds) ? seconds : null;
}

export function formatNativeLeasePairingSubject(
  leaseId: string,
  sessionTtlSeconds?: number,
): string {
  if (!isValidNativeLeaseId(leaseId)) {
    throw new RangeError(
      "Invalid native lease id: expected 16 to 128 characters matching [A-Za-z0-9_-].",
    );
  }
  if (sessionTtlSeconds === undefined) {
    return `${NATIVE_LEASE_SUBJECT_PREFIX}${leaseId}`;
  }
  if (!isValidNativeLeaseSessionTtlSeconds(sessionTtlSeconds)) {
    throw new RangeError(
      `Invalid native lease session TTL: expected integer seconds in ${NATIVE_LEASE_MIN_SESSION_TTL_SECONDS}..${NATIVE_LEASE_MAX_SESSION_TTL_SECONDS}.`,
    );
  }
  return `${NATIVE_LEASE_SUBJECT_PREFIX}${leaseId};ttl=${sessionTtlSeconds}`;
}

export function parseNativeLeasePairingSubject(
  subject: string,
): ParsedNativeLeasePairingSubject | null {
  const match = NATIVE_LEASE_PAIRING_SUBJECT_RE.exec(subject);
  if (!match) return null;
  const leaseId = match[1];
  const ttlRaw = match[2];
  if (leaseId === undefined) return null;
  const sessionSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${leaseId}`;
  if (ttlRaw === undefined) {
    return { leaseId, sessionSubject };
  }
  const sessionTtlSeconds = Number.parseInt(ttlRaw, 10);
  if (!isValidNativeLeaseSessionTtlSeconds(sessionTtlSeconds)) {
    return null;
  }
  return { leaseId, sessionSubject, sessionTtlSeconds };
}

export function isNativeLeaseSessionSubject(subject: string): boolean {
  return NATIVE_LEASE_SESSION_SUBJECT_RE.test(subject);
}
