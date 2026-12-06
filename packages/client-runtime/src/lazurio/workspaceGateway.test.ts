import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { DpopPublicJwk, verifyDpopProof } from "@t3tools/shared/dpop";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import type { NetworkStatus } from "../connection/model.ts";
import { preparePairingRegistration } from "../connection/onboarding.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as DpopProof from "../relay/dpopProof.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";

// Copy of APPLICATION_PUBLIC_PATHS in HumanAndMachine-ai/Machines
// workloads/workspace-vm/routes.ts (root decision 0157); change both together.
// Every other request gets a 302 to the gateway sign-in.
const GATEWAY_ADMITS = [
  "GET /.well-known/t3/environment",
  "POST /oauth/token",
  "GET /api/auth/session",
  "POST /api/auth/websocket-ticket",
  "POST /api/auth/websocket-ticket/rpc",
] as const;
const GATEWAY_WEBSOCKET = { path: "/ws", query: "wsTicket" } as const;
const GATEWAY_BEFORE_RPC_TICKET = GATEWAY_ADMITS.filter((route) => !route.endsWith("/rpc"));

const HOST = "t3code.workspace.example.test";
const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1_000);

const decodePublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

const cryptoLayer = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

// Mirrors the web/desktop adapter: a real P-256 key signing RFC 9449 ES256 DPoP proofs.
const webCryptoDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: Effect.gen(function* () {
    const signature = yield* Signature.Signature;
    const pair = yield* Effect.promise(
      () =>
        crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
          "sign",
          "verify",
        ]) as Promise<CryptoKeyPair>,
    );
    const publicJwk = yield* Effect.promise(() =>
      crypto.subtle.exportKey("jwk", pair.publicKey),
    ).pipe(Effect.flatMap(decodePublicJwk), Effect.orDie);
    const privateKey = yield* Signature.privateKeyFromCryptoKey(
      Signature.ecdsaP256,
      pair.privateKey,
    ).pipe(Effect.orDie);
    return {
      publicJwk,
      sign: (data) => signature.sign(privateKey, data).pipe(Effect.orDie),
    } satisfies DpopProof.DpopProofKey;
  }),
}).pipe(Layer.provide(cryptoLayer));

// Pairing only asks the registry whether the address is known; nothing is saved here.
const registryAcceptingAnyAddress = Layer.unwrap(
  Effect.gen(function* () {
    return Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
      entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
        new Map(),
      ),
      networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
      assertKnownAddress: () => Effect.void,
    });
  }),
);

interface GatewayOptions {
  readonly admits?: ReadonlyArray<string>;
  readonly accessTokenRenewal?: boolean;
  readonly dpopSigner?: Layer.Layer<ManagedRelay.ManagedRelayDpopSigner>;
  readonly stripDpopOnRoutes?: ReadonlyArray<string>;
}

const headerValue = (headers: RequestInit["headers"], name: string): string | undefined => {
  if (headers === undefined) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === target)?.[1];
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === target);
  return entry?.[1];
};

