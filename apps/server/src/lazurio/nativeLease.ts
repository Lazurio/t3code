/**
 * Lazurio overlay: encodes native lease id and optional fixed session TTL or absolute UTC expiry
 * in `auth_pairing_links.subject` (`lazurio-native-lease:<leaseId>[;ttl=<seconds>|;exp=<epochMs>]`)
 * so zero SQLite migrations are required; `EnvironmentAuth` strips `;ttl=` / `;exp=` into the clean
 * `auth_sessions.subject`. Also implements bounded in-place session extension for `t3 lazurio lease-extend`.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const NATIVE_LEASE_SUBJECT_PREFIX = "lazurio-native-lease:";
export const NATIVE_LEASE_MIN_SESSION_TTL_SECONDS = 1;
export const NATIVE_LEASE_MAX_SESSION_TTL_SECONDS = 24 * 60 * 60;
export const NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS = 24 * 60 * 60;
export const NATIVE_LEASE_MAX_EXTEND_SECONDS = 300;

// Upper bound for 4-digit UTC ISO timestamps (`9999-12-31T23:59:59.999Z`), keeping SQLite string
// ordering of `DateTimeUtcFromString` columns strictly monotonic.
const MAX_NATIVE_LEASE_EXPIRES_AT_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

const NATIVE_LEASE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const NATIVE_LEASE_SESSION_SUBJECT_RE = /^lazurio-native-lease:[A-Za-z0-9_-]{16,128}$/;
const NATIVE_LEASE_PAIRING_SUBJECT_RE =
  /^lazurio-native-lease:([A-Za-z0-9_-]{16,128})(?:;ttl=([1-9][0-9]{0,4})|;exp=([1-9][0-9]{0,14}))?$/;
const STRICT_UTC_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|\+00:00)$/;

export interface ParsedNativeLeasePairingSubject {
  readonly leaseId: string;
  readonly sessionSubject: string;
  readonly sessionTtlSeconds?: number;
  readonly sessionExpiresAtMs?: number;
}

export type NativeLeasePairingBound =
  | number
  | {
      readonly sessionTtlSeconds?: number;
      readonly sessionExpiresAtMs?: number;
    };

export class NativeLeaseExtendValidationError extends Schema.TaggedError<NativeLeaseExtendValidationError>()(
  "NativeLeaseExtendValidationError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface ExtendNativeLeaseSessionsResult {
  readonly leaseId: string;
  readonly expiresAt: DateTime.Utc;
  readonly matched: number;
  readonly extended: number;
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

function isValidNativeLeaseSessionExpiresAtMs(epochMs: number): boolean {
  return Number.isSafeInteger(epochMs) && epochMs >= 1 && epochMs <= MAX_NATIVE_LEASE_EXPIRES_AT_MS;
}

export function isValidNativeLeaseAbsoluteExpiry(
  expiresAtMs: number,
  nowMs: number,
  maxHorizonSeconds: number = NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS,
): boolean {
  return (
    isValidNativeLeaseSessionExpiresAtMs(expiresAtMs) &&
    Number.isSafeInteger(nowMs) &&
    expiresAtMs > nowMs &&
    expiresAtMs - nowMs <= maxHorizonSeconds * 1_000
  );
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * Strictly parses an RFC3339/ISO-8601 UTC timestamp (`Z` or `+00:00`), rejecting calendar
 * rollovers, leap seconds, and non-UTC offsets; sub-millisecond fractions truncate toward zero.
 */
