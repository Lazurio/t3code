/**
 * Lazurio overlay: proves v0.1.14 DPoP pairing, ticket, WS upgrade, and renewal behind the
 * workspace gateway's APPLICATION_PUBLIC_PATHS and Caddy forwarding headers.
 */
// @effect-diagnostics nodeBuiltinImport:off - sends raw HTTP/1.1 requests with explicit Host and X-Forwarded-Proto headers over loopback TCP.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { layerServerEnvironmentHttpApi } from "../http.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PeerLinkPolicy from "./peerLinkPolicy.ts";

// Mirror of APPLICATION_PUBLIC_PATHS in HumanAndMachine-ai/Machines workloads/workspace-vm/routes.ts.
const GATEWAY_ADMITS = new Set([
  "GET /.well-known/t3/environment",
  "POST /oauth/token",
  "GET /api/auth/session",
  "POST /api/auth/websocket-ticket",
  "POST /api/auth/websocket-ticket/rpc",
]);
const EXTERNAL_HOST = "t3code.workspace.example.test";
const EXTERNAL_ORIGIN = `https://${EXTERNAL_HOST}`;

class GatewayPairingApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth) {}

interface GatewayResponse {
  readonly status: number;
  readonly body: unknown;
}

/**
 * Simulates Caddy's `publicHandler` reverse proxy on `https://${EXTERNAL_HOST}` forwarding an
 * admitted request to the loopback T3 HTTP/1.1 server on `127.0.0.1:${port}`, preserving the
 * external `Host` header, setting `X-Forwarded-Proto: https`, forwarding `Authorization` and
 * `DPoP`, and stripping gateway identity headers.
 */
const forwardThroughGateway = (
  port: number,
  input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly formBody?: URLSearchParams;
    readonly forwardedProto?: string | undefined;
    readonly forwardedHost?: string;
  },
): Promise<GatewayResponse> => {
  const pathname = new URL(input.path, EXTERNAL_ORIGIN).pathname;
  const route = `${input.method} ${pathname}`;
  const isWsUpgrade =
    input.method === "GET" &&
    pathname === "/ws" &&
    new URL(input.path, EXTERNAL_ORIGIN).searchParams.has("wsTicket");
  if (!GATEWAY_ADMITS.has(route) && !isWsUpgrade) {
    return Promise.resolve({ status: 302, body: null });
  }
  const headers: Record<string, string> = {
    ...input.headers,
    host: input.forwardedHost ?? EXTERNAL_HOST,
  };
  delete headers["x-auth-request-user"];
  delete headers["x-auth-request-email"];
  if (input.forwardedProto !== undefined) {
    headers["x-forwarded-proto"] = input.forwardedProto;
  }
  const payload = input.formBody?.toString();
  if (payload !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = String(Buffer.byteLength(payload));
  }
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method: input.method,
        path: input.path,
        headers,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // Leave non-JSON body text intact for diagnostics.
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
};

