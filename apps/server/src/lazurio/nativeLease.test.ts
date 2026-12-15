// @effect-diagnostics-next-line nodeBuiltinImport:off - spawns a separate OS process to hold a competing SQLite write lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type ManagedPolicyDocument } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS,
  NATIVE_LEASE_MAX_EXTEND_SECONDS,
  NATIVE_LEASE_MAX_SESSION_TTL_SECONDS,
  NATIVE_LEASE_MIN_SESSION_TTL_SECONDS,
  NATIVE_LEASE_SUBJECT_PREFIX,
  commitNativeLease,
  publishAfterCommit,
  extendNativeLeaseSessions,
  formatNativeLeasePairingSubject,
  isNativeLeaseSessionSubject,
  isValidNativeLeaseAbsoluteExpiry,
  isValidNativeLeaseId,
  isValidNativeLeaseSessionTtlSeconds,
  nativeLeaseSessionTtlSecondsFromDuration,
  parseNativeLeasePairingSubject,
  parseStrictUtcIsoTimestampMs,
} from "./nativeLease.ts";

const VALID_LEASE_ID = "lease_0123456789abcdef_ABCDEF-9876543210";
const OTHER_LEASE_ID = "lease_fedcba9876543210_FEDCBA-0123456789";

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Lazurio App",
  ipAddress: "127.0.0.1",
};

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-native-lease-test-" })));

const layerEnvironmentAuth = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  policy?: ManagedPolicyDocument,
) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(layerServerConfig(overrides)),
  );