export function parseStrictUtcIsoTimestampMs(raw: string): number | null {
  const match = STRICT_UTC_ISO_RE.exec(raw);
  if (!match) return null;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  const second = Number.parseInt(match[6]!, 10);
  const fraction = match[7];
  const millis =
    fraction === undefined ? 0 : Number.parseInt(fraction.slice(0, 3).padEnd(3, "0"), 10);
  if (
    year < 1970 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  if (!Number.isSafeInteger(epochMs)) return null;
  const dt = DateTime.make(epochMs);
  if (Option.isNone(dt)) return null;
  const parts = DateTime.toPartsUtc(dt.value);
  if (
    parts.year !== year ||
    parts.month !== month ||
    parts.day !== day ||
    parts.hour !== hour ||
    parts.minute !== minute ||
    parts.second !== second ||
    parts.millisecond !== millis
  ) {
    return null;
  }
  return epochMs;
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

function formatNativeLeaseSessionSubject(leaseId: string): string {
  if (!isValidNativeLeaseId(leaseId)) {
    throw new RangeError(
      "Invalid native lease id: expected 16 to 128 characters matching [A-Za-z0-9_-].",
    );
  }
  return `${NATIVE_LEASE_SUBJECT_PREFIX}${leaseId}`;
}

export function formatNativeLeasePairingSubject(
  leaseId: string,
  bound?: NativeLeasePairingBound,
): string {
  const sessionSubject = formatNativeLeaseSessionSubject(leaseId);
  if (bound === undefined) {
    return sessionSubject;
  }
  const sessionTtlSeconds = typeof bound === "number" ? bound : bound.sessionTtlSeconds;
  const sessionExpiresAtMs = typeof bound === "number" ? undefined : bound.sessionExpiresAtMs;
  if (sessionTtlSeconds !== undefined && sessionExpiresAtMs !== undefined) {
    throw new RangeError(
      "Invalid native lease pairing bound: sessionTtlSeconds and sessionExpiresAtMs are mutually exclusive.",
    );
  }
  if (sessionTtlSeconds !== undefined) {
    if (!isValidNativeLeaseSessionTtlSeconds(sessionTtlSeconds)) {
      throw new RangeError(
        `Invalid native lease session TTL: expected integer seconds in ${NATIVE_LEASE_MIN_SESSION_TTL_SECONDS}..${NATIVE_LEASE_MAX_SESSION_TTL_SECONDS}.`,
      );
    }
    return `${sessionSubject};ttl=${sessionTtlSeconds}`;
  }
  if (sessionExpiresAtMs !== undefined) {
    if (!isValidNativeLeaseSessionExpiresAtMs(sessionExpiresAtMs)) {
      throw new RangeError(
        `Invalid native lease session expiry: expected UTC epoch milliseconds in 1..${MAX_NATIVE_LEASE_EXPIRES_AT_MS}.`,
      );
    }
    return `${sessionSubject};exp=${sessionExpiresAtMs}`;
  }
  return sessionSubject;
}

export function parseNativeLeasePairingSubject(
  subject: string,
): ParsedNativeLeasePairingSubject | null {
  const match = NATIVE_LEASE_PAIRING_SUBJECT_RE.exec(subject);
  if (!match) return null;
  const leaseId = match[1];
  const ttlRaw = match[2];
  const expRaw = match[3];
  if (leaseId === undefined) return null;
  const sessionSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${leaseId}`;
  if (ttlRaw !== undefined) {
    const sessionTtlSeconds = Number.parseInt(ttlRaw, 10);
    if (!isValidNativeLeaseSessionTtlSeconds(sessionTtlSeconds)) {
      return null;
    }
    return { leaseId, sessionSubject, sessionTtlSeconds };
  }
  if (expRaw !== undefined) {
    const sessionExpiresAtMs = Number.parseInt(expRaw, 10);
    if (!isValidNativeLeaseSessionExpiresAtMs(sessionExpiresAtMs)) {
      return null;
    }
    return { leaseId, sessionSubject, sessionExpiresAtMs };
  }
  return { leaseId, sessionSubject };
}

export function isNativeLeaseSessionSubject(subject: string): boolean {
  return NATIVE_LEASE_SESSION_SUBJECT_RE.test(subject);
}

/**
 * Advances live `auth_sessions.expires_at` for `leaseId` up to 300s ahead of `now`, checking
 * liveness at SQLite UPDATE time against `MAX(writeNowMs, unixepoch('now', 'subsec') * 1000.0)`.
 */
export const extendNativeLeaseSessions = Effect.fn("nativeLease.extendNativeLeaseSessions")(
  function* (input: { readonly leaseId: string; readonly expiresAt: DateTime.Utc }) {
    if (!isValidNativeLeaseId(input.leaseId)) {
      return yield* new NativeLeaseExtendValidationError({
        detail: "--lease-id must be 16 to 128 characters matching [A-Za-z0-9_-].",
      });
    }
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const targetMs = DateTime.toEpochMillis(input.expiresAt);
    if (targetMs <= nowMs) {
      return yield* new NativeLeaseExtendValidationError({
        detail: "--expires-at must be in the future.",
      });
    }
    if (!isValidNativeLeaseAbsoluteExpiry(targetMs, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS)) {
      return yield* new NativeLeaseExtendValidationError({
        detail: `--expires-at must be within ${NATIVE_LEASE_MAX_EXTEND_SECONDS}s of now.`,
      });
    }
    const sql = yield* SqlClient.SqlClient;
    const targetSubject = formatNativeLeaseSessionSubject(input.leaseId);
    const targetIso = DateTime.formatIso(input.expiresAt);

    // Execute the UPDATE first against SQLite's own execution-time UTC wall clock
    // (`unixepoch('now', 'subsec') * 1000.0`), clamped upward by `writeNowMs` with zero separate
    // JS wall-clock sample so any pause after sampling `writeNow` fails closed.
    const counts = yield* sql.withTransaction(
      Effect.gen(function* () {
        const writeNow = yield* DateTime.now;
        const writeNowMs = DateTime.toEpochMillis(writeNow);
        if (writeNowMs >= targetMs) {
          return { matched: 0, extended: 0 };
        }
        const updatedRows = yield* sql<{ readonly sessionId: string }>`
          UPDATE auth_sessions
          SET expires_at = ${targetIso}
          WHERE subject = ${targetSubject}
            AND revoked_at IS NULL
            AND unixepoch(expires_at, 'subsec') * 1000.0
              > MAX(${writeNowMs}, unixepoch('now', 'subsec') * 1000.0)
            AND MAX(${writeNowMs}, unixepoch('now', 'subsec') * 1000.0) < ${targetMs}
            AND unixepoch(expires_at, 'subsec') * 1000.0 < ${targetMs}
          RETURNING session_id AS "sessionId"
        `;
        const liveRows = yield* sql<{ readonly sessionId: string }>`
          SELECT session_id AS "sessionId"
          FROM auth_sessions
          WHERE subject = ${targetSubject}
            AND revoked_at IS NULL
            AND unixepoch(expires_at, 'subsec') * 1000.0
              > MAX(${writeNowMs}, unixepoch('now', 'subsec') * 1000.0)
        `;
        const matchedIds = new Set<string>();
        for (const row of updatedRows) {
          matchedIds.add(row.sessionId);
        }
        for (const row of liveRows) {
          matchedIds.add(row.sessionId);
        }
        return { matched: matchedIds.size, extended: updatedRows.length };
      }),
    );

    return {
      leaseId: input.leaseId,
      expiresAt: input.expiresAt,
      matched: counts.matched,
      extended: counts.extended,
    } satisfies ExtendNativeLeaseSessionsResult;
  },
);

// Effect logs callback defects and continues. A response requires positive evidence
// that the outer transaction committed and all of our publications completed.
const publication = Context.Reference<{ failed: boolean } | undefined>(
  "lazurio/NativeLeasePublication",
  {
    defaultValue: () => undefined,
  },
);

const refused = () =>
  new NativeLeaseExtendValidationError({ detail: "Native lease confirmation unavailable." });

export const publishAfterCommit = Effect.fn("nativeLease.publishAfterCommit")(function* (
  sql: SqlClient.SqlClient,
  publish: Effect.Effect<void>,
) {
  if (Option.isNone(yield* Effect.serviceOption(sql.transactionService))) return yield* publish;
  const receipt = yield* publication;
  yield* sql.afterCommit(
    receipt === undefined
      ? publish
      : Effect.gen(function* () {
          if (receipt.failed) return;
          const result = yield* Effect.exit(publish);
          if (result._tag === "Failure") receipt.failed = true;
        }),
  );
});

export const commitNativeLease = Effect.fn("nativeLease.commitNativeLease")(function* <A, E, R>(
  sql: SqlClient.SqlClient,
  write: Effect.Effect<A, E, R>,
) {
  // A savepoint cannot prove durability. Always acquire the writer with a
  // fresh BEGIN, even after an uncertain COMMIT left it in a transaction.
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* refused();
  const receipt = { failed: false, committed: false };
  const result = yield* sql.withTransaction(
    write.pipe(
      Effect.tap(() =>
        sql.afterCommit(
          Effect.sync(() => {
            receipt.committed = true;
          }),
        ),
      ),
      Effect.provideService(publication, receipt),
    ),
  );
  if (!receipt.committed || receipt.failed) return yield* refused();
  return result;
});
