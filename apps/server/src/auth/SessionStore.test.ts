import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { extendNativeLeaseSessions } from "../lazurio/nativeLease.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "./utils.ts";
import * as PayloadSigner from "./PayloadSigner.ts";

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
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const layerServerEnvironment = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });

const layerSessionStore = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  environmentId = EnvironmentId.make("test-environment"),
) =>
  SessionStore.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(environmentId)),
    Layer.provide(layerServerConfig(overrides)),
  );

const relaySessionInput = {
  subject: "managed-relay-bootstrap",
  method: "dpop-access-token",
  proofKeyThumbprint: "relay-proof-key",
  ttl: Duration.hours(1),
  client: { label: "Relay desktop", deviceType: "desktop" },
} as const;

const makeDiskSessionStoreLayer = Effect.fn("makeDiskSessionStoreLayer")(function* (
  baseDir: string,
  token?: string,
) {
  const devUrl = new URL("http://127.0.0.1:5173");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const layerPersistence = SqlitePersistence.layerFromPath(paths.dbPath);
  return SessionStore.layer.pipe(
    Layer.provide(layerPersistence),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(EnvironmentId.make(baseDir))),
    Layer.provide(
      layerServerConfig({
        ...paths,
        baseDir,
        mode: "web",
        devUrl,
        ...(token === undefined ? {} : { devAuthToken: Redacted.make(token) }),
      }),
    ),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("SessionStore.layer", (it) => {
  it.effect(
    "keeps the committed socket successor and publishes nothing for a rolled back savepoint",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionStore.SessionStore;
        const client = yield* sessions.issue(relaySessionInput);
        const watcher = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust(Duration.minutes(59));
        const winner = yield* sessions.issue(relaySessionInput);
        const firstChange = yield* Stream.runHead(sessions.streamChanges).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* sql
          .withTransaction(
            sql
              .withTransaction(sessions.issue(relaySessionInput))
              .pipe(Effect.andThen(Effect.fail("rollback"))),
          )
          .pipe(Effect.flip);
        const marker = yield* sessions.issue({ subject: "marker" });
        const change = Option.getOrThrow(yield* Fiber.join(firstChange));
        expect(change.type === "clientUpserted" && change.clientSession.sessionId).toBe(
          marker.sessionId,
        );
        yield* TestClock.adjust(Duration.minutes(2));
        expect(watcher.pollUnsafe()).toBeUndefined();
        yield* sessions.revoke(winner.sessionId);
        yield* Fiber.join(watcher);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each(["revoke", "revokeAllExcept", "replace"] as const)(
    "invalidates every connection for a session on %s and leaves other sessions active",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "owner" });
        const client = yield* sessions.issue(relaySessionInput);
        const ownerInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(owner.sessionId)
          .pipe(
            Effect.andThen(Deferred.succeed(ownerInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        const first = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const second = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (operation === "revoke") yield* sessions.revoke(client.sessionId);
        else if (operation === "revokeAllExcept") yield* sessions.revokeAllExcept(owner.sessionId);
        else yield* sessions.issue({ ...relaySessionInput, replaceSessionId: client.sessionId });
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* Deferred.isDone(ownerInvalidated)).toBe(false);
        yield* sessions.awaitInvalidation(client.sessionId);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("expires a connected session at its credential deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(watcher);
      yield* sessions.awaitInvalidation(client.sessionId);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each([
    { name: "a renewal for the same key", renewal: {}, closesAtMinute: 119 },
    {
      name: "a renewal for the same key, on a media ticket",
      renewal: {},
      closesAtMinute: 119,
      ticket: "media",
    },
    {
      name: "a renewal for another key",
      renewal: { proofKeyThumbprint: "other-proof-key" },
      closesAtMinute: 60,
    },
    {
      name: "a renewal with fewer scopes",
      renewal: { scopes: ["orchestration:read"] as const },
      closesAtMinute: 60,
    },
    {
      name: "a renewal, until the original is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "original",
    },
    {
      name: "a renewal, until the renewal is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "renewal",
    },
  ] as const)("closes a DPoP socket at minute $closesAtMinute after $name", (testCase) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      // Media tickets carry no proof key, so their routes wait without one.
      const watched =
        "ticket" in testCase
          ? yield* sessions.verifyWebSocketToken(
              (yield* sessions.issueWebSocketToken(client.sessionId, { audience: "media" })).token,
            )
          : {
              sessionId: client.sessionId,
              proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
            };
      const watcher = yield* sessions
        .awaitInvalidation(watched.sessionId, watched.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const renewal = yield* sessions.issue({ ...relaySessionInput, ...testCase.renewal });
      yield* TestClock.adjust(Duration.millis((testCase.closesAtMinute - 59) * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      if ("revoke" in testCase) {
        yield* sessions.revoke(
          testCase.revoke === "original" ? client.sessionId : renewal.sessionId,
        );
      }
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a socket on a session renewed in place until its moved deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const renewable = { ttl: Duration.hours(1), renewalWindow: Duration.hours(2) };
      const client = yield* sessions.issue({ ...relaySessionInput, ...renewable });
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(90));
      yield* sessions.renew(client.token, {
        proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
        consumeProof: Effect.void,
        ...renewable,
      });
      yield* TestClock.adjust(Duration.millis(120 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("closes a DPoP socket when an earlier renewal in its chain is revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const first = yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      // Past the first renewal's expiry, so the socket now follows the second.
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* sessions.revoke(first.sessionId);
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a renewed DPoP socket when another socket on its expired session closes", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(2));
      // An expired session that loses its last socket is reported as removed, not revoked.
      yield* sessions.markDisconnected(client.sessionId);
      yield* TestClock.adjust(Duration.millis(58 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps reusable dev auth local across disk-backed stores and restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const baseA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-a-" });
      const baseB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-b-" });
      const layerA = yield* makeDiskSessionStoreLayer(baseA, token);
      const fromA = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        const local = yield* sessions.issue({ subject: "environment-a" });
        const ticket = yield* sessions.issueWebSocketToken(local.sessionId);
        yield* sessions.revoke(dev.sessionId);
        return { dev, local, ticket };
      }).pipe(Effect.provide(layerA), Effect.scoped);

      const layerB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        expect((yield* Effect.flip(sessions.verify(fromA.local.token)))._tag).toBe(
          "InvalidSessionTokenSignatureError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(fromA.ticket.token)))._tag).toBe(
          "InvalidWebSocketTokenSignatureError",
        );
      }).pipe(Effect.provide(layerB), Effect.scoped);

      const layerReopenedB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        expect((yield* sessions.verifyWebSocketToken(ticket.token)).sessionId).toBe(dev.sessionId);
      }).pipe(Effect.provide(layerReopenedB), Effect.scoped);

      const layerReopenedA = yield* makeDiskSessionStoreLayer(baseA, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(token)))._tag).toBe("SessionTokenRevokedError");
      }).pipe(Effect.provide(layerReopenedA), Effect.scoped);
    }),
  );

  it.effect("carries a runtime-mode ceiling only on sessions issued with one", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const capped = yield* sessions.issue({
        subject: "mcp-client",
        method: "bearer-access-token",
        runtimeModeCeiling: "auto",
      });
      const uncapped = yield* sessions.issue({ method: "bearer-access-token" });

      expect((yield* sessions.verify(capped.token)).runtimeModeCeiling).toBe("auto");
      expect((yield* sessions.verify(uncapped.token)).runtimeModeCeiling).toBeUndefined();
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("takes scopes from the session record", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const legacyScopes = ["orchestration:read", "terminal:operate", "review:write"] as const;
      const issued = yield* sessions.issue({ subject: "one-time-token", scopes: legacyScopes });
      const [encodedPayload] = issued.token.split(".");
      const currentClaims = base64UrlDecodeUtf8(encodedPayload!);
      expect(currentClaims).toContain('"v":1');
      const signer = yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("server-signing-key", 32),
      );
      const resign = (claims: string) => {
        const payload = base64UrlEncode(claims);
        return signer.sign(payload).pipe(Effect.map((signature) => `${payload}.${signature}`));
      };
      const legacyToken = yield* resign(currentClaims.replace('"v":1', '"v":2'));
      const editedToken = yield* resign(
        currentClaims.replace(/"scopes":\[[^\]]*\]/, '"scopes":["access:write"]'),
      );

      expect((yield* sessions.verify(issued.token)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(legacyToken)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(editedToken)).scopes).toEqual(legacyScopes);
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect("uses the configured default lifetime for client sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({ subject: "long-lived-browser" });

      yield* TestClock.adjust(Duration.days(364));
      const stillValid = yield* sessions.verify(issued.token);
      expect(stillValid.sessionId).toBe(issued.sessionId);

      yield* TestClock.adjust(Duration.days(2));
      const expired = yield* Effect.flip(sessions.verify(issued.token));
      expect(expired._tag).toBe("SessionTokenExpiredError");
    }).pipe(
      Effect.provide(
        Layer.merge(layerSessionStore({ clientSessionTtl: Duration.days(365) }), TestClock.layer()),
      ),
    ),
  );

  it.effect("atomically replaces active sessions with the same subject and method", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const browser = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "browser-session-cookie",
      });
      const [firstBearer, secondBearer] = yield* Effect.all(
        [
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
        ],
        { concurrency: "unbounded" },
      );

      const active = yield* sessions.listActive();
      const bearerVerification = yield* Effect.all([
        sessions.verify(firstBearer.token).pipe(Effect.option),
        sessions.verify(secondBearer.token).pipe(Effect.option),
      ]);

      expect(active).toHaveLength(2);
      expect(active.find((entry) => entry.sessionId === browser.sessionId)).toBeDefined();
      expect(
        active.filter(
          (entry) =>
            entry.subject === "desktop-bootstrap" && entry.method === "bearer-access-token",
        ),
      ).toHaveLength(1);
      expect(bearerVerification.filter(Option.isSome)).toHaveLength(1);
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("keeps the previous desktop session valid when replacement fails", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const previous = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
      });
      yield* sql`
        CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
        BEGIN
          SELECT RAISE(ABORT, 'simulated insert failure');
        END
      `;

      const error = yield* sessions
        .issue({
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
          replaceActiveForSubjectAndMethod: true,
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SessionCredentialIssueError");
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        previous.sessionId,
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error._tag).toBe("WebSocketSessionExpiredError");
      if (error._tag === "WebSocketSessionExpiredError") {
        expect(error.sessionId).toBe(issued.sessionId);
        expect(error.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);
        expect(error.observedAt.epochMilliseconds).toBeGreaterThan(
          error.expiresAt.epochMilliseconds,
        );
      }
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("extends a session once per step and refuses one that has ended", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const step = Duration.days(1);
      const issued = yield* sessions.issue({ subject: "owner" });
      const idle = yield* sessions.issue({ subject: "owner" });
      const millis = (expiresAt: Option.Option<DateTime.Utc>) =>
        Option.getOrNull(Option.map(expiresAt, (value) => value.epochMilliseconds));
      const stored = sessions
        .listActive()
        .pipe(
          Effect.map(
            (active) =>
              active.find((entry) => entry.sessionId === issued.sessionId)?.expiresAt
                .epochMilliseconds,
          ),
        );

      // Less than a step short: the row keeps its expiry.
      const near = DateTime.toUtc(DateTime.add(issued.expiresAt, { hours: 12 }));
      expect(millis(yield* sessions.extend(issued.sessionId, near, step))).toBe(
        issued.expiresAt.epochMilliseconds,
      );
      expect(yield* stored).toBe(issued.expiresAt.epochMilliseconds);

      const renewed = DateTime.toUtc(DateTime.add(issued.expiresAt, { days: 20 }));
      expect(millis(yield* sessions.extend(issued.sessionId, renewed, step))).toBe(
        renewed.epochMilliseconds,
      );
      // A second use that read the old expiry finds the row renewed and takes its deadline.
      const overlapping = DateTime.add(renewed, { minutes: 1 });
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBe(
        renewed.epochMilliseconds,
      );
      expect(yield* stored).toBe(renewed.epochMilliseconds);

      yield* sessions.revoke(issued.sessionId);
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBeNull();

      yield* TestClock.setTime(idle.expiresAt.epochMilliseconds);
      const afterExpiry = DateTime.toUtc(DateTime.add(idle.expiresAt, { days: 30 }));
      expect(millis(yield* sessions.extend(idle.sessionId, afterExpiry, step))).toBeNull();
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({
        subject: "desktop-bootstrap",
        scopes: ["orchestration:read", "access:write"],
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        scopes: ["orchestration:read"],
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });
      const clientWebSocket = yield* sessions.issueWebSocketToken(client.sessionId);

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(administrative.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));
      const revokedClientWebSocket = yield* Effect.flip(
        sessions.verifyWebSocketToken(clientWebSocket.token),
      );

      expect(beforeRevoke).toHaveLength(2);
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === administrative.sessionId)?.client
          .deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(administrative.sessionId);
      expect(revokedClient._tag).toBe("SessionTokenRevokedError");
      if (revokedClient._tag === "SessionTokenRevokedError") {
        expect(revokedClient.sessionId).toBe(client.sessionId);
        expect(revokedClient.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
      expect(revokedClientWebSocket._tag).toBe("WebSocketSessionRevokedError");
      if (revokedClientWebSocket._tag === "WebSocketSessionRevokedError") {
        expect(revokedClientWebSocket.sessionId).toBe(client.sessionId);
        expect(revokedClientWebSocket.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect(
    "renews native-lease DPoP sessions without extending the fixed deadline and clamps exp to the hard wall",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const subject = "lazurio-native-lease:lease_0123456789abcdef_fixedwall";
        const issuedAt = (yield* DateTime.now).epochMilliseconds;
        const hardWall = issuedAt + Duration.toMillis(Duration.hours(8));
        const issued = yield* sessions.issue({
          subject,
          method: "dpop-access-token",
          proofKeyThumbprint: "native-proof-key",
          ttl: Duration.hours(1),
          renewalWindow: Duration.hours(8),
          client: { label: "Lazurio App", deviceType: "desktop" },
        });
        const invalidated = yield* Deferred.make<void>();
        const watcher = yield* sessions
          .awaitInvalidation(issued.sessionId, "native-proof-key")
          .pipe(
            Effect.andThen(Deferred.succeed(invalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );

        const rowExpiry = () =>
          sessions
            .listActive()
            .pipe(
              Effect.map(
                (active) =>
                  active.find((entry) => entry.sessionId === issued.sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );
        expect(yield* rowExpiry()).toBe(hardWall);

        // Renew mid-window: token gets 1h, row expiry NEVER moves past hardWall.
        yield* TestClock.adjust(Duration.hours(3));
        const midRenewed = yield* sessions.renew(issued.token, {
          proofKeyThumbprint: "native-proof-key",
          ttl: Duration.hours(1),
          renewalWindow: Duration.days(30),
          consumeProof: Effect.void,
        });
        expect(midRenewed.expiresAt.epochMilliseconds).toBe(
          issuedAt + Duration.toMillis(Duration.hours(4)),
        );
        expect(yield* rowExpiry()).toBe(hardWall);

        // Renew near the hard wall: token exp is clamped to hardWall.
        yield* TestClock.adjust(Duration.minutes(270)); // t = 7h30m
        const clamped = yield* sessions.renew(midRenewed.token, {
          proofKeyThumbprint: "native-proof-key",
          ttl: Duration.hours(1),
          renewalWindow: Duration.days(30),
          consumeProof: Effect.void,
        });
        expect(clamped.expiresAt.epochMilliseconds).toBe(hardWall);
        expect((yield* sessions.verify(clamped.token)).expiresAt?.epochMilliseconds).toBe(hardWall);
        expect(yield* rowExpiry()).toBe(hardWall);
        expect(yield* Deferred.isDone(invalidated)).toBe(false);

        // At hardWall, socket invalidates and renewal fails with SessionTokenExpiredError.
        yield* TestClock.adjust(Duration.minutes(30)); // t = 8h00m
        yield* Fiber.join(watcher);
        const expiredError = yield* sessions
          .renew(clamped.token, {
            proofKeyThumbprint: "native-proof-key",
            ttl: Duration.hours(1),
            renewalWindow: Duration.days(30),
            consumeProof: Effect.die("Must not consume proof after hard wall."),
          })
          .pipe(Effect.flip);
        expect(expiredError._tag).toBe("SessionTokenExpiredError");
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect(
    "rejects native-lease DPoP renewal on pre-existing or concurrent revocation and expiry",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const issueLease = (suffix: string) =>
          sessions.issue({
            subject: `lazurio-native-lease:lease_0123456789abcdef_${suffix}`,
            method: "dpop-access-token",
            proofKeyThumbprint: `proof-${suffix}`,
            ttl: Duration.hours(1),
            renewalWindow: Duration.hours(2),
            client: { label: "Lazurio App", deviceType: "desktop" },
          });

        // 1. Revoked before renew -> SessionTokenRevokedError before consuming proof.
        const preRevoked = yield* issueLease("prerevoked");
        yield* sessions.revoke(preRevoked.sessionId);
        const preRevokedErr = yield* sessions
          .renew(preRevoked.token, {
            proofKeyThumbprint: "proof-prerevoked",
            ttl: Duration.hours(1),
            renewalWindow: Duration.days(30),
            consumeProof: Effect.die("Must not consume proof on revoked session."),
          })
          .pipe(Effect.flip);
        expect(preRevokedErr._tag).toBe("SessionTokenRevokedError");

        // 2. Revoked concurrently while consumeProof runs -> SessionTokenNotRenewableError.
        const raceRevoked = yield* issueLease("racerevoked");
        const raceRevokedErr = yield* sessions
          .renew(raceRevoked.token, {
            proofKeyThumbprint: "proof-racerevoked",
            ttl: Duration.hours(1),
            renewalWindow: Duration.days(30),
            consumeProof: sessions.revoke(raceRevoked.sessionId).pipe(Effect.asVoid, Effect.orDie),
          })
          .pipe(Effect.flip);
        expect(raceRevokedErr._tag).toBe("SessionTokenNotRenewableError");

        // 3. Hard wall crossed while consumeProof runs -> SessionTokenNotRenewableError.
        const raceExpired = yield* issueLease("raceexpired");
        yield* TestClock.adjust(Duration.minutes(119));
        const raceExpiredErr = yield* sessions
          .renew(raceExpired.token, {
            proofKeyThumbprint: "proof-raceexpired",
            ttl: Duration.hours(1),
            renewalWindow: Duration.days(30),
            consumeProof: TestClock.adjust(Duration.minutes(2)),
          })
          .pipe(Effect.flip);
        expect(raceExpiredErr._tag).toBe("SessionTokenNotRenewableError");
      }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect(
    "keeps a short native-lease socket open across lease-extend, clamps DPoP renew to the extended deadline, and closes automatically when extension stops",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        // Anchor TestClock ahead of real wall clock so SQLite execution-time `unixepoch('now')`
        // does not override the deterministic TestClock timeline in this unit test.
        const baseTimeMs = Date.UTC(2099, 0, 1, 0, 0, 0, 0);
        yield* TestClock.setTime(baseTimeMs);

        const leaseId = "lease_0123456789abcdef_extensible";
        const subject = `lazurio-native-lease:${leaseId}`;
        const initialDeadlineMs = baseTimeMs + 240 * 1_000;
        const extendedDeadlineMs = baseTimeMs + 400 * 1_000;

        const issued = yield* sessions.issue({
          subject,
          method: "dpop-access-token",
          proofKeyThumbprint: "native-extend-key",
          ttl: Duration.seconds(240),
          renewalWindow: Duration.seconds(240),
          sessionExpiresAt: Option.getOrThrow(DateTime.make(initialDeadlineMs)),
          client: { label: "Lazurio App", deviceType: "desktop" },
        });
        const invalidated = yield* Deferred.make<void>();
        const watcher = yield* sessions
          .awaitInvalidation(issued.sessionId, "native-extend-key")
          .pipe(
            Effect.andThen(Deferred.succeed(invalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );

        const rowExpiry = () =>
          sessions
            .listActive()
            .pipe(
              Effect.map(
                (active) =>
                  active.find((entry) => entry.sessionId === issued.sessionId)?.expiresAt
                    .epochMilliseconds,
              ),
            );
        expect(yield* rowExpiry()).toBe(initialDeadlineMs);

        // At T+180s, extend the lease in place to T+400s (+220s ahead of now <= 300s).
        yield* TestClock.adjust(Duration.seconds(180));
        const ext = yield* extendNativeLeaseSessions({
          leaseId,
          expiresAt: Option.getOrThrow(DateTime.make(extendedDeadlineMs)),
        });
        expect(ext.matched).toBe(1);
        expect(ext.extended).toBe(1);

        // Cross T+240s: awaitInvalidation re-reads SQLite and stays OPEN!
        yield* TestClock.adjust(Duration.seconds(70)); // T+250s
        expect(yield* Deferred.isDone(invalidated)).toBe(false);

        // DPoP renew issues a fresh token clamped to T+400s WITHOUT extending auth_sessions.expires_at!
        const renewed = yield* sessions.renew(issued.token, {
          proofKeyThumbprint: "native-extend-key",
          ttl: Duration.hours(1),
          renewalWindow: Duration.days(30),
          consumeProof: Effect.void,
        });
        expect(renewed.expiresAt.epochMilliseconds).toBe(extendedDeadlineMs);
        expect((yield* sessions.verify(renewed.token)).expiresAt?.epochMilliseconds).toBe(
          extendedDeadlineMs,
        );
        expect(yield* rowExpiry()).toBe(extendedDeadlineMs);

        // Just before T+400s: still open.
        yield* TestClock.adjust(Duration.millis(150 * 1_000 - 1));
        expect(yield* Deferred.isDone(invalidated)).toBe(false);

        // At T+400s with no further lease-extend (and NO revoke call): socket closes automatically!
        yield* TestClock.adjust(Duration.millis(1));
        yield* Fiber.join(watcher);
        expect(yield* Deferred.isDone(invalidated)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect(
    "closes a short native-lease socket automatically at T+240s when lease-extend is never called (fail-closed without revoke)",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        // Anchor TestClock ahead of real wall clock so SQLite execution-time `unixepoch('now')`
        // does not override the deterministic TestClock timeline in this unit test.
        const baseTimeMs = Date.UTC(2099, 0, 1, 0, 0, 0, 0);
        yield* TestClock.setTime(baseTimeMs);

        const initialDeadlineMs = baseTimeMs + 240 * 1_000;
        const issued = yield* sessions.issue({
          subject: "lazurio-native-lease:lease_0123456789abcdef_failclosed",
          method: "dpop-access-token",
          proofKeyThumbprint: "native-failclosed-key",
          ttl: Duration.seconds(240),
          renewalWindow: Duration.seconds(240),
          sessionExpiresAt: Option.getOrThrow(DateTime.make(initialDeadlineMs)),
          client: { label: "Lazurio App", deviceType: "desktop" },
        });
        const invalidated = yield* Deferred.make<void>();
        const watcher = yield* sessions
          .awaitInvalidation(issued.sessionId, "native-failclosed-key")
          .pipe(
            Effect.andThen(Deferred.succeed(invalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );

        yield* TestClock.adjust(Duration.millis(240 * 1_000 - 1));
        expect(yield* Deferred.isDone(invalidated)).toBe(false);

        // Cross T+240s without ever calling revoke or lease-extend: closes automatically!
        yield* TestClock.adjust(Duration.millis(1));
        yield* Fiber.join(watcher);
        expect(yield* Deferred.isDone(invalidated)).toBe(true);
        expect((yield* sessions.verify(issued.token).pipe(Effect.flip))._tag).toBe(
          "SessionTokenExpiredError",
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );
});