// Real wall-clock time is required because the live HTTP server verifies DPoP proofs against its
// own wall clock.
it.live(
  "real v0.1.14 server completes DPoP pairing, ticket, WS upgrade, and renewal behind the workspace gateway",
  () => {
    const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        mode: "web" as const,
        externalOrigin: new URL(EXTERNAL_ORIGIN),
      })),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-workspace-gateway-dpop-" }),
      ),
      Layer.provide(layerPlatform),
    );
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerPlatform),
    );
    const layerPeerLinkPolicy = PeerLinkPolicy.layer.pipe(Layer.provide(layerPlatform));
    const layerEnvironment = ServerEnvironment.layer.pipe(
      Layer.provide(layerPeerLinkPolicy),
      Layer.provide(layerSecretStore),
      Layer.provide(layerConfig),
      Layer.provide(layerPlatform),
    );
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(layerPeerLinkPolicy),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(layerSecretStore),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
      Layer.provide(layerPlatform),
    );
    const layerWsUpgradeProbe = HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* auth.authenticateWebSocketUpgrade(request, "rpc");
        return HttpServerResponse.jsonUnsafe({
          method: session.method,
          scopes: session.scopes,
        });
      }),
    );
    const layerServer = HttpRouter.serve(
      Layer.mergeAll(
        HttpApiBuilder.layer(GatewayPairingApi).pipe(
          Layer.provide(layerServerEnvironmentHttpApi),
          Layer.provide(AuthHttp.layer),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
        ),
        layerWsUpgradeProbe,
      ),
      { disableListenLog: true, disableLogger: true },
    ).pipe(
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(layerAuth),
      Layer.provideMerge(layerSecretStore),
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
      Layer.provide(layerConfig),
      Layer.provide(layerPlatform),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const address = (yield* HttpServer.HttpServer).address;
        if (typeof address === "string" || !("port" in address)) {
          return yield* Effect.die(`expected TCP address, got ${String(address)}`);
        }
        const port = address.port;
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const pairing = yield* serverAuth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });
        const key = makeDpopKey();
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const exchangeUrl = `${EXTERNAL_ORIGIN}/oauth/token`;
        const ticketUrl = `${EXTERNAL_ORIGIN}/api/auth/websocket-ticket/rpc`;

        const { initialToken, initialTicket, renewedToken, renewedTicket } = yield* Effect.promise(
          async () => {
            // 1. Descriptor advertises v0.1.14 protocol and accessTokenRenewal.
            const descriptorResponse = await forwardThroughGateway(port, {
              method: "GET",
              path: "/.well-known/t3/environment",
              forwardedProto: "https",
            });
            expect(descriptorResponse.status).toBe(200);
            const descriptor = descriptorResponse.body as {
              orchestrationProtocolVersion: number;
              capabilities: { accessTokenRenewal?: boolean };
            };
            expect(descriptor.orchestrationProtocolVersion).toBe(ORCHESTRATION_PROTOCOL_VERSION);
            expect(descriptor.capabilities.accessTokenRenewal).toBe(true);

            // 2. Negative check: dropping X-Forwarded-Proto or rewriting Host fails DPoP htu check.
            const wrongProto = await forwardThroughGateway(port, {
              method: "POST",
              path: "/oauth/token",
              forwardedProto: undefined,
              headers: {
                dpop: key.sign({ method: "POST", url: exchangeUrl, token: "", iat }),
              },
              formBody: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: pairing.credential,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            });
            expect(wrongProto.status).toBe(401);
            expect(wrongProto.body).toMatchObject({ dpopFailureReason: "request_mismatch" });

            const wrongHost = await forwardThroughGateway(port, {
              method: "POST",
              path: "/oauth/token",
              forwardedProto: "https",
              forwardedHost: "127.0.0.1",
              headers: {
                dpop: key.sign({ method: "POST", url: exchangeUrl, token: "", iat }),
              },
              formBody: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: pairing.credential,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            });
            expect(wrongHost.status).toBe(401);
            expect(wrongHost.body).toMatchObject({ dpopFailureReason: "request_mismatch" });

            // 3. Initial DPoP bootstrap exchange succeeds when gateway forwards Host + X-Forwarded-Proto.
            const exchanged = await forwardThroughGateway(port, {
              method: "POST",
              path: "/oauth/token",
              forwardedProto: "https",
              headers: {
                dpop: key.sign({ method: "POST", url: exchangeUrl, token: "", iat }),
              },
              formBody: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: pairing.credential,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            });
            expect(exchanged.status).toBe(200);
            const issued = exchanged.body as {
              access_token: string;
              token_type: string;
            };
            expect(issued.token_type).toBe("DPoP");

            // 4. RPC WebSocket ticket minting with DPoP-bound access token succeeds.
            const firstTicketResponse = await forwardThroughGateway(port, {
              method: "POST",
              path: "/api/auth/websocket-ticket/rpc",
              forwardedProto: "https",
              headers: {
                authorization: `DPoP ${issued.access_token}`,
                dpop: key.sign({
                  method: "POST",
                  url: ticketUrl,
                  token: issued.access_token,
                  iat,
                }),
              },
            });
            expect(firstTicketResponse.status).toBe(200);
            const firstTicket = firstTicketResponse.body as { ticket: string };

            // 5. DPoP access-token renewal through POST /oauth/token rotates the token.
            const renewedResponse = await forwardThroughGateway(port, {
              method: "POST",
              path: "/oauth/token",
              forwardedProto: "https",
              headers: {
                dpop: key.sign({ method: "POST", url: exchangeUrl, token: "", iat }),
              },
              formBody: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: issued.access_token,
                subject_token_type: AuthAccessTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            });
            expect(renewedResponse.status).toBe(200);
            const renewed = renewedResponse.body as {
              access_token: string;
              token_type: string;
            };
            expect(renewed.token_type).toBe("DPoP");
            expect(renewed.access_token).not.toBe(issued.access_token);

            // 6. Renewed DPoP token mints a new RPC WebSocket ticket through the gateway.
            const secondTicketResponse = await forwardThroughGateway(port, {
              method: "POST",
              path: "/api/auth/websocket-ticket/rpc",
              forwardedProto: "https",
              headers: {
                authorization: `DPoP ${renewed.access_token}`,
                dpop: key.sign({
                  method: "POST",
                  url: ticketUrl,
                  token: renewed.access_token,
                  iat,
                }),
              },
            });
            expect(secondTicketResponse.status).toBe(200);
            const secondTicket = secondTicketResponse.body as { ticket: string };

            return {
              initialToken: issued.access_token,
              initialTicket: firstTicket.ticket,
              renewedToken: renewed.access_token,
              renewedTicket: secondTicket.ticket,
            };
          },
        );

        expect(renewedToken).not.toBe(initialToken);
        // 7. WebSocket upgrades carrying wsTicket + dpop query parameter succeed behind the gateway
        // over the same real loopback HTTP/1.1 socket with Host + X-Forwarded-Proto: https.
        yield* Effect.promise(async () => {
          for (const ticket of [initialTicket, renewedTicket]) {
            const upgradeProof = key.sign({
              method: "GET",
              url: `${EXTERNAL_ORIGIN}/ws`,
              token: ticket,
              iat,
            });
            const wsResponse = await forwardThroughGateway(port, {
              method: "GET",
              path: `/ws?wsTicket=${encodeURIComponent(ticket)}&dpop=${encodeURIComponent(upgradeProof)}`,
              forwardedProto: "https",
            });
            expect(wsResponse.status).toBe(200);
            expect(wsResponse.body).toEqual({
              method: "dpop-access-token",
              scopes: ["orchestration:read", "orchestration:operate"],
            });
          }
        });
      }).pipe(Effect.provide(layerServer)),
    );
  },
);
