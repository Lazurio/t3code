// @effect-diagnostics-next-line nodeBuiltinImport:off - synchronous SHA-256 for the canonical native response.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Linux NSS resolves dynamic service identities.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - socket provenance needs lstat with bigint inode numbers.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - local HTTP over a fixed Unix domain socket.
import * as NodeHttp from "node:http";
import * as NodeUtil from "node:util";
import { PAIRING_CODE_LENGTH } from "@t3tools/contracts";
/**
 * Lazurio overlay: encodes native lease id and optional fixed session TTL or absolute UTC expiry
 * in `auth_pairing_links.subject` (`lazurio-native-lease:<leaseId>[;ttl=<seconds>|;exp=<epochMs>]`)
 * without changing upstream tables; `EnvironmentAuth` strips `;ttl=` / `;exp=` into the clean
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

// The v1 helper accepts whole seconds or exactly three fractional digits.
// Reject other forms before the legacy parser can truncate a different instant.
export function parseNativeLeaseV1TimestampMs(raw: string): number | null {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(raw)
    ? parseStrictUtcIsoTimestampMs(raw)
    : null;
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
  function* (input: {
    readonly leaseId: string;
    readonly expiresAt: DateTime.Utc;
    readonly installation?: string;
  }) {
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

    // Check SQLite's clock in the UPDATE as well, so a pause after sampling writeNow fails closed.
    const counts = yield* commitNativeLease(
      sql,
      Effect.gen(function* () {
        const row = (yield* hasNativeStore(sql))
          ? yield* bindingFor(sql, input.leaseId)
          : undefined;
        if (!row && (input.installation !== undefined || (yield* hasBoundCode(sql, input.leaseId))))
          return yield* refused();
        if (row) {
          if (!input.installation || !row.session_id || !row.current_key) return yield* refused();
          const checked = yield* validateNativeSession(
            sql,
            input.installation,
            input.leaseId,
            row.session_id,
            row.current_key,
            true,
          );
          if (!checked || targetMs > checked.lease.limit) return yield* refused();
        }
        const bound = row?.session_id ?? null;
        const writeNow = yield* DateTime.now;
        const writeNowMs = DateTime.toEpochMillis(writeNow);
        if (writeNowMs >= targetMs) {
          if (row) return yield* refused();
          return { matched: 0, extended: 0 };
        }
        const updatedRows = yield* sql<{ readonly sessionId: string }>`
          UPDATE auth_sessions
          SET expires_at = ${targetIso}
          WHERE subject = ${targetSubject}
            AND (${bound} IS NULL OR session_id=${bound})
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
            AND (${bound} IS NULL OR session_id=${bound})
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
        if (
          row &&
          (!row.current_key ||
            !matchedIds.has(row.session_id ?? "") ||
            !input.installation ||
            (yield* checkActive(row, input.installation, row.current_key)).limit < targetMs ||
            (yield* DateTime.now).epochMilliseconds >= targetMs)
        )
          return yield* refused();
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
const publication = Context.Reference<{ scheduled: number; completed: number } | undefined>(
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
  if (!receipt) return yield* sql.afterCommit(publish);
  const position = receipt.scheduled++;
  yield* sql.afterCommit(
    Effect.gen(function* () {
      // A missing or defective callback also blocks later publications.
      if (receipt.completed !== position) return;
      if ((yield* Effect.exit(publish))._tag === "Success") receipt.completed++;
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
  const receipt = { scheduled: 0, completed: 0, committed: false };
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
  if (!receipt.committed || receipt.completed !== receipt.scheduled) return yield* refused();
  return result;
});

export const nativeHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("base64url");
const uuid = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/));
const digest = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/));
const snapshot = Schema.Struct({
  active: Schema.Literal(true),
  leaseId: Schema.String,
  username: Schema.NullOr(Schema.String),
  subject: uuid,
  organization: Schema.NullOr(
    Schema.Union([uuid, Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/))]),
  ),
  grant: Schema.Literals(["assignee", "service", "team-member"]),
  hosting: Schema.NonEmptyString,
  origin: Schema.NonEmptyString,
  proofKeyThumbprint: digest,
  pairingAttemptHash: digest,
  authorization_duration: Schema.NullOr(Schema.String),
  authorization_duration_continuity: Schema.Literals([
    "proven",
    "unverified_github_only",
    "unverified_legacy_personal",
    "unverified_legacy_issuer",
  ]),
  expiresAt: Schema.String,
  sessionExpiresAt: Schema.String,
  state: Schema.Literals(["minting", "active"]),
});
const decodeSnapshot = Schema.decodeUnknownOption(snapshot, { onExcessProperty: "error" });
export function decodeNativeLease(raw: unknown, id: string, state: "minting" | "active") {
  const value = decodeSnapshot(raw);
  if (Option.isNone(value)) throw refused();
  const lease = value.value;
  const {
    authorization_duration: d,
    authorization_duration_continuity: c,
    organization: org,
    grant,
  } = lease;
  const origin = URL.parse(lease.origin);
  const limit = parseNativeLeaseV1TimestampMs(lease.expiresAt);
  const end = parseNativeLeaseV1TimestampMs(lease.sessionExpiresAt);
  if (
    !isValidNativeLeaseId(id) ||
    lease.leaseId !== id ||
    lease.state !== state ||
    !origin ||
    origin.protocol !== "https:" ||
    origin.origin !== lease.origin ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(lease.hosting) ||
    !/^t3code(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/.test(origin.host) ||
    limit === null ||
    end === null ||
    limit > end ||
    (c === "proven"
      ? !d?.startsWith("v1:") ||
        !Schema.is(digest)(d.slice(3)) ||
        ((grant !== "assignee" || org !== null) && !Schema.is(uuid)(org))
      : d !== null) ||
    (c === "unverified_github_only" && grant !== "team-member") ||
    (c === "unverified_legacy_personal" && (grant !== "assignee" || org !== null))
  )
    throw refused();
  return { ...lease, limit, end };
}
type NativeLease = ReturnType<typeof decodeNativeLease>;
const decision = (lease: NativeLease) => [
  lease.pairingAttemptHash,
  lease.proofKeyThumbprint,
  lease.hosting,
  lease.origin,
  lease.subject,
  lease.organization,
  lease.grant,
  lease.authorization_duration_continuity,
  lease.authorization_duration,
];

export function nativeConfirmation(
  lease: NativeLease,
  installation: string,
  codeEnd: number,
  credential: string,
  token: string,
  seconds: number,
) {
  if (
    !installation ||
    !credential ||
    !token ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    !Number.isSafeInteger(codeEnd) ||
    codeEnd <= 0 ||
    codeEnd > lease.limit
  )
    throw refused();
  return (
    "v2." +
    nativeHash(
      JSON.stringify([
        "lazurio.native-chat.exchange.v2",
        ...decision(lease),
        codeEnd,
        lease.limit,
        lease.end,
        nativeHash(credential),
        nativeHash(token),
        seconds,
        installation,
      ]),
    )
  );
}

// The server owns schema setup. A CLI opening an old database cannot silently
// migrate a running server or infer authorization from a legacy subject.
export const initializeNativeLeases = Effect.fn("nativeLease.initialize")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS lazurio_native_leases (
    lease_id TEXT PRIMARY KEY NOT NULL, pairing_id TEXT NOT NULL UNIQUE,
    attempt TEXT NOT NULL UNIQUE, installation TEXT NOT NULL, decision TEXT NOT NULL,
    code_end INTEGER NOT NULL, original_limit INTEGER NOT NULL, session_end INTEGER NOT NULL,
    session_id TEXT UNIQUE, current_key TEXT UNIQUE,
    CHECK(code_end <= original_limit AND original_limit <= session_end)
  )`;
});

const fingerprint = (lease: NativeLease) => nativeHash(JSON.stringify(decision(lease)));

export const storeNativeLease = Effect.fn("nativeLease.store")(function* (
  sql: SqlClient.SqlClient,
  lease: NativeLease,
  installation: string,
  pairingId: string,
  expiresAt: number,
) {
  const end = Math.min(expiresAt, lease.limit);
  if (!installation || !pairingId || end <= (yield* DateTime.now).epochMilliseconds)
    return yield* refused();
  // Retain a withdrawn winner until its hard deadline so an older writer
  // cannot use cleanup as proof that no successor was ever installed.
  yield* sql`DELETE FROM lazurio_native_leases WHERE session_end <= unixepoch('now','subsec')*1000`;
  const written = yield* sql`INSERT INTO lazurio_native_leases
    (lease_id,pairing_id,attempt,installation,decision,code_end,original_limit,session_end)
    SELECT ${lease.leaseId},${pairingId},${lease.pairingAttemptHash},${installation},${fingerprint(lease)},${end},${lease.limit},${lease.end}
    WHERE unixepoch('now','subsec')*1000 < ${end}
    RETURNING pairing_id`;
  if (written.length !== 1) return yield* refused();
});

interface Binding {
  readonly lease_id: string;
  readonly pairing_id: string;
  readonly installation: string;
  readonly decision: string;
  readonly code_end: number;
  readonly original_limit: number;
  readonly session_end: number;
  readonly session_id: string | null;
  readonly current_key: string | null;
}
const bindingFor = Effect.fn("nativeLease.bindingFor")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  return (yield* sql<Binding>`SELECT lease_id, pairing_id, installation, decision, code_end, original_limit, session_end, session_id, current_key FROM lazurio_native_leases WHERE lease_id=${id}`)[0];
});
export const nativePredecessor = Effect.fn("nativeLease.predecessor")(function* (
  sql: SqlClient.SqlClient,
  key: string,
) {
  return (
    (yield* sql<{
      session_id: string;
    }>`SELECT session_id FROM lazurio_native_leases WHERE current_key=${key}`)[0]?.session_id ??
    null
  );
});

export const takeNativeLease = Effect.fn("nativeLease.take")(function* (
  sql: SqlClient.SqlClient,
  lease: NativeLease,
  installation: string,
  sessionId: string,
  expected: string | null,
  pairingId: string,
) {
  const key = lease.proofKeyThumbprint;
  if (expected !== null) {
    const displaced = yield* sql`UPDATE lazurio_native_leases SET current_key=NULL
      WHERE current_key=${key} AND session_id=${expected} RETURNING pairing_id`;
    if (displaced.length !== 1) return yield* refused();
  }
  const claimed =
    yield* sql`UPDATE lazurio_native_leases SET session_id=${sessionId}, current_key=${key}
    WHERE lease_id=${lease.leaseId} AND pairing_id=${pairingId} AND installation=${installation} AND decision=${fingerprint(lease)}
      AND session_id IS NULL AND session_end=${lease.end} AND original_limit<=${lease.limit}
      AND code_end > MAX(${(yield* DateTime.now).epochMilliseconds},unixepoch('now','subsec')*1000)
      AND NOT EXISTS (SELECT 1 FROM lazurio_native_leases WHERE current_key=${key})
    RETURNING pairing_id`;
  if (claimed.length !== 1) return yield* refused();
});

const directory = "/run/lazurio-agent-entry-check";
const endpoint = directory + "/lease.sock";
const lookup = NodeUtil.promisify(NodeChildProcess.execFile);
async function nss(kind: "passwd" | "group", name: string) {
  const { stdout } = await lookup("/usr/bin/getent", [kind, name], {
    env: { LC_ALL: "C" },
    timeout: 1200,
    maxBuffer: 16384,
  });
  const fields = stdout.trimEnd().split(":");
  if (fields[0] !== name || stdout.trimEnd().includes("\n")) throw refused();
  return fields;
}
async function provenance() {
  const [user, group] = await Promise.all([
    nss("passwd", "lazurio-agent-entry-helper"),
    nss("group", "lazurio-agent-entry"),
  ]);
  const uid = Number(user[2]),
    primary = Number(user[3]),
    gid = Number(group[2]);
  if (
    ![uid, primary, gid].every((x) => Number.isSafeInteger(x) && x > 0) ||
    !process.getuid ||
    uid === process.getuid()
  )
    throw refused();
  for (const name of ["/", "/run"]) {
    const stat = await NodeFSP.lstat(name);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) throw refused();
  }
  const dir = await NodeFSP.lstat(directory);
  if (!dir.isDirectory() || dir.uid !== 0 || dir.gid !== gid || (dir.mode & 0o7777) !== 0o2775)
    throw refused();
  const socket = await NodeFSP.lstat(endpoint, { bigint: true });
  if (!socket.isSocket() || socket.uid !== BigInt(uid) || socket.gid !== BigInt(gid))
    throw refused();
  return [uid, primary, gid, socket.dev, socket.ino].join(":");
}
function readSocket(id: string, active: boolean, signal: AbortSignal) {
  return new Promise<unknown>((resolve, reject) => {
    const req = NodeHttp.get(
      {
        socketPath: endpoint,
        path: "/native-chat/lease/" + id + (active ? "?require=active" : ""),
        agent: false,
        headers: { "X-Lazurio-Authorization-Duration": "v1" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(refused());
          return;
        }
        let data = "";
        res.setEncoding("utf8");
        res.on("error", reject);
        res.on("data", (chunk: string) => {
          data += chunk;
          if (data.length > 16384) res.destroy(refused());
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(refused());
          }
        });
      },
    );
    req.on("error", reject);
  });
}
export async function verifiedNativeRead(
  read: () => Promise<unknown>,
  identify: () => Promise<string>,
) {
  const before = await identify();
  const result = await read();
  if (before !== (await identify())) throw refused();
  return result;
}

export const NativeLeaseReader = Context.Reference<
  (id: string, active: boolean, signal: AbortSignal) => Promise<unknown>
>("lazurio/NativeLeaseReader", {
  defaultValue: () => (id, active, signal) =>
    verifiedNativeRead(() => readSocket(id, active, signal), provenance),
});
const liveLease = Effect.fn("nativeLease.live")(function* (
  id: string,
  state: "minting" | "active",
) {
  if (!isValidNativeLeaseId(id)) return yield* refused();
  const read = yield* NativeLeaseReader;
  const lease = yield* Effect.tryPromise({
    try: async (signal) => decodeNativeLease(await read(id, state === "active", signal), id, state),
    catch: refused,
  });
  const now = (yield* DateTime.now).epochMilliseconds;
  if (
    !isValidNativeLeaseAbsoluteExpiry(lease.limit, now, 240) ||
    !isValidNativeLeaseAbsoluteExpiry(lease.end, now, 28800)
  )
    return yield* refused();
  return lease;
});

const hasNativeStore = Effect.fn("nativeLease.hasStore")(function* (sql: SqlClient.SqlClient) {
  return (
    (yield* sql`SELECT 1 FROM sqlite_schema WHERE name='lazurio_native_leases' AND type='table'`)
      .length === 1
  );
});

// A key-bound native code remains evidence of opt-in even when a binding
// was lost. Never silently recreate it from an otherwise valid helper reply.
const hasBoundCode = Effect.fn("nativeLease.hasBoundCode")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  const prefix = formatNativeLeaseSessionSubject(id) + ";";
  return (
    (yield* sql`SELECT 1 FROM auth_pairing_links WHERE proof_key_thumbprint IS NOT NULL AND
    substr(subject,1,${prefix.length})=${prefix} LIMIT 1`).length > 0
  );
});

export const issueNativeLease = Effect.fn("nativeLease.issue")(function* <
  A extends { id: string; expiresAt: DateTime.DateTime },
  E,
>(
  sql: SqlClient.SqlClient,
  installation: string | undefined,
  parsed: ParsedNativeLeasePairingSubject,
  optIn: boolean,
  mint: (key?: string) => Effect.Effect<A, E>,
) {
  const id = parsed.leaseId;
  return yield* commitNativeLease(
    sql,
    Effect.gen(function* () {
      const available = yield* hasNativeStore(sql);
      if ((available && (yield* bindingFor(sql, id))) || (yield* hasBoundCode(sql, id)))
        return yield* refused();
      if (!optIn) return yield* mint();
      if (!available || !installation || !parsed.sessionExpiresAtMs) return yield* refused();
      const prefix = parsed.sessionSubject + ";";
      if (
        (yield* sql`SELECT 1 FROM auth_pairing_links WHERE subject=${parsed.sessionSubject} OR substr(subject,1,${prefix.length})=${prefix}
       UNION ALL SELECT 1 FROM auth_sessions WHERE subject=${parsed.sessionSubject} LIMIT 1`).length
      )
        return yield* refused();
      const lease = yield* liveLease(id, "minting");
      if (lease.limit !== parsed.sessionExpiresAtMs) return yield* refused();
      const code = yield* mint(lease.proofKeyThumbprint);
      yield* storeNativeLease(sql, lease, installation, code.id, code.expiresAt.epochMilliseconds);
      const latest = yield* liveLease(id, "minting");
      if (
        fingerprint(latest) !== fingerprint(lease) ||
        latest.limit !== lease.limit ||
        latest.end !== lease.end
      )
        return yield* refused();
      return code;
    }),
  );
});

const checkActive = Effect.fn("nativeLease.checkActive")(function* (
  row: Binding,
  installation: string,
  key: string,
) {
  const live = yield* liveLease(row.lease_id, "active");
  if (
    installation !== row.installation ||
    live.proofKeyThumbprint !== key ||
    live.end !== row.session_end ||
    live.limit < row.original_limit ||
    fingerprint(live) !== row.decision
  )
    return yield* refused();
  return live;
});

export const prepareNativeExchange = Effect.fn("nativeLease.prepareExchange")(function* (
  sql: SqlClient.SqlClient,
  installation: string | undefined,
  credential: string,
  key: string,
) {
  // Upstream accepts grouped or lower-case codes. Detect those before spending
  // a bound code, since the confirmation covers the exact bytes issued.
  const compact = credential.replace(/[\s-]/g, "");
  if (compact.length !== PAIRING_CODE_LENGTH) return undefined;
  const [link] = yield* sql<{
    id: string;
    subject: string;
    proof_key_thumbprint: string;
  }>`SELECT id,subject,proof_key_thumbprint FROM auth_pairing_links
    WHERE credential=${compact.toUpperCase()} AND proof_key_thumbprint IS NOT NULL AND consumed_at IS NULL AND revoked_at IS NULL`;
  const parsed = link && parseNativeLeasePairingSubject(link.subject);
  if (!parsed) return undefined;
  if (!installation || credential !== compact.toUpperCase() || key !== link.proof_key_thumbprint)
    return yield* refused();
  const row = yield* bindingFor(sql, parsed.leaseId);
  if (
    !row ||
    row.pairing_id !== link.id ||
    row.session_id !== null ||
    row.original_limit !== parsed.sessionExpiresAtMs ||
    row.code_end <= (yield* DateTime.now).epochMilliseconds
  )
    return yield* refused();
  const expected = yield* nativePredecessor(sql, key);
  yield* checkActive(row, installation, key);
  return { row, expected, key, installation };
});

type Exchange = NonNullable<Effect.Success<ReturnType<typeof prepareNativeExchange>>>;
export const bindNativeExchange = Effect.fn("nativeLease.bindExchange")(function* (
  sql: SqlClient.SqlClient,
  input: Exchange,
  sessionId: string,
) {
  const { row, expected, key, installation } = input;
  const live = yield* checkActive(row, installation, key);
  yield* takeNativeLease(sql, live, installation, sessionId, expected, row.pairing_id);
});

export const validateNativeSession = Effect.fn("nativeLease.validateSession")(function* (
  sql: SqlClient.SqlClient,
  installation: string,
  id: string,
  sessionId: string,
  key: string,
  required = false,
) {
  const row = (yield* hasNativeStore(sql)) ? yield* bindingFor(sql, id) : undefined;
  if (!row) {
    if (required || (yield* hasBoundCode(sql, id))) return yield* refused();
    return undefined;
  }
  if (row.session_id !== sessionId || row.current_key !== key) return yield* refused();
  const lease = yield* checkActive(row, installation, key);
  const [valid] =
    yield* sql`SELECT 1 FROM auth_sessions s JOIN lazurio_native_leases b ON b.session_id=s.session_id
    WHERE s.session_id=${sessionId} AND s.revoked_at IS NULL AND s.proof_key_thumbprint=${key}
      AND s.subject=${formatNativeLeaseSessionSubject(id)} AND b.current_key=${key} AND b.pairing_id=${row.pairing_id}
      AND unixepoch(s.expires_at,'subsec')*1000 > MAX(${(yield* DateTime.now).epochMilliseconds},unixepoch('now','subsec')*1000)
      AND s.expires_at <= ${DateTime.formatIso(Option.getOrThrow(DateTime.make(lease.limit)))}`;
  if (!valid) return yield* refused();
  return { lease, row };
});