describe("nativeLease subject and TTL helpers", () => {
  it("validates lease ids strictly against [A-Za-z0-9_-]{16,128}", () => {
    expect(isValidNativeLeaseId("a".repeat(16))).toBe(true);
    expect(isValidNativeLeaseId("Z".repeat(128))).toBe(true);
    expect(isValidNativeLeaseId(VALID_LEASE_ID)).toBe(true);

    for (const invalid of [
      "",
      "a".repeat(15),
      "a".repeat(129),
      "valid_prefix_1234:colon",
      "valid_prefix_1234;ttl=60",
      "valid_prefix_1234/slash",
      "valid_prefix_1234.dot",
      "valid_prefix_1234 space",
    ]) {
      expect(isValidNativeLeaseId(invalid)).toBe(false);
    }
  });

  it("validates session TTL seconds and whole-second durations from 1s to 24h", () => {
    expect(isValidNativeLeaseSessionTtlSeconds(NATIVE_LEASE_MIN_SESSION_TTL_SECONDS)).toBe(true);
    expect(isValidNativeLeaseSessionTtlSeconds(28_800)).toBe(true);
    expect(isValidNativeLeaseSessionTtlSeconds(NATIVE_LEASE_MAX_SESSION_TTL_SECONDS)).toBe(true);
    for (const invalid of [0, -1, 1.5, 86_401, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isValidNativeLeaseSessionTtlSeconds(invalid)).toBe(false);
    }

    expect(nativeLeaseSessionTtlSecondsFromDuration(Duration.seconds(1))).toBe(1);
    expect(nativeLeaseSessionTtlSecondsFromDuration(Duration.millis(1_000))).toBe(1);
    expect(nativeLeaseSessionTtlSecondsFromDuration(Duration.hours(8))).toBe(28_800);
    expect(nativeLeaseSessionTtlSecondsFromDuration(Duration.hours(24))).toBe(86_400);

    for (const invalid of [
      Duration.zero,
      Duration.millis(500),
      Duration.millis(1_500),
      Duration.seconds(86_401),
      Duration.hours(25),
      Duration.days(2),
      Duration.infinity,
    ]) {
      expect(nativeLeaseSessionTtlSecondsFromDuration(invalid)).toBeNull();
    }
  });

  it("formats and parses pairing and session subjects without accepting malformed forms", () => {
    const bare = formatNativeLeasePairingSubject(VALID_LEASE_ID);
    expect(bare).toBe(`${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`);
    expect(parseNativeLeasePairingSubject(bare)).toEqual({
      leaseId: VALID_LEASE_ID,
      sessionSubject: bare,
    });
    expect(isNativeLeaseSessionSubject(bare)).toBe(true);

    const bounded = formatNativeLeasePairingSubject(VALID_LEASE_ID, 28_800);
    expect(bounded).toBe(`${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID};ttl=28800`);
    expect(parseNativeLeasePairingSubject(bounded)).toEqual({
      leaseId: VALID_LEASE_ID,
      sessionSubject: bare,
      sessionTtlSeconds: 28_800,
    });
    expect(isNativeLeaseSessionSubject(bounded)).toBe(false);

    const absoluteMs = Date.UTC(2026, 11, 7, 22, 4, 0, 0);
    const absolute = formatNativeLeasePairingSubject(VALID_LEASE_ID, {
      sessionExpiresAtMs: absoluteMs,
    });
    expect(absolute).toBe(`${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID};exp=${absoluteMs}`);
    expect(parseNativeLeasePairingSubject(absolute)).toEqual({
      leaseId: VALID_LEASE_ID,
      sessionSubject: bare,
      sessionExpiresAtMs: absoluteMs,
    });
    expect(isNativeLeaseSessionSubject(absolute)).toBe(false);

    expect(() => formatNativeLeasePairingSubject("too-short")).toThrow(RangeError);
    expect(() => formatNativeLeasePairingSubject(VALID_LEASE_ID, 0)).toThrow(RangeError);
    expect(() => formatNativeLeasePairingSubject(VALID_LEASE_ID, 86_401)).toThrow(RangeError);
    expect(() =>
      formatNativeLeasePairingSubject(VALID_LEASE_ID, {
        sessionTtlSeconds: 60,
        sessionExpiresAtMs: absoluteMs,
      }),
    ).toThrow(RangeError);
    expect(() =>
      formatNativeLeasePairingSubject(VALID_LEASE_ID, { sessionExpiresAtMs: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      formatNativeLeasePairingSubject(VALID_LEASE_ID, { sessionExpiresAtMs: -1 }),
    ).toThrow(RangeError);

    for (const invalid of [
      "one-time-token",
      "mcp-client",
      `${NATIVE_LEASE_SUBJECT_PREFIX}short`,
      `${bare};ttl=0`,
      `${bare};ttl=08`,
      `${bare};ttl=86401`,
      `${bare};ttl=99999`,
      `${bare};ttl=abc`,
      `${bare};ttl=3600;extra=1`,
      `${bare};exp=0`,
      `${bare};exp=012345`,
      `${bare};exp=abc`,
      `${bare};exp=253402300800000`,
      `${bare};ttl=60;exp=${absoluteMs}`,
      `${bare};exp=${absoluteMs};ttl=60`,
      `${bare}:extra`,
    ]) {
      expect(parseNativeLeasePairingSubject(invalid)).toBeNull();
      expect(isNativeLeaseSessionSubject(invalid)).toBe(false);
    }
  });

  it("parses strict UTC ISO-8601/RFC3339 timestamps and enforces absolute/extend horizons", () => {
    expect(parseStrictUtcIsoTimestampMs("2026-12-07T22:00:00Z")).toBe(
      Date.UTC(2026, 11, 7, 22, 0, 0, 0),
    );
    expect(parseStrictUtcIsoTimestampMs("2026-12-07T22:00:00+00:00")).toBe(
      Date.UTC(2026, 11, 7, 22, 0, 0, 0),
    );
    expect(parseStrictUtcIsoTimestampMs("2026-12-07T22:00:00.5Z")).toBe(
      Date.UTC(2026, 11, 7, 22, 0, 0, 500),
    );
    expect(parseStrictUtcIsoTimestampMs("2026-12-07T22:00:00.123999Z")).toBe(
      Date.UTC(2026, 11, 7, 22, 0, 0, 123),
    );
    expect(parseStrictUtcIsoTimestampMs("2024-02-29T23:59:59.999Z")).toBe(
      Date.UTC(2024, 1, 29, 23, 59, 59, 999),
    );

    for (const invalid of [
      "",
      "2026-02-30T12:00:00Z",
      "2026-02-29T12:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-07T24:00:00Z",
      "2026-12-07T23:59:60Z",
      "2026-12-07T22:00:00+01:00",
      "2026-12-07T22:00:00-00:00",
      "2026-12-07T22:00:00-05:00",
      "2026-12-07T22:00:00",
      "2026-12-07 22:00:00Z",
      "2026-12-07t22:00:00Z",
      "2026-12-07T22:00:00z",
      " 2026-12-07T22:00:00Z",
      "2026-12-07T22:00:00.Z",
      "1969-12-31T23:59:59Z",
    ]) {
      expect(parseStrictUtcIsoTimestampMs(invalid), invalid).toBeNull();
    }

    const nowMs = Date.UTC(2026, 11, 7, 22, 0, 0, 0);
    expect(NATIVE_LEASE_MAX_EXTEND_SECONDS).toBe(300);
    expect(NATIVE_LEASE_MAX_ABSOLUTE_HORIZON_SECONDS).toBe(24 * 60 * 60);

    expect(
      isValidNativeLeaseAbsoluteExpiry(nowMs + 1, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS),
    ).toBe(true);
    expect(
      isValidNativeLeaseAbsoluteExpiry(nowMs + 300_000, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS),
    ).toBe(true);
    expect(
      isValidNativeLeaseAbsoluteExpiry(nowMs + 300_001, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS),
    ).toBe(false);
    expect(isValidNativeLeaseAbsoluteExpiry(nowMs, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS)).toBe(
      false,
    );
    expect(
      isValidNativeLeaseAbsoluteExpiry(nowMs - 1, nowMs, NATIVE_LEASE_MAX_EXTEND_SECONDS),
    ).toBe(false);

    expect(isValidNativeLeaseAbsoluteExpiry(nowMs + 24 * 60 * 60 * 1_000, nowMs)).toBe(true);
    expect(isValidNativeLeaseAbsoluteExpiry(nowMs + 24 * 60 * 60 * 1_000 + 1, nowMs)).toBe(false);
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "EnvironmentAuth native-lease pairing and bounded sessions",
  (it) => {
    it.effect(
      "requires the outer commit and successful publication before returning credentials",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sessions = yield* SessionStore.SessionStore;
          const issue = commitNativeLease(sql, sessions.issue({ subject: "synthetic" }));
          expect(yield* sql.withTransaction(Effect.isFailure(issue))).toBe(true);
          expect(yield* sql`SELECT session_id FROM auth_sessions`).toHaveLength(0);
          const failed = yield* Effect.exit(
            commitNativeLease(
              sql,
              Effect.gen(function* () {
                const session = yield* sessions.issue({ subject: "synthetic" });
                yield* publishAfterCommit(sql, Effect.die("synthetic post-commit fault"));
                return session.token;
              }),
            ),
          );
          expect(failed._tag).toBe("Failure");
          expect(yield* sql`SELECT session_id FROM auth_sessions`).toHaveLength(1);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("publishes only the committed removal and returns the exact spent pairing id", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* PairingGrantStore.PairingGrantStore;
        const link = yield* store.issueOneTimeToken();
        const marker = yield* store.issueOneTimeToken();
        const first = yield* Stream.runHead(store.streamChanges).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* sql
          .withTransaction(
            sql
              .withTransaction(store.consume(link.credential))
              .pipe(Effect.andThen(Effect.fail("rollback"))),
          )
          .pipe(Effect.flip);
        yield* store.consume(marker.credential);
        expect(Option.getOrThrow(yield* Fiber.join(first))).toEqual({
          type: "pairingLinkRemoved",
          id: marker.id,
        });
        const consumed = yield* sql.withTransaction(store.consume(link.credential.toLowerCase()));
        expect(consumed.pairingId).toBe(link.id);
      }).pipe(Effect.scoped, Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "strips ;ttl= into clean session subjects and enforces exact TTL for cookie, bearer, and DPoP exchanges",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const key = makeDpopKey();
          const ttlSeconds = 8 * 60 * 60;
          const expectedSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`;
          const pairingSubject = formatNativeLeasePairingSubject(VALID_LEASE_ID, ttlSeconds);

          // 1. Browser cookie redemption
          const cookiePairing = yield* auth.createPairingLink({
            subject: pairingSubject,
            label: "Lazurio App Cookie",
          });
          const cookieIssuedAt = (yield* DateTime.now).epochMilliseconds;
          const cookieSession = yield* auth.createBrowserSession(
            cookiePairing.credential,
            requestMetadata,
          );
          const verifiedCookie = yield* sessions.verify(cookieSession.sessionToken);
          expect(verifiedCookie.subject).toBe(expectedSubject);
          expect(cookieSession.response.expiresAt.epochMilliseconds).toBe(
            cookieIssuedAt + ttlSeconds * 1_000,
          );

          // 2. Bearer redemption
          const bearerPairing = yield* auth.createPairingLink({
            subject: pairingSubject,
            label: "Lazurio App Bearer",
          });
          const bearerIssuedAt = (yield* DateTime.now).epochMilliseconds;
          const bearerToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
            bearerPairing.credential,
            undefined,
            requestMetadata,
          );
          expect(bearerToken.token_type).toBe("Bearer");
          expect(bearerToken.expires_in).toBe(ttlSeconds);
          const verifiedBearer = yield* sessions.verify(bearerToken.access_token);
          expect(verifiedBearer.subject).toBe(expectedSubject);
          expect(verifiedBearer.expiresAt?.epochMilliseconds).toBe(
            bearerIssuedAt + ttlSeconds * 1_000,
          );

          // 3. DPoP redemption with 8h hard wall (1h renewable access token)
          const dpopPairing = yield* auth.createPairingLink({
            subject: pairingSubject,
            label: "Lazurio App DPoP",
          });
          const dpopIssuedAt = (yield* DateTime.now).epochMilliseconds;
          const dpopToken = yield* auth.exchangeBootstrapCredentialForAccessToken(
            dpopPairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          );
          expect(dpopToken.token_type).toBe("DPoP");
          expect(dpopToken.expires_in).toBe(60 * 60);
          const verifiedDpop = yield* sessions.verify(dpopToken.access_token);
          expect(verifiedDpop.subject).toBe(expectedSubject);

          const activeSessions = yield* auth.listSessions();
          for (const session of activeSessions) {
            expect(session.subject).toBe(expectedSubject);
            expect(session.subject).not.toContain(";ttl=");
          }
          const dpopRow = activeSessions.find((s) => s.sessionId === verifiedDpop.sessionId);
          expect(dpopRow?.expiresAt.epochMilliseconds).toBe(dpopIssuedAt + ttlSeconds * 1_000);

          // Renewing at 50m keeps the exact 8h hard wall (never extends to 30d)
          yield* TestClock.adjust(Duration.minutes(50));
          const midRenewal = yield* auth.renewAccessToken(
            dpopToken.access_token,
            key.thumbprint,
            Effect.void,
          );
          expect(midRenewal.expires_in).toBe(60 * 60);
          const afterMid = (yield* auth.listSessions()).find(
            (s) => s.sessionId === verifiedDpop.sessionId,
          );
          expect(afterMid?.expiresAt.epochMilliseconds).toBe(dpopIssuedAt + ttlSeconds * 1_000);

          // Renewing at 7h30m clamps the renewed token exp to the 8h hard wall (30m remaining)
          yield* TestClock.adjust(Duration.minutes(400));
          const clampedRenewal = yield* auth.renewAccessToken(
            midRenewal.access_token,
            key.thumbprint,
            Effect.void,
          );
          expect(clampedRenewal.expires_in).toBe(30 * 60);
          const verifiedClamped = yield* sessions.verify(clampedRenewal.access_token);
          expect(verifiedClamped.expiresAt?.epochMilliseconds).toBe(
            dpopIssuedAt + ttlSeconds * 1_000,
          );
          const afterClamp = (yield* auth.listSessions()).find(
            (s) => s.sessionId === verifiedDpop.sessionId,
          );
          expect(afterClamp?.expiresAt.epochMilliseconds).toBe(dpopIssuedAt + ttlSeconds * 1_000);

          // At the 8h hard wall, token verification and renewal fail (without consuming proof)
          yield* TestClock.adjust(Duration.minutes(30));
          const expiredAuth = yield* sessions.verify(clampedRenewal.access_token).pipe(Effect.flip);
          expect(expiredAuth._tag).toBe("SessionTokenExpiredError");
          const expiredRenew = yield* auth
            .renewAccessToken(
              clampedRenewal.access_token,
              key.thumbprint,
              Effect.die("Expired native-lease session must not consume proof."),
            )
            .pipe(Effect.flip);
          expect(expiredRenew._tag).toBe("ServerAuthInvalidCredentialError");
        }).pipe(
          Effect.provide(
            Layer.merge(
              layerEnvironmentAuth({ clientSessionTtl: Duration.days(365) }),
              TestClock.layer(),
            ),
          ),
        ),
    );

    it.effect(
      "clamps initial DPoP access token TTL when sessionTtl < 1h and keeps bare native-lease DPoP non-renewable",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const key = makeDpopKey();

          // Short bounded TTL (30m < 1h)
          const shortPairing = yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(VALID_LEASE_ID, 30 * 60),
          });
          const shortIssuedAt = (yield* DateTime.now).epochMilliseconds;
          const shortDpop = yield* auth.exchangeBootstrapCredentialForAccessToken(
            shortPairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          );
          expect(shortDpop.expires_in).toBe(30 * 60);
          const verifiedShort = yield* sessions.verify(shortDpop.access_token);
          expect(verifiedShort.expiresAt?.epochMilliseconds).toBe(shortIssuedAt + 30 * 60 * 1_000);

          // Bare native-lease (no ;ttl=): clean subject, non-renewable 1h DPoP
          const barePairing = yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(OTHER_LEASE_ID),
          });
          const bareDpop = yield* auth.exchangeBootstrapCredentialForAccessToken(
            barePairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          );
          expect(bareDpop.expires_in).toBe(60 * 60);
          const verifiedBare = yield* sessions.verify(bareDpop.access_token);
          expect(verifiedBare.subject).toBe(`${NATIVE_LEASE_SUBJECT_PREFIX}${OTHER_LEASE_ID}`);
          const bareRenewErr = yield* auth
            .renewAccessToken(
              bareDpop.access_token,
              key.thumbprint,
              Effect.die("Non-renewable native-lease session must not consume proof."),
            )
            .pipe(Effect.flip);
          expect(bareRenewErr._tag).toBe("ServerAuthInvalidCredentialError");
        }).pipe(Effect.provide(Layer.merge(layerEnvironmentAuth(), TestClock.layer()))),
    );

    it.effect(
      "revokes a single native-lease session via revokeClient without tearing down a sibling lease on the same DPoP key",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const key = makeDpopKey();

          const leaseAPairing = yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(VALID_LEASE_ID, 8 * 60 * 60),
            label: "Lease A",
          });
          const leaseBPairing = yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(OTHER_LEASE_ID, 8 * 60 * 60),
            label: "Lease B",
          });
          const browserPairing = yield* auth.createPairingLink({
            subject: "one-time-token",
            label: "Browser",
          });

          const leaseA = yield* auth.exchangeBootstrapCredentialForAccessToken(
            leaseAPairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          );
          const leaseB = yield* auth.exchangeBootstrapCredentialForAccessToken(
            leaseBPairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          );
          const browser = yield* auth.createBrowserSession(
            browserPairing.credential,
            requestMetadata,
          );

          const sessionA = yield* sessions.verify(leaseA.access_token);
          const sessionB = yield* sessions.verify(leaseB.access_token);

          expect(yield* auth.revokeClient(sessionA.sessionId)).toBe(true);

          // Lease A is revoked and cannot renew
          expect((yield* sessions.verify(leaseA.access_token).pipe(Effect.flip))._tag).toBe(
            "SessionTokenRevokedError",
          );
          const leaseARenewErr = yield* auth
            .renewAccessToken(
              leaseA.access_token,
              key.thumbprint,
              Effect.die("Revoked native-lease session must not consume proof."),
            )
            .pipe(Effect.flip);
          expect(leaseARenewErr._tag).toBe("ServerAuthInvalidCredentialError");

          // Lease B (same DPoP key, silent re-pairing successor) and Browser remain valid
          expect((yield* sessions.verify(leaseB.access_token)).sessionId).toBe(sessionB.sessionId);
          const leaseBRenewed = yield* auth.renewAccessToken(
            leaseB.access_token,
            key.thumbprint,
            Effect.void,
          );
          expect((yield* sessions.verify(leaseBRenewed.access_token)).sessionId).toBe(
            sessionB.sessionId,
          );
          expect((yield* sessions.verify(browser.sessionToken)).subject).toBe("one-time-token");
        }).pipe(Effect.provide(Layer.merge(layerEnvironmentAuth(), TestClock.layer()))),
    );

    it.effect(
      "revokes native-lease sessions and pairing links on startup when managed policy disallows remote clients",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const pairingLinks = yield* PairingGrantStore.PairingGrantStore;

          const spentPairing = yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(VALID_LEASE_ID, 8 * 60 * 60),
          });
          const redeemed = yield* auth.exchangeBootstrapCredentialForAccessToken(
            spentPairing.credential,
            undefined,
            requestMetadata,
          );
          const redeemedSession = yield* sessions.verify(redeemed.access_token);
          yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(OTHER_LEASE_ID, 8 * 60 * 60),
          });
          yield* auth.createPairingLink({
            subject: formatNativeLeasePairingSubject(OTHER_LEASE_ID, {
              sessionExpiresAtMs: (yield* DateTime.now).epochMilliseconds + 240 * 1_000,
            }),
          });

          const desktopAndLocalOnly: ManagedPolicyDocument = {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { clients: ["desktop", "local-browser"] },
          };
          yield* EnvironmentAuth.make.pipe(
            Effect.provide(
              Layer.merge(ManagedPolicy.layerTest(desktopAndLocalOnly), layerServerConfig()),
            ),
          );

          const remainingSessions = (yield* sessions.listActive()).map((s) => s.sessionId);
          expect(remainingSessions).not.toContain(redeemedSession.sessionId);
          expect(yield* pairingLinks.listActive()).toHaveLength(0);
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "enforces exact absolute ;exp= deadline on delayed redemption and fails closed at or after the deadline",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const key = makeDpopKey();
          const baseTimeMs = Date.UTC(2026, 11, 7, 22, 0, 0, 0);
          yield* TestClock.setTime(baseTimeMs);

          const absoluteDeadlineMs = baseTimeMs + 240 * 1_000;
          const expectedSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`;
          const pairingSubject = formatNativeLeasePairingSubject(VALID_LEASE_ID, {
            sessionExpiresAtMs: absoluteDeadlineMs,
          });

          const cookiePairing = yield* auth.createPairingLink({
            ttl: Duration.minutes(10),
            subject: pairingSubject,
            label: "Delayed Cookie",
          });
          const bearerPairing = yield* auth.createPairingLink({
            ttl: Duration.minutes(10),
            subject: pairingSubject,
            label: "Delayed Bearer",
          });
          const dpopPairing = yield* auth.createPairingLink({
            ttl: Duration.minutes(10),
            subject: pairingSubject,
            label: "Delayed DPoP",
          });
          const atDeadlineCookiePairing = yield* auth.createPairingLink({
            ttl: Duration.minutes(10),
            subject: pairingSubject,
            label: "Expired At Wall Cookie",
          });
          const atDeadlineDpopPairing = yield* auth.createPairingLink({
            ttl: Duration.minutes(10),
            subject: pairingSubject,
            label: "Expired At Wall DPoP",
          });
          const afterDeadlineBearerPairing = yield* auth.createPairingLink({
            ttl: Duration.minutes(10),
            subject: pairingSubject,
            label: "Expired Past Wall Bearer",
          });

          // Delayed redemption (+50s): auth_sessions.expires_at MUST equal T+240s, NOT T+290s.
          yield* TestClock.adjust(Duration.seconds(50));
          const cookie = yield* auth.createBrowserSession(
            cookiePairing.credential,
            requestMetadata,
          );
          expect(cookie.response.expiresAt.epochMilliseconds).toBe(absoluteDeadlineMs);
          expect((yield* sessions.verify(cookie.sessionToken)).subject).toBe(expectedSubject);

          const bearer = yield* auth.exchangeBootstrapCredentialForAccessToken(
            bearerPairing.credential,
            undefined,
            requestMetadata,
          );
          expect(bearer.expires_in).toBe(190);
          const verifiedBearer = yield* sessions.verify(bearer.access_token);
          expect(verifiedBearer.subject).toBe(expectedSubject);
          expect(verifiedBearer.expiresAt?.epochMilliseconds).toBe(absoluteDeadlineMs);

          const dpop = yield* auth.exchangeBootstrapCredentialForAccessToken(
            dpopPairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          );
          expect(dpop.token_type).toBe("DPoP");
          expect(dpop.expires_in).toBe(190);
          const verifiedDpop = yield* sessions.verify(dpop.access_token);
          expect(verifiedDpop.subject).toBe(expectedSubject);
          expect(verifiedDpop.expiresAt?.epochMilliseconds).toBe(absoluteDeadlineMs);

          const activeBeforeWall = yield* auth.listSessions();
          expect(activeBeforeWall).toHaveLength(3);
          for (const session of activeBeforeWall) {
            expect(session.subject).toBe(expectedSubject);
            expect(session.subject).not.toContain(";exp=");
            expect(session.expiresAt.epochMilliseconds).toBe(absoluteDeadlineMs);
          }

          // Advance to exact deadline (T+240s): redemption MUST fail closed with zero sessions created.
          yield* TestClock.adjust(Duration.seconds(190));
          const atWallCookieErr = yield* auth
            .createBrowserSession(atDeadlineCookiePairing.credential, requestMetadata)
            .pipe(Effect.flip);
          expect(atWallCookieErr._tag).toBe("ServerAuthInvalidCredentialError");

          const atWallDpopErr = yield* auth
            .exchangeBootstrapCredentialForAccessToken(
              atDeadlineDpopPairing.credential,
              undefined,
              requestMetadata,
              { proofKeyThumbprint: key.thumbprint },
            )
            .pipe(Effect.flip);
          expect(atWallDpopErr._tag).toBe("ServerAuthInvalidCredentialError");

          // Advance past deadline (T+245s): bearer redemption MUST also fail closed.
          yield* TestClock.adjust(Duration.seconds(5));
          const pastWallBearerErr = yield* auth
            .exchangeBootstrapCredentialForAccessToken(
              afterDeadlineBearerPairing.credential,
              undefined,
              requestMetadata,
            )
            .pipe(Effect.flip);
          expect(pastWallBearerErr._tag).toBe("ServerAuthInvalidCredentialError");

          expect(yield* auth.listSessions()).toHaveLength(0);
        }).pipe(
          Effect.provide(
            Layer.merge(
              layerEnvironmentAuth({ clientSessionTtl: Duration.days(365) }),
              TestClock.layer(),
            ),
          ),
        ),
    );

    it.effect(
      "extendNativeLeaseSessions enforces 300s bound, never revives revoked/expired sessions, never shortens, and isolates other subjects",
      () =>
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          // Anchor TestClock ahead of real wall clock so SQLite execution-time `unixepoch('now')`
          // does not override the deterministic TestClock timeline in this unit test.
          const baseTimeMs = Date.UTC(2099, 0, 1, 0, 0, 0, 0);
          yield* TestClock.setTime(baseTimeMs);

          const leaseSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`;
          const otherLeaseSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${OTHER_LEASE_ID}`;
          const initialDeadlineMs = baseTimeMs + 120 * 1_000;
          const longDeadlineMs = baseTimeMs + 280 * 1_000;

          const shortSession = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-short",
            ttl: Duration.seconds(120),
            renewalWindow: Duration.seconds(120),
            sessionExpiresAt: Option.getOrThrow(DateTime.make(initialDeadlineMs)),
          });
          const longSession = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-long",
            ttl: Duration.seconds(280),
            renewalWindow: Duration.seconds(280),
            sessionExpiresAt: Option.getOrThrow(DateTime.make(longDeadlineMs)),
          });
          const revokedSession = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-revoked",
            ttl: Duration.seconds(120),
            renewalWindow: Duration.seconds(120),
          });
          yield* sessions.revoke(revokedSession.sessionId);

          const alreadyExpiredSession = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-expired",
            ttl: Duration.seconds(30),
            renewalWindow: Duration.seconds(30),
          });
          const siblingLease = yield* sessions.issue({
            subject: otherLeaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-sibling",
            ttl: Duration.seconds(120),
            renewalWindow: Duration.seconds(120),
          });
          const browserSession = yield* sessions.issue({
            subject: "one-time-token",
            method: "browser-session-cookie",
            ttl: Duration.seconds(120),
          });
          const mcpSession = yield* sessions.issue({
            subject: "mcp-client",
            method: "bearer-access-token",
            ttl: Duration.seconds(120),
          });

          // Move clock +60s so `alreadyExpiredSession` (30s) has expired.
          yield* TestClock.adjust(Duration.seconds(60));
          const nowMs = baseTimeMs + 60 * 1_000;

          // Validation refusals: past, equal to now, > now + 300s, invalid leaseId.
          for (const badInput of [
            { leaseId: VALID_LEASE_ID, expiresAt: Option.getOrThrow(DateTime.make(nowMs - 1_000)) },
            { leaseId: VALID_LEASE_ID, expiresAt: Option.getOrThrow(DateTime.make(nowMs)) },
            {
              leaseId: VALID_LEASE_ID,
              expiresAt: Option.getOrThrow(DateTime.make(nowMs + 300_001)),
            },
            { leaseId: "short", expiresAt: Option.getOrThrow(DateTime.make(nowMs + 120_000)) },
          ]) {
            const err = yield* extendNativeLeaseSessions(badInput).pipe(Effect.flip);
            expect(err._tag).toBe("NativeLeaseExtendValidationError");
          }

          // Extend to base + 240s: only shortSession moves; longer/revoked/expired/other rows stay intact.
          const targetMs = nowMs + 180 * 1_000;
          const result = yield* extendNativeLeaseSessions({
            leaseId: VALID_LEASE_ID,
            expiresAt: Option.getOrThrow(DateTime.make(targetMs)),
          });
          expect(result).toEqual({
            leaseId: VALID_LEASE_ID,
            expiresAt: Option.getOrThrow(DateTime.make(targetMs)),
            matched: 2,
            extended: 1,
          });

          // Repeating the same extend is a no-op (extended === 0).
          const repeat = yield* extendNativeLeaseSessions({
            leaseId: VALID_LEASE_ID,
            expiresAt: Option.getOrThrow(DateTime.make(targetMs)),
          });
          expect(repeat.matched).toBe(2);
          expect(repeat.extended).toBe(0);

          const activeById = new Map(
            (yield* auth.listSessions()).map((session) => [session.sessionId, session]),
          );
          expect(activeById.get(shortSession.sessionId)?.expiresAt.epochMilliseconds).toBe(
            targetMs,
          );
          expect(activeById.get(longSession.sessionId)?.expiresAt.epochMilliseconds).toBe(
            longDeadlineMs,
          );
          expect(activeById.has(revokedSession.sessionId)).toBe(false);
          expect(activeById.has(alreadyExpiredSession.sessionId)).toBe(false);
          expect(activeById.get(siblingLease.sessionId)?.expiresAt.epochMilliseconds).toBe(
            baseTimeMs + 120 * 1_000,
          );
          expect(activeById.get(browserSession.sessionId)?.expiresAt.epochMilliseconds).toBe(
            baseTimeMs + 120 * 1_000,
          );
          expect(activeById.get(mcpSession.sessionId)?.expiresAt.epochMilliseconds).toBe(
            baseTimeMs + 120 * 1_000,
          );
        }).pipe(Effect.provide(Layer.merge(layerEnvironmentAuth(), TestClock.layer()))),
    );
  },
);