const gateway = (options: GatewayOptions = {}) => {
  const admits = options.admits ?? GATEWAY_ADMITS;
  const accessTokenRenewal = options.accessTokenRenewal ?? false;
  const reached: Array<string> = [];
  const refused: Array<string> = [];
  const tokenExchanges: Array<{
    readonly subjectTokenType: string | null;
    readonly subjectToken: string | null;
    readonly hasDpop: boolean;
    readonly forwardedHost: string;
  }> = [];
  const seenJtis = new Set<string>();
  let boundThumbprint: string | undefined;
  let tokenCounter = 0;
  let ticketCounter = 0;
  const issuedAccessTokens = new Set<string>();

  const dpopUnauthorized = (dpopFailureReason?: string) =>
    Response.json(
      {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        ...(dpopFailureReason === undefined ? {} : { dpopFailureReason }),
        traceId: "t",
      },
      { status: 401, headers: { "www-authenticate": "DPoP" } },
    );

  const answerRequest = async (url: URL, init: RequestInit): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    const route = `${method} ${url.pathname}`;
    const dpop = options.stripDpopOnRoutes?.includes(route)
      ? undefined
      : headerValue(init.headers, "dpop");
    const authorization = headerValue(init.headers, "authorization");
    switch (route) {
      case "GET /.well-known/t3/environment":
        return Response.json({
          environmentId: "environment-workspace",
          label: "Example / Workspace",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.14-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: {
            repositoryIdentity: true,
            ...(accessTokenRenewal ? { accessTokenRenewal: true } : {}),
          },
        });
      case "POST /oauth/token": {
        const bodyText =
          typeof init.body === "string"
            ? init.body
            : init.body instanceof URLSearchParams
              ? init.body.toString()
              : await new Response(init.body).text();
        const form = new URLSearchParams(bodyText);
        const subjectTokenType = form.get("subject_token_type");
        const subjectToken = form.get("subject_token");
        tokenExchanges.push({
          subjectTokenType,
          subjectToken,
          hasDpop: dpop !== undefined,
          forwardedHost: url.host,
        });
        if (subjectTokenType === AuthAccessTokenType) {
          if (dpop === undefined || boundThumbprint === undefined) {
            return dpopUnauthorized("invalid_proof");
          }
          if (subjectToken === null || !issuedAccessTokens.has(subjectToken)) {
            return dpopUnauthorized();
          }
          const verified = verifyDpopProof({
            proof: dpop,
            method: "POST",
            url: `https://${url.host}${url.pathname}`,
            nowEpochSeconds: NOW_SECONDS,
            expectedThumbprint: boundThumbprint,
          });
          if (!verified.ok || seenJtis.has(verified.jti)) {
            return dpopUnauthorized("invalid_proof");
          }
          seenJtis.add(verified.jti);
          const renewed = `dpop-access-token-${++tokenCounter}`;
          issuedAccessTokens.add(renewed);
          return Response.json({
            access_token: renewed,
            issued_token_type: AuthAccessTokenType,
            token_type: "DPoP",
            expires_in: 3600,
            scope: "orchestration:read",
          });
        }
        if (subjectTokenType !== AuthEnvironmentBootstrapTokenType) {
          return Response.json({ code: "invalid_request" }, { status: 400 });
        }
        if (dpop !== undefined) {
          const verified = verifyDpopProof({
            proof: dpop,
            method: "POST",
            url: `https://${url.host}${url.pathname}`,
            nowEpochSeconds: NOW_SECONDS,
          });
          if (!verified.ok) {
            return dpopUnauthorized("invalid_proof");
          }
          boundThumbprint = verified.thumbprint;
          const accessToken = `dpop-access-token-${++tokenCounter}`;
          issuedAccessTokens.add(accessToken);
          return Response.json({
            access_token: accessToken,
            issued_token_type: AuthAccessTokenType,
            token_type: "DPoP",
            expires_in: 3600,
            scope: "orchestration:read",
          });
        }
        return Response.json({
          access_token: "access-token",
          issued_token_type: AuthAccessTokenType,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "orchestration:read",
        });
      }
      case "GET /api/auth/session":
        return Response.json({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token", "dpop-access-token"],
            sessionCookieName: "t3_session",
          },
          scopes: ["orchestration:read"],
          sessionMethod: boundThumbprint ? "dpop-access-token" : "bearer-access-token",
        });
      default: {
        if (authorization?.startsWith("DPoP ")) {
          const token = authorization.slice("DPoP ".length).trim();
          if (!issuedAccessTokens.has(token) || boundThumbprint === undefined) {
            return dpopUnauthorized();
          }
          const verified = verifyDpopProof({
            proof: dpop,
            method: "POST",
            url: `https://${url.host}${url.pathname}`,
            nowEpochSeconds: NOW_SECONDS,
            expectedThumbprint: boundThumbprint,
            expectedAccessToken: token,
          });
          if (!verified.ok || seenJtis.has(verified.jti)) {
            return dpopUnauthorized("invalid_proof");
          }
          seenJtis.add(verified.jti);
        }
        return Response.json({
          ticket: `ws-ticket-${++ticketCounter}`,
          expiresAt: "2026-05-01T12:05:00.000Z",
        });
      }
    }
  };

  const fetchFn = ((input, init = {}) => {
    const url = new URL(String(input));
    const route = `${(init.method ?? "GET").toUpperCase()} ${url.pathname}`;
    if (url.host !== HOST || !admits.includes(route)) {
      refused.push(route);
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: `https://${HOST}/oauth2/start` } }),
      );
    }
    reached.push(route);
    return answerRequest(url, init);
  }) satisfies typeof fetch;

  // Signed out of T3 Connect: a direct connection must not use the relay.
  const signerLayer = options.dpopSigner ?? Layer.mock(ManagedRelay.ManagedRelayDpopSigner)({});
  const layer = RemoteEnvironmentAuthorization.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        RpcHttp.layerRemoteHttpClient(fetchFn),
        signerLayer,
        Layer.mock(ManagedRelay.ManagedRelayClient)({ relayUrl: "https://relay.invalid" }),
        Layer.mock(ClientCapabilities.CloudSession)({ identity: Effect.succeedNone }),
        Layer.mock(ClientCapabilities.RelayDeviceIdentity)({}),
        Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({}),
        ConnectionCredentialStore.layerMemory(),
        registryAcceptingAnyAddress,
        Layer.succeed(
          ClientCapabilities.ClientPresentation,
          ClientCapabilities.ClientPresentation.of({
            metadata: { label: "T3 Code Test", deviceType: "desktop", os: "Test OS" },
          }),
        ),
      ),
    ),
  );
  return {
    reached,
    refused,
    tokenExchanges,
    boundThumbprint: () => boundThumbprint,
    layer,
  };
};

