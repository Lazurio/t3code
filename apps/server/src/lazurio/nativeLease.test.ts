import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type ManagedPolicyDocument } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
  NATIVE_LEASE_MAX_SESSION_TTL_SECONDS,
  NATIVE_LEASE_MIN_SESSION_TTL_SECONDS,
  NATIVE_LEASE_SUBJECT_PREFIX,
  formatNativeLeasePairingSubject,
  isNativeLeaseSessionSubject,
  isValidNativeLeaseId,
  isValidNativeLeaseSessionTtlSeconds,
  nativeLeaseSessionTtlSecondsFromDuration,
  parseNativeLeasePairingSubject,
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

    expect(() => formatNativeLeasePairingSubject("too-short")).toThrow(RangeError);
    expect(() => formatNativeLeasePairingSubject(VALID_LEASE_ID, 0)).toThrow(RangeError);
    expect(() => formatNativeLeasePairingSubject(VALID_LEASE_ID, 86_401)).toThrow(RangeError);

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
      `${bare}:extra`,
    ]) {
      expect(parseNativeLeasePairingSubject(invalid)).toBeNull();
      expect(isNativeLeaseSessionSubject(invalid)).toBe(false);
    }
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "EnvironmentAuth native-lease pairing and bounded sessions",
  (it) => {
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
  },
);