it.live(
  "does not revive a session that expires while extendNativeLeaseSessions waits on a SQLite writer lock",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectory({ prefix: "t3-native-lease-lock-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      let holder: ReturnType<typeof NodeChildProcess.spawn> | undefined;
      try {
        const dbLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(ServerEnvironment.layerIdentity),
          Layer.provide(layerServerConfig()),
        );

        const nowMs = yield* Clock.currentTimeMillis;
        const initialExpiresAtMs = nowMs + 900;
        const targetExpiresAtMs = nowMs + 60_000;
        const leaseSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`;

        const sessionId = yield* Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const issued = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-lock-race",
            ttl: Duration.millis(900),
            renewalWindow: Duration.millis(900),
            sessionExpiresAt: Option.getOrThrow(DateTime.make(initialExpiresAtMs)),
          });
          return issued.sessionId;
        }).pipe(Effect.provide(dbLayer));

        // Hold an exclusive SQLite write lock in a separate OS process across the 900ms session
        // expiry (well under the 5s busy_timeout) so `extendNativeLeaseSessions` genuinely waits
        // in SQLite before its BEGIN IMMEDIATE transaction runs.
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const script = [
                'const { DatabaseSync } = require("node:sqlite");',
                "const db = new DatabaseSync(process.argv[1]);",
                'db.exec("BEGIN IMMEDIATE");',
                'process.stdout.write("LOCKED\\n");',
                "setTimeout(() => {",
                '  try { db.exec("COMMIT"); } finally { db.close(); }',
                "}, 1400);",
              ].join("\n");
              holder = NodeChildProcess.spawn(process.execPath, ["-e", script, dbPath], {
                stdio: ["ignore", "pipe", "pipe"],
              });
              let out = "";
              holder.stdout?.on("data", (chunk: Buffer) => {
                out += chunk.toString("utf8");
                if (out.includes("LOCKED")) resolve();
              });
              holder.on("error", reject);
              holder.on("exit", (code) => {
                if (!out.includes("LOCKED")) {
                  reject(new Error(`lock holder exited early (${code})`));
                }
              });
            }),
        );

        const startedAt = yield* Clock.currentTimeMillis;
        const result = yield* extendNativeLeaseSessions({
          leaseId: VALID_LEASE_ID,
          expiresAt: Option.getOrThrow(DateTime.make(targetExpiresAtMs)),
        }).pipe(
          Effect.provide(
            SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(layerServerConfig())),
          ),
        );
        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;

        // Must have genuinely waited for the other writer past the 900ms session expiry.
        expect(elapsedMs).toBeGreaterThanOrEqual(1_000);
        expect(result.matched).toBe(0);
        expect(result.extended).toBe(0);

        // Confirm the row in SQLite was NOT revived or extended past its original deadline.
        const checkDb = new NodeSqlite.DatabaseSync(dbPath);
        try {
          const row = checkDb
            .prepare("SELECT expires_at FROM auth_sessions WHERE session_id = ?")
            .get(sessionId) as { expires_at: string } | undefined;
          expect(row).toBeDefined();
          expect(Date.parse(row!.expires_at)).toBe(initialExpiresAtMs);
        } finally {
          checkDb.close();
        }
      } finally {
        holder?.kill("SIGKILL");
        yield* fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "does not revive a session that expires during a delay after writeNow is sampled and before the SQLite UPDATE executes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectory({ prefix: "t3-native-lease-post-sample-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      try {
        const dbLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(ServerEnvironment.layerIdentity),
          Layer.provide(layerServerConfig()),
        );

        const nowMs = yield* Clock.currentTimeMillis;
        const initialExpiresAtMs = nowMs + 900;
        const targetExpiresAtMs = nowMs + 60_000;
        const leaseSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`;

        const sessionId = yield* Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const issued = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-post-sample-delay",
            ttl: Duration.millis(900),
            renewalWindow: Duration.millis(900),
            sessionExpiresAt: Option.getOrThrow(DateTime.make(initialExpiresAtMs)),
          });
          return issued.sessionId;
        }).pipe(Effect.provide(dbLayer));

        let interceptedUpdates = 0;
        const delayedSqlLayer = Layer.effect(
          SqlClient.SqlClient,
          Effect.gen(function* () {
            const base = yield* SqlClient.SqlClient;
            return new Proxy(base, {
              apply(target, thisArg, argArray) {
                const statement = Reflect.apply(target, thisArg, argArray);
                const firstArg = argArray[0];
                const sqlText = Array.isArray(firstArg) ? firstArg.join("") : "";
                if (sqlText.includes("UPDATE auth_sessions")) {
                  interceptedUpdates += 1;
                  // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- deliberately delays SQLite UPDATE execution past real-clock expiry so SQLite unixepoch('now', 'subsec') proves liveness.
                  return Effect.sleep(Duration.millis(1_400)).pipe(
                    Effect.andThen(
                      statement as Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError, never>,
                    ),
                  );
                }
                return statement;
              },
            });
          }),
        ).pipe(
          Layer.provide(
            SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(layerServerConfig())),
          ),
        );

        const startedAt = yield* Clock.currentTimeMillis;
        const result = yield* extendNativeLeaseSessions({
          leaseId: VALID_LEASE_ID,
          expiresAt: Option.getOrThrow(DateTime.make(targetExpiresAtMs)),
        }).pipe(Effect.provide(delayedSqlLayer));
        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;

        expect(interceptedUpdates).toBe(1);
        expect(elapsedMs).toBeGreaterThanOrEqual(1_300);
        expect(result.matched).toBe(0);
        expect(result.extended).toBe(0);

        const checkDb = new NodeSqlite.DatabaseSync(dbPath);
        try {
          const row = checkDb
            .prepare("SELECT expires_at FROM auth_sessions WHERE session_id = ?")
            .get(sessionId) as { expires_at: string } | undefined;
          expect(row).toBeDefined();
          expect(Date.parse(row!.expires_at)).toBe(initialExpiresAtMs);
        } finally {
          checkDb.close();
        }
      } finally {
        yield* fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "does not revive a session even when Clock.currentTimeMillis returns a stale timestamp 500ms behind SQLite wall clock",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectory({ prefix: "t3-native-lease-stale-clock-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      try {
        const dbLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(ServerEnvironment.layerIdentity),
          Layer.provide(layerServerConfig()),
        );

        const nowMs = yield* Clock.currentTimeMillis;
        // Session expires in 300ms on real wall clock.
        const initialExpiresAtMs = nowMs + 300;
        const targetExpiresAtMs = nowMs + 60_000;
        const leaseSubject = `${NATIVE_LEASE_SUBJECT_PREFIX}${VALID_LEASE_ID}`;

        const sessionId = yield* Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const issued = yield* sessions.issue({
            subject: leaseSubject,
            method: "dpop-access-token",
            proofKeyThumbprint: "k-stale-clock",
            ttl: Duration.millis(300),
            renewalWindow: Duration.millis(300),
            sessionExpiresAt: Option.getOrThrow(DateTime.make(initialExpiresAtMs)),
          });
          return issued.sessionId;
        }).pipe(Effect.provide(dbLayer));

        // Wait 500ms past the 300ms expiry on real wall clock, then invoke
        // `extendNativeLeaseSessions` with a Clock pinned to the pre-expiry `nowMs` (modeling an
        // arbitrary pause immediately after `writeNow` is sampled before SQLite runs).
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- advances real SQLite wall clock past the 300ms expiry while the Effect Clock stays pinned to pre-expiry `nowMs`.
        yield* Effect.sleep(Duration.millis(500));

        const result = yield* Effect.gen(function* () {
          yield* TestClock.setTime(nowMs);
          return yield* extendNativeLeaseSessions({
            leaseId: VALID_LEASE_ID,
            expiresAt: Option.getOrThrow(DateTime.make(targetExpiresAtMs)),
          });
        }).pipe(
          Effect.provide(
            Layer.merge(
              SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(layerServerConfig())),
              TestClock.layer(),
            ),
          ),
        );

        expect(result.matched).toBe(0);
        expect(result.extended).toBe(0);

        const checkDb = new NodeSqlite.DatabaseSync(dbPath);
        try {
          const row = checkDb
            .prepare("SELECT expires_at FROM auth_sessions WHERE session_id = ?")
            .get(sessionId) as { expires_at: string } | undefined;
          expect(row).toBeDefined();
          expect(Date.parse(row!.expires_at)).toBe(initialExpiresAtMs);
        } finally {
          checkDb.close();
        }
      } finally {
        yield* fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