// What a desktop or mobile client without a DPoP signer (or on an older server) does with a
// pairing link to a hosted Environment: redeem it for a bearer token, then authorize the socket.
const pairAndConnectBearer = Effect.gen(function* () {
  const registration = yield* preparePairingRegistration({
    host: HOST,
    pairingCode: "pairing-token",
  });
  if (
    registration._tag !== "BearerConnectionRegistration" ||
    registration.credential._tag !== "BearerConnectionCredential"
  ) {
    return yield* Effect.die(`unexpected registration ${registration._tag}`);
  }
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  return yield* remote.authorizeBearer({
    expectedEnvironmentId: registration.target.environmentId,
    httpBaseUrl: registration.profile.httpBaseUrl,
    wsBaseUrl: registration.profile.wsBaseUrl,
    bearerToken: registration.credential.token,
    connectionMethod: "direct",
  });
});

describe("pairing through a Lazurio workspace gateway", () => {
  it.effect(
    "pairs with DPoP, opens the socket, and renews the token through the gateway on a v0.1.14 descriptor",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { reached, refused, tokenExchanges, boundThumbprint, layer } = gateway({
          accessTokenRenewal: true,
          dpopSigner: webCryptoDpopSigner,
        });
        const result = yield* Effect.gen(function* () {
          const registration = yield* preparePairingRegistration({
            host: HOST,
            pairingCode: "pairing-token",
          });
          if (
            registration._tag !== "BearerConnectionRegistration" ||
            registration.credential._tag !== "DpopConnectionCredential"
          ) {
            return yield* Effect.die(
              `expected DPoP registration, got ${registration._tag}/${registration.credential._tag}`,
            );
          }
          const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
          yield* credentials.put(registration.profile.connectionId, registration.credential);

          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const initial = yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: registration.target.environmentId,
            connectionId: registration.profile.connectionId,
            httpBaseUrl: registration.profile.httpBaseUrl,
            wsBaseUrl: registration.profile.wsBaseUrl,
          });

          // Force renewal through POST /oauth/token with subject_token_type=access_token + DPoP.
          const renewedHttp = yield* remote.authorizeDirectDpopHttp(
            {
              connectionId: registration.profile.connectionId,
              httpBaseUrl: registration.profile.httpBaseUrl,
            },
            registration.credential.accessToken,
          );
          const storedAfterRenewal = yield* credentials.get(registration.profile.connectionId);
          const afterRenewal = yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: registration.target.environmentId,
            connectionId: registration.profile.connectionId,
            httpBaseUrl: registration.profile.httpBaseUrl,
            wsBaseUrl: registration.profile.wsBaseUrl,
          });
          return {
            initialToken: registration.credential.accessToken,
            initialSocketUrl: initial.socketUrl,
            renewedToken: renewedHttp.accessToken,
            storedAfterRenewal,
            renewedSocketUrl: afterRenewal.socketUrl,
          };
        }).pipe(Effect.provide(layer));

        const thumbprint = boundThumbprint();
        if (thumbprint === undefined) {
          return yield* Effect.die("expected DPoP thumbprint");
        }
        expect(result.renewedToken).not.toBe(result.initialToken);
        expect(
          Option.isSome(result.storedAfterRenewal) &&
            result.storedAfterRenewal.value._tag === "DpopConnectionCredential" &&
            result.storedAfterRenewal.value.accessToken,
        ).toBe(result.renewedToken);

        for (const [socketHref, expectedTicket] of [
          [result.initialSocketUrl, "ws-ticket-1"],
          [result.renewedSocketUrl, "ws-ticket-2"],
        ] as const) {
          const socket = new URL(socketHref);
          expect(socket.host).toBe(HOST);
          expect(socket.pathname).toBe(GATEWAY_WEBSOCKET.path);
          expect(socket.searchParams.get(GATEWAY_WEBSOCKET.query)).toBe(expectedTicket);
          const upgradeProof = socket.searchParams.get("dpop");
          expect(
            verifyDpopProof({
              proof: upgradeProof ?? undefined,
              method: "GET",
              url: `https://${HOST}${GATEWAY_WEBSOCKET.path}`,
              nowEpochSeconds: NOW_SECONDS,
              expectedThumbprint: thumbprint,
              expectedAccessToken: expectedTicket,
            }),
          ).toMatchObject({ ok: true, thumbprint });
        }

        expect(refused).toEqual([]);
        expect(reached).toContain("POST /oauth/token");
        expect(reached).toContain("POST /api/auth/websocket-ticket/rpc");
        expect(tokenExchanges).toEqual([
          {
            subjectTokenType: AuthEnvironmentBootstrapTokenType,
            subjectToken: "pairing-token",
            hasDpop: true,
            forwardedHost: HOST,
          },
          {
            subjectTokenType: AuthAccessTokenType,
            subjectToken: result.initialToken,
            hasDpop: true,
            forwardedHost: HOST,
          },
        ]);
      }),
  );

  it.effect(
    "fails direct DPoP authorization when the gateway strips the DPoP header on ticket and renewal requests",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { layer } = gateway({
          accessTokenRenewal: true,
          dpopSigner: webCryptoDpopSigner,
          stripDpopOnRoutes: ["POST /api/auth/websocket-ticket/rpc"],
        });
        const error = yield* Effect.gen(function* () {
          const registration = yield* preparePairingRegistration({
            host: HOST,
            pairingCode: "pairing-token",
          });
          const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
          yield* credentials.put(registration.profile.connectionId, registration.credential);
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote
            .authorizeDirectDpop({
              expectedEnvironmentId: registration.target.environmentId,
              connectionId: registration.profile.connectionId,
              httpBaseUrl: registration.profile.httpBaseUrl,
              wsBaseUrl: registration.profile.wsBaseUrl,
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layer));
        expect(error._tag).toBe("ConnectionBlockedError");
        expect(error.reason).toBe("authentication");
      }),
  );

  it.effect("reaches the socket with only requests the gateway admits (bearer fallback)", () =>
    Effect.gen(function* () {
      const { reached, refused, layer } = gateway();
      const authorized = yield* pairAndConnectBearer.pipe(Effect.provide(layer));
      const socket = new URL(authorized.socketUrl);
      expect(socket.host).toBe(HOST);
      expect(socket.pathname).toBe(GATEWAY_WEBSOCKET.path);
      expect(socket.searchParams.get(GATEWAY_WEBSOCKET.query)).toBe("ws-ticket-1");
      expect(refused).toEqual([]);
      expect(reached).toContain("POST /api/auth/websocket-ticket/rpc");
    }),
  );

  it.effect("stops before the socket when the gateway refuses the rpc ticket", () =>
    Effect.gen(function* () {
      const { refused, layer } = gateway({ admits: GATEWAY_BEFORE_RPC_TICKET });
      yield* pairAndConnectBearer.pipe(Effect.provide(layer), Effect.flip);
      expect(refused).toEqual(["POST /api/auth/websocket-ticket/rpc"]);
    }),
  );
});
