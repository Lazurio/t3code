import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises Node HTTP and filesystem boundaries.
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthRelayConfigureScope,
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  EnvironmentHttpApi,
  AuthRelayWriteScope,
  ProviderDriverKind,
  ProviderInstanceId,
  sessionHasLegacyPermissions,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as AuthHttp from "../auth/http.ts";
import { NativeLeaseReader, nativeHash } from "./nativeLease.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { CliError, Command } from "effect/cli";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as Settings from "../serverSettings.ts";
import * as ModelRecommendationRoute from "./modelRecommendationRoute.ts";
import * as ProviderRefresh from "./providerRefresh.ts";
import * as ProviderRefreshRoute from "./providerRefreshRoute.ts";

// `t3 lazurio` is a contract: Machines checks `capabilities`, the Platform's
// `lazurio chat defaults --apply` reads `model`'s answer and the Launchpad reads `providers`'s and
// `pairing`'s. These pin their output byte for byte, and `pairing`'s as `t3 auth pairing create
// --json` prints a token of its own.

const isoOf = (epochMs: number) => DateTime.formatIso(Option.getOrThrow(DateTime.make(epochMs)));

const run = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  );
const printed = Effect.map(TestConsole.logLines, (lines) =>
  lines.filter((line): line is string => typeof line === "string"),
);
const makeBaseDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-lazurio-cli-"));
/**
 * Auth as `EnvironmentAuth.layerRuntime` builds it, on `policy` in place of the host's managed
 * policy, so a policy file on the machine running the tests cannot change them. The CLI commands
 * build their own runtime and read the host's policy as the service does.
 */
const layerAuth = (policy: ReturnType<typeof ManagedPolicy.layerTest>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(policy),
    Layer.provideMerge(Layer.merge(ServerSecretStore.layer, SqlitePersistence.layerConfig)),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
  );
// The recommendation as the Platform sends it, and as T3 prints it back.
const selectionJson =
  '{"instanceId":"codex","model":"gpt-6.1-sol","options":[{"id":"reasoningEffort","value":"high"}]}';
// The Folder exists, as Machines' T3CODE_LAZURIO_FOLDER does; the Platform sends its realpath.
const folder = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-lazurio-cli-folder-")),
);
const request = `{"folder":"${folder}","selection":${selectionJson}}`;
// The Folder's project, which the managed startup records in the overlay's own file.
const folderProject = "project-lazurio";
const writeRecord = (baseDir: string, selection: string) => {
  const directory = NodePath.join(baseDir, "userdata", "lazurio");
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(directory, "model-recommendation.json"),
    `{"projectId":"${folderProject}","selection":${selection}}`,
  );
};

/** An abandoned upload in `baseDir`'s T3 home, which config resolution logs that it removes. */
const withAbandonedUpload = (baseDir: string) =>
  Effect.gen(function* () {
    const attachmentsDir = NodePath.join(baseDir, "userdata", "attachments");
    NodeFS.mkdirSync(attachmentsDir, { recursive: true });
    const abandoned = NodePath.join(attachmentsDir, "abandoned.part");
    NodeFS.writeFileSync(abandoned, "");
    const jan2020Seconds = 1_577_836_800;
    NodeFS.utimesSync(abandoned, jan2020Seconds, jan2020Seconds);
    yield* TestClock.setTime((jan2020Seconds + 7 * 24 * 60 * 60) * 1000);
    return abandoned;
  });

/** The provider refresh as the Launchpad asks for it, and the running service's answer. */
const providersRequest = '{"providers":["codex"],"enable":true}';
const providersAnswer = {
  version: 1 as const,
  providers: [
    {
      provider: "codex" as const,
      instanceId: ProviderInstanceId.make("codex"),
      enabled: true,
      status: "ready" as const,
      auth: "authenticated" as const,
    },
  ],
};
const providerRefreshRoute = ProviderRefreshRoute.layer.pipe(
  Layer.provide(
    Layer.succeed(ProviderRefresh.ProviderRefresh, {
      // Claude alone stands for a request the service refuses: its ID holds another driver.
      refresh: (request) =>
        request.providers.includes("claude")
          ? Effect.fail(
              new ProviderRefresh.ProviderRefreshDriverMismatchError({
                mismatches: [
                  {
                    provider: "claude",
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    driver: ProviderDriverKind.make("codex"),
                  },
                ],
              }),
            )
          : Effect.succeed(providersAnswer),
    }),
  ),
);

/**
 * The overlay's routes on 127.0.0.1 over `baseDir`'s auth and settings, as the running service
 * has them: the model route, or `routes` in its place.
 */
const withLiveService = <A, E, R>(
  baseDir: string,
  body: Effect.Effect<A, E, R>,
  routes:
    | typeof ModelRecommendationRoute.layer
    | typeof providerRefreshRoute = ModelRecommendationRoute.layer,
) =>
  Effect.gen(function* () {
    const configLayer = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        host: "127.0.0.1",
        lazurioFolder: folder,
      })),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)));
    // Settings and auth read one policy, as server.ts gives them one.
    const policy = ManagedPolicy.layerTest();
    const serviceLayer = HttpRouter.serve(routes, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(
        Settings.layer.pipe(Layer.provide(Layer.merge(ServerSecretStore.layer, policy))),
      ),
      Layer.provideMerge(layerAuth(policy)),
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
      Layer.provideMerge(configLayer),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const address = (yield* HttpServer.HttpServer).address;
        if (typeof address === "string" || !("port" in address)) {
          return yield* Effect.die(`Expected a TCP address, got ${String(address)}`);
        }
        yield* persistServerRuntimeState({
          path: config.serverRuntimeStatePath,
          state: yield* makePersistedServerRuntimeState({ config, port: address.port }),
        });
        return yield* body;
      }).pipe(Effect.provide(serviceLayer)),
    );
  });

describe("t3 lazurio", () => {
  it.effect("capabilities: contract version 1, without reading any state", () =>
    Effect.gen(function* () {
      yield* run(["lazurio", "capabilities"]);
      assert.deepStrictEqual(yield* printed, [
        '{"version":1,"managedFolder":true,"modelRecommendation":true,"providerRefresh":true,"operatorPairing":true,"agentCli":true,"requestHistory":true,"threadSendIdempotency":true,"threadSendOutcome":true,"buddyThread":true,"actingSender":true,"nativeLeaseBinding":true,"nativeLeaseExtend":true,"nativeLeaseAuthorization":true}',
      ]);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "requires both lease id and absolute deadline before attempting native authorization",
    () =>
      Effect.gen(function* () {
        const base = makeBaseDir();
        for (const args of [[], ["--lease-id", "synthetic_lease_123456"]]) {
          const error = yield* Effect.flip(
            run([
              "lazurio",
              "pairing",
              "--base-dir",
              base,
              "--native-lease-authorization-v1",
              ...args,
            ]),
          );
          assert.isTrue(CliError.isCliError(error) && error._tag === "UserError");
        }
        assert.deepStrictEqual(NodeFS.readdirSync(base), []);
        assert.deepStrictEqual(yield* printed, []);
      }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("rejects imprecise v1 deadlines on both commands before opening storage", () =>
    Effect.gen(function* () {
      const now = Date.UTC(2099, 0, 1);
      yield* TestClock.setTime(now);
      const prefix = isoOf(now + 120000).slice(0, -5);
      for (const [command, flag] of [
        ["pairing", "--session-expires-at"],
        ["lease-extend", "--expires-at"],
      ] as const) {
        for (const suffix of [".0Z", ".00Z", ".0009Z", ".000000001Z", "+00:00", ".000+00:00"]) {
          const base = makeBaseDir();
          const error = yield* Effect.flip(
            run([
              "lazurio",
              command,
              "--base-dir",
              base,
              "--lease-id",
              "synthetic_lease_123456",
              "--native-lease-authorization-v1",
              flag,
              prefix + suffix,
            ]),
          );
          assert.isTrue(CliError.isCliError(error) && error._tag === "UserError");
          assert.deepStrictEqual(NodeFS.readdirSync(base), []);
        }
      }
      assert.deepStrictEqual(yield* printed, []);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("model: reads the saved model without changing or creating anything", () =>
    Effect.gen(function* () {
      const empty = makeBaseDir();
      yield* run(["lazurio", "model", "--base-dir", empty]);
      assert.deepStrictEqual(NodeFS.readdirSync(empty), []);

      // The Lazurio project's model is its override; the record holds the overlay's last write.
      const saved = makeBaseDir();
      writeRecord(saved, selectionJson);
      const settingsPath = NodePath.join(saved, "userdata", "settings.json");
      const settingsText = `{"defaultModelSelection":null,"projectSettingsOverrides":{"project-history":{"defaultModelSelection":{"instanceId":"claudeAgent","model":"claude-model"}},"${folderProject}":{"defaultModelSelection":${selectionJson}}}}`;
      NodeFS.writeFileSync(settingsPath, settingsText);
      yield* run(["lazurio", "model", "--base-dir", saved]);
      assert.strictEqual(NodeFS.readFileSync(settingsPath, "utf8"), settingsText);

      assert.deepStrictEqual(yield* printed, [
        '{"version":1,"current":null,"lastManaged":null}',
        `{"version":1,"current":${selectionJson},"lastManaged":${selectionJson}}`,
      ]);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("model: a Lazurio project without an override of its own reads as none", () =>
    Effect.gen(function* () {
      const saved = makeBaseDir();
      writeRecord(saved, "null");
      // The Environment's default is not the Lazurio project's model.
      NodeFS.writeFileSync(
        NodePath.join(saved, "userdata", "settings.json"),
        `{"defaultModelSelection":${selectionJson}}`,
      );
      yield* run(["lazurio", "model", "--base-dir", saved]);
      assert.deepStrictEqual(yield* printed, ['{"version":1,"current":null,"lastManaged":null}']);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("model <selection>: only through the running service, never offline", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const error = yield* run(["lazurio", "model", "--base-dir", baseDir, request]).pipe(
        Effect.flip,
      );
      assert.strictEqual(
        error.message,
        "The T3 service must be running. No settings were changed.",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(baseDir, "userdata", "settings.json")));
      assert.deepStrictEqual(yield* printed, []);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("model <selection>: prints the running service's answer as it is", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      writeRecord(baseDir, "null");
      // The service runs in this process here, so only what the command printed counts.
      const output = yield* withLiveService(
        baseDir,
        Effect.gen(function* () {
          const before = (yield* printed).length;
          yield* run(["lazurio", "model", "--base-dir", baseDir, request]);
          return (yield* printed).slice(before);
        }),
      );
      assert.deepStrictEqual(output, [
        `{"version":1,"current":${selectionJson},"lastManaged":${selectionJson}}`,
      ]);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("model and providers <request>: print nothing when an upload is removed", () =>
    Effect.gen(function* () {
      for (const [command, body] of [
        ["model", request],
        ["providers", providersRequest],
      ] as const) {
        const baseDir = makeBaseDir();
        const abandoned = yield* withAbandonedUpload(baseDir);
        yield* run(["lazurio", command, "--base-dir", baseDir, body]).pipe(Effect.flip);
        assert.isFalse(NodeFS.existsSync(abandoned));
      }
      assert.deepStrictEqual(yield* TestConsole.logLines, []);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("providers <request>: only through the running service, never offline", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const error = yield* run([
        "lazurio",
        "providers",
        "--base-dir",
        baseDir,
        providersRequest,
      ]).pipe(Effect.flip);
      assert.strictEqual(error.message, "The T3 service must be running. Nothing was changed.");
      assert.isFalse(NodeFS.existsSync(NodePath.join(baseDir, "userdata", "settings.json")));
      assert.deepStrictEqual(yield* printed, []);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("providers <request>: prints the running service's answer as it is", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const output = yield* withLiveService(
        baseDir,
        Effect.gen(function* () {
          const before = (yield* printed).length;
          yield* run(["lazurio", "providers", "--base-dir", baseDir, providersRequest]);
          return (yield* printed).slice(before);
        }),
        providerRefreshRoute,
      );
      assert.deepStrictEqual(output, [
        '{"version":1,"providers":[{"provider":"codex","instanceId":"codex","enabled":true,"status":"ready","auth":"authenticated"}]}',
      ]);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("providers <request>: a refusal says why, as the running service answered", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const error = yield* withLiveService(
        baseDir,
        run([
          "lazurio",
          "providers",
          "--base-dir",
          baseDir,
          '{"providers":["claude"],"enable":true}',
        ]).pipe(Effect.flip),
        providerRefreshRoute,
      );
      assert.strictEqual(
        error.message,
        'The live T3 service refused the provider refresh (409): {"error":"driver-mismatch","mismatches":[{"provider":"claude","instanceId":"claudeAgent","driver":"codex"}]}',
      );
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  // The Environment pairs its own browser (the Admin's decision of 2026-10-17): the Launchpad
  // mints a token with the operator's scopes and reads it as it reads `t3 auth pairing create`'s.
  // Spelled out, because the Launchpad reads them byte for byte: a scope upstream adds to its
  // standard ones reaches the operator only through a decision here, and relay:write never does.
  const operatorScopes = [
    "orchestration:read",
    "orchestration:operate",
    "settings:write",
    "providers:manage",
    "environment:maintain",
    "preview:operate",
    "diagnostics:read",
    "terminal:read",
    "terminal:operate",
    "source-control:write",
    "filesystem:read",
    "filesystem:write",
    "relay:read",
    "access:read",
    "access:write",
  ] as const;
  /** The printed JSON without what is this token's own: its id, credential and expiry. */
  const withoutToken = (printedJson: string) => {
    const { id, credential, expiresAt } = JSON.parse(printedJson) as Record<string, string>;
    return printedJson
      .replace(String(id), "<id>")
      .replace(String(credential), "<credential>")
      .replace(String(expiresAt), "<expiresAt>");
  };

  it.effect("pairing: a one-time token with the operator's scopes, printed as upstream's", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const startedAt = yield* Clock.currentTimeMillis;
      yield* run([
        "lazurio",
        "pairing",
        "--base-dir",
        baseDir,
        "--ttl",
        "60s",
        "--label",
        "lazurio-chat",
      ]);
      // Upstream's command, asked for the same scopes, prints the same JSON for a token of its own.
      yield* run([
        "auth",
        "pairing",
        "create",
        "--base-dir",
        baseDir,
        "--ttl",
        "60s",
        "--label",
        "lazurio-chat",
        "--json",
        ...operatorScopes.flatMap((scope) => ["--scope", scope]),
      ]);
      const [lazurio = "", upstream = ""] = yield* printed;
      assert.strictEqual(withoutToken(lazurio), withoutToken(upstream));
      const issued = JSON.parse(lazurio) as Record<string, unknown>;
      assert.deepStrictEqual(Object.keys(issued), [
        "id",
        "credential",
        "label",
        "scopes",
        "expiresAt",
      ]);
      assert.deepStrictEqual(issued.scopes, operatorScopes);
      assert.notInclude(issued.scopes as ReadonlyArray<string>, AuthRelayWriteScope);
      assert.notInclude(issued.scopes as ReadonlyArray<string>, AuthRelayConfigureScope);
      assert.strictEqual(issued.label, "lazurio-chat");
      // The web client takes no other credential from the Launchpad's answer.
      assert.match(String(issued.credential), /^[A-Za-z0-9_-]{8,128}$/);
      assert.strictEqual(Date.parse(String(issued.expiresAt)) - startedAt, 60_000);
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("pairing: prints only the token after the T3 home removes an abandoned upload", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const abandoned = yield* withAbandonedUpload(baseDir);
      yield* run(["lazurio", "pairing", "--base-dir", baseDir]);
      assert.isFalse(NodeFS.existsSync(abandoned));
      const lines = yield* TestConsole.logLines;
      assert.lengthOf(lines, 1);
      assert.deepStrictEqual(
        (JSON.parse(String(lines[0])) as Record<string, unknown>).scopes,
        operatorScopes,
      );
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("pairing: the token pairs one browser like any bootstrap credential", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      yield* run(["lazurio", "pairing", "--base-dir", baseDir]);
      const [printedJson = ""] = yield* printed;
      const { credential } = JSON.parse(printedJson) as { credential: string };
      const browser = { deviceType: "desktop" as const, browser: "Chrome" };
      const [paired, again] = yield* Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const first = yield* auth.createBrowserSession(credential, browser);
        return [first, yield* Effect.flip(auth.createBrowserSession(credential, browser))] as const;
      }).pipe(
        Effect.provide(
          layerAuth(ManagedPolicy.layerTest()).pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      assert.deepStrictEqual(paired.response.permissions, operatorScopes);
      // Not the legacy scopes, so upstream's permission notice never asks to pair again.
      assert.isFalse(sessionHasLegacyPermissions(paired.response));
      assert.strictEqual(again._tag, "ServerAuthInvalidCredentialError");
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "pairing --lease-id --session-ttl: exposes clean native-lease subjects and exact TTL in auth session list",
    () =>
      Effect.gen(function* () {
        const baseDir = makeBaseDir();
        const leaseId = "lease_cli_0123456789abcdef_ABCDEF";
        const expectedSubject = `lazurio-native-lease:${leaseId}`;
        const key = makeDpopKey();
        const mint = () =>
          Effect.gen(function* () {
            const before = (yield* printed).length;
            yield* run([
              "lazurio",
              "pairing",
              "--base-dir",
              baseDir,
              "--ttl",
              "60s",
              "--lease-id",
              leaseId,
              "--session-ttl",
              "8h",
              "--label",
              "Lazurio App",
            ]);
            const lines = (yield* printed).slice(before);
            assert.lengthOf(lines, 1);
            const parsed = JSON.parse(String(lines[0])) as {
              readonly id: string;
              readonly credential: string;
              readonly label: string;
              readonly scopes: ReadonlyArray<string>;
            };
            assert.strictEqual(parsed.label, "Lazurio App");
            assert.deepStrictEqual(parsed.scopes, operatorScopes);
            return parsed;
          });

        const [bearerCred, cookieCred, dpopCred] = [yield* mint(), yield* mint(), yield* mint()];
        const redeemedAt = yield* Clock.currentTimeMillis;
        const expectedExpiry = redeemedAt + 8 * 60 * 60 * 1_000;
        const client = { deviceType: "desktop" as const, browser: "Lazurio App" };

        yield* Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const bearer = yield* auth.exchangeBootstrapCredentialForAccessToken(
            bearerCred.credential,
            undefined,
            client,
          );
          assert.strictEqual(bearer.expires_in, 8 * 60 * 60);
          const cookie = yield* auth.createBrowserSession(cookieCred.credential, client);
          assert.strictEqual(cookie.response.expiresAt.epochMilliseconds, expectedExpiry);
          const dpop = yield* auth.exchangeBootstrapCredentialForAccessToken(
            dpopCred.credential,
            undefined,
            client,
            { proofKeyThumbprint: key.thumbprint },
          );
          assert.strictEqual(dpop.expires_in, 60 * 60);
        }).pipe(
          Effect.provide(
            layerAuth(ManagedPolicy.layerTest()).pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

        const listBefore = (yield* printed).length;
        yield* run(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        const listed = JSON.parse(String((yield* printed).slice(listBefore)[0])) as ReadonlyArray<{
          readonly sessionId: string;
          readonly method: string;
          readonly subject: string;
          readonly expiresAt: string;
        }>;
        assert.lengthOf(listed, 3);
        for (const session of listed) {
          assert.strictEqual(session.subject, expectedSubject);
          assert.notInclude(session.subject, ";ttl=");
          assert.strictEqual(Date.parse(session.expiresAt), expectedExpiry);
        }
        assert.deepStrictEqual(listed.map((session) => session.method).toSorted(), [
          "bearer-access-token",
          "browser-session-cookie",
          "dpop-access-token",
        ]);

        const dpopSession = listed.find((session) => session.method === "dpop-access-token");
        assert.isDefined(dpopSession);
        yield* run(["auth", "session", "revoke", "--base-dir", baseDir, dpopSession.sessionId]);
        const listAfter = (yield* printed).length;
        yield* run(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        const remaining = JSON.parse(
          String((yield* printed).slice(listAfter)[0]),
        ) as ReadonlyArray<{ readonly sessionId: string }>;
        assert.lengthOf(remaining, 2);
        assert.notInclude(
          remaining.map((session) => session.sessionId),
          dpopSession.sessionId,
        );
      }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "pairing: rejects invalid --lease-id, --session-ttl without --lease-id, and out-of-range --session-ttl",
    () =>
      Effect.gen(function* () {
        const validLeaseId = "lease_valid_0123456789abcdef";
        const cases: ReadonlyArray<ReadonlyArray<string>> = [
          ["--session-ttl", "8h"],
          ["--lease-id", "too-short"],
          ["--lease-id", "a".repeat(129)],
          ["--lease-id", "invalid:char:0123456789"],
          ["--lease-id", validLeaseId, "--session-ttl", "0s"],
          ["--lease-id", validLeaseId, "--session-ttl", "500ms"],
          ["--lease-id", validLeaseId, "--session-ttl", "1500ms"],
          ["--lease-id", validLeaseId, "--session-ttl", "25h"],
          ["--lease-id", validLeaseId, "--session-ttl", "2d"],
        ];
        for (const extraArgs of cases) {
          const baseDir = makeBaseDir();
          const error = yield* run([
            "lazurio",
            "pairing",
            "--base-dir",
            baseDir,
            ...extraArgs,
          ]).pipe(Effect.flip);
          assert.isTrue(
            CliError.isCliError(error) && error._tag === "UserError",
            extraArgs.join(" "),
          );
          assert.deepStrictEqual(NodeFS.readdirSync(baseDir), [], extraArgs.join(" "));
        }
        assert.deepStrictEqual(yield* printed, []);
      }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "pairing --lease-id --session-expires-at --json: emits pairing id, enforces exact absolute expiry on delayed redemption, and fails closed past deadline",
    () =>
      Effect.gen(function* () {
        const baseDir = makeBaseDir();
        // Anchor simulated clock ahead of wall time so SQLite's `MAX(writeNowMs, unixepoch('now'))`
        // tracks the deterministic TestClock during extend assertions.
        const baseTimeMs = Date.UTC(2099, 0, 1, 0, 0, 0, 0);
        yield* TestClock.setTime(baseTimeMs);

        const leaseId = "lease_abs_cli_0123456789abcdef";
        const expectedSubject = `lazurio-native-lease:${leaseId}`;
        const absoluteDeadlineMs = baseTimeMs + 240 * 1_000;
        const absoluteDeadlineIso = isoOf(absoluteDeadlineMs);
        const key = makeDpopKey();

        const mint = (passJsonFlag: boolean) =>
          Effect.gen(function* () {
            const before = (yield* printed).length;
            yield* run([
              "lazurio",
              "pairing",
              "--base-dir",
              baseDir,
              "--ttl",
              "10m",
              "--lease-id",
              leaseId,
              "--session-expires-at",
              absoluteDeadlineIso,
              "--label",
              "Lazurio App",
              ...(passJsonFlag ? ["--json"] : []),
            ]);
            const lines = (yield* printed).slice(before);
            assert.lengthOf(lines, 1);
            const parsed = JSON.parse(String(lines[0])) as {
              readonly id: string;
              readonly credential: string;
              readonly label: string;
              readonly scopes: ReadonlyArray<string>;
            };
            assert.isString(parsed.id);
            assert.isAbove(parsed.id.length, 0);
            assert.strictEqual(parsed.label, "Lazurio App");
            assert.deepStrictEqual(parsed.scopes, operatorScopes);
            return parsed;
          });

        const delayedCred = yield* mint(true);
        const expiredCred = yield* mint(false);
        const client = { deviceType: "desktop" as const, browser: "Lazurio App" };

        // Delayed redemption (+50s): session expiry MUST remain T+240s, NOT T+290s.
        yield* TestClock.adjust(Duration.seconds(50));
        yield* Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const dpop = yield* auth.exchangeBootstrapCredentialForAccessToken(
            delayedCred.credential,
            undefined,
            client,
            { proofKeyThumbprint: key.thumbprint },
          );
          assert.strictEqual(dpop.expires_in, 190);
        }).pipe(
          Effect.provide(
            layerAuth(ManagedPolicy.layerTest()).pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

        const listBefore = (yield* printed).length;
        yield* run(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        const listed = JSON.parse(String((yield* printed).slice(listBefore)[0])) as ReadonlyArray<{
          readonly sessionId: string;
          readonly subject: string;
          readonly expiresAt: string;
        }>;
        assert.lengthOf(listed, 1);
        assert.strictEqual(listed[0]?.subject, expectedSubject);
        assert.strictEqual(Date.parse(String(listed[0]?.expiresAt)), absoluteDeadlineMs);

        // At exact deadline (T+240s): redemption MUST fail closed with zero new session.
        yield* TestClock.adjust(Duration.seconds(190));
        const failed = yield* Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          return yield* auth
            .exchangeBootstrapCredentialForAccessToken(expiredCred.credential, undefined, client, {
              proofKeyThumbprint: key.thumbprint,
            })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            layerAuth(ManagedPolicy.layerTest()).pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        assert.strictEqual(failed._tag, "ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "pairing: rejects invalid, non-UTC, past, out-of-horizon, or mutually exclusive --session-expires-at",
    () =>
      Effect.gen(function* () {
        const baseTimeMs = Date.UTC(2026, 11, 7, 22, 0, 0, 0);
        yield* TestClock.setTime(baseTimeMs);
        const validLeaseId = "lease_valid_0123456789abcdef";
        const validFuture = isoOf(baseTimeMs + 240 * 1_000);
        const cases: ReadonlyArray<ReadonlyArray<string>> = [
          ["--session-expires-at", validFuture],
          ["--lease-id", validLeaseId, "--session-ttl", "4m", "--session-expires-at", validFuture],
          ["--lease-id", validLeaseId, "--session-expires-at", "2026-02-30T12:00:00Z"],
          ["--lease-id", validLeaseId, "--session-expires-at", "2026-12-07T22:04:00+02:00"],
          ["--lease-id", validLeaseId, "--session-expires-at", "2026-12-07T22:04:00-00:00"],
          ["--lease-id", validLeaseId, "--session-expires-at", "2026-12-07T22:04:00"],
          ["--lease-id", validLeaseId, "--session-expires-at", isoOf(baseTimeMs)],
          ["--lease-id", validLeaseId, "--session-expires-at", isoOf(baseTimeMs - 1_000)],
          [
            "--lease-id",
            validLeaseId,
            "--session-expires-at",
            isoOf(baseTimeMs + 24 * 60 * 60 * 1_000 + 1_000),
          ],
        ];
        for (const extraArgs of cases) {
          const baseDir = makeBaseDir();
          const error = yield* run([
            "lazurio",
            "pairing",
            "--base-dir",
            baseDir,
            ...extraArgs,
          ]).pipe(Effect.flip);
          assert.isTrue(
            CliError.isCliError(error) && error._tag === "UserError",
            extraArgs.join(" "),
          );
          assert.deepStrictEqual(NodeFS.readdirSync(baseDir), [], extraArgs.join(" "));
        }
        assert.deepStrictEqual(yield* printed, []);
      }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect(
    "lease-extend: advances matching live native-lease sessions, isolates unrelated/revoked/expired sessions, never shortens, and validates 300s bound",
    () =>
      Effect.gen(function* () {
        const baseDir = makeBaseDir();
        // Anchor simulated clock ahead of wall time so SQLite's `MAX(writeNowMs, unixepoch('now'))`
        // tracks the deterministic TestClock during extend assertions.
        const baseTimeMs = Date.UTC(2099, 0, 1, 0, 0, 0, 0);
        yield* TestClock.setTime(baseTimeMs);

        const leaseA = "lease_ext_a_0123456789abcdef";
        const leaseB = "lease_ext_b_0123456789abcdef";
        const initialDeadlineMs = baseTimeMs + 180 * 1_000;
        const initialDeadlineIso = isoOf(initialDeadlineMs);
        const key = makeDpopKey();
        const client = { deviceType: "desktop" as const, browser: "Lazurio App" };

        const mintPairing = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const before = (yield* printed).length;
            yield* run(["lazurio", "pairing", "--base-dir", baseDir, ...args]);
            return JSON.parse(String((yield* printed).slice(before)[0])) as {
              readonly credential: string;
            };
          });

        const credA = yield* mintPairing([
          "--lease-id",
          leaseA,
          "--session-expires-at",
          initialDeadlineIso,
        ]);
        const credARevoked = yield* mintPairing([
          "--lease-id",
          leaseA,
          "--session-expires-at",
          initialDeadlineIso,
        ]);
        const credB = yield* mintPairing([
          "--lease-id",
          leaseB,
          "--session-expires-at",
          initialDeadlineIso,
        ]);
        const credBrowser = yield* mintPairing([]);

        yield* Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          yield* auth.exchangeBootstrapCredentialForAccessToken(
            credA.credential,
            undefined,
            client,
            { proofKeyThumbprint: key.thumbprint },
          );
          yield* auth.exchangeBootstrapCredentialForAccessToken(
            credARevoked.credential,
            undefined,
            client,
            { proofKeyThumbprint: key.thumbprint },
          );
          const allA = (yield* auth.listSessions()).filter(
            (s) => s.subject === `lazurio-native-lease:${leaseA}`,
          );
          assert.lengthOf(allA, 2);
          yield* auth.revokeSession(allA[0]!.sessionId);

          yield* auth.exchangeBootstrapCredentialForAccessToken(
            credB.credential,
            undefined,
            client,
            { proofKeyThumbprint: key.thumbprint },
          );
          yield* auth.createBrowserSession(credBrowser.credential, client);
          yield* auth.issueSession({
            subject: "mcp-client",
            ttl: Duration.seconds(180),
          });
        }).pipe(
          Effect.provide(
            layerAuth(ManagedPolicy.layerTest()).pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );

        // Advance +120s (now = base + 120s), extend leaseA to base + 360s (+240s ahead <= 300s).
        yield* TestClock.adjust(Duration.seconds(120));
        const extendedMs = baseTimeMs + 360 * 1_000;
        const extendedIso = isoOf(extendedMs);

        const beforeJson = (yield* printed).length;
        yield* run([
          "lazurio",
          "lease-extend",
          "--base-dir",
          baseDir,
          "--lease-id",
          leaseA,
          "--expires-at",
          extendedIso,
          "--json",
        ]);
        const jsonOut = JSON.parse(String((yield* printed).slice(beforeJson)[0])) as Record<
          string,
          unknown
        >;
        assert.deepStrictEqual(jsonOut, {
          leaseId: leaseA,
          expiresAt: extendedIso,
          extended: 1,
          matched: 1,
        });

        // Shorter target (base + 300s < base + 360s) must NOT shorten the existing expiry!
        const shorterIso = isoOf(baseTimeMs + 300 * 1_000);
        const beforeShorter = (yield* printed).length;
        yield* run([
          "lazurio",
          "lease-extend",
          "--base-dir",
          baseDir,
          "--lease-id",
          leaseA,
          "--expires-at",
          shorterIso,
          "--json",
        ]);
        assert.deepStrictEqual(JSON.parse(String((yield* printed).slice(beforeShorter)[0])), {
          leaseId: leaseA,
          expiresAt: shorterIso,
          extended: 0,
          matched: 1,
        });

        // Human-readable output without --json.
        const beforeHuman = (yield* printed).length;
        yield* run([
          "lazurio",
          "lease-extend",
          "--base-dir",
          baseDir,
          "--lease-id",
          leaseA,
          "--expires-at",
          extendedIso,
        ]);
        assert.strictEqual(
          (yield* printed).slice(beforeHuman)[0],
          `Extended 0 of 1 active session(s) for lease ${leaseA} to ${extendedIso}.`,
        );

        // Verify session expiries: leaseA is at extendedMs; leaseB, browser, mcp-client unchanged.
        const listBefore = (yield* printed).length;
        yield* run(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
        const active = JSON.parse(String((yield* printed).slice(listBefore)[0])) as ReadonlyArray<{
          readonly subject: string;
          readonly expiresAt: string;
        }>;
        const bySubject = new Map(active.map((session) => [session.subject, session]));
        assert.strictEqual(
          Date.parse(String(bySubject.get(`lazurio-native-lease:${leaseA}`)?.expiresAt)),
          extendedMs,
        );
        assert.strictEqual(
          Date.parse(String(bySubject.get(`lazurio-native-lease:${leaseB}`)?.expiresAt)),
          initialDeadlineMs,
        );
        assert.strictEqual(
          Date.parse(String(bySubject.get("mcp-client")?.expiresAt)),
          initialDeadlineMs,
        );
        assert.isDefined(bySubject.get("one-time-token"));

        // Advance past leaseB's expiry (base + 200s): lease-extend on leaseB must NOT revive it!
        yield* TestClock.adjust(Duration.seconds(80)); // now = base + 200s
        const reviveAttemptIso = isoOf(baseTimeMs + 400 * 1_000);
        const beforeRevive = (yield* printed).length;
        yield* run([
          "lazurio",
          "lease-extend",
          "--base-dir",
          baseDir,
          "--lease-id",
          leaseB,
          "--expires-at",
          reviveAttemptIso,
          "--json",
        ]);
        assert.deepStrictEqual(JSON.parse(String((yield* printed).slice(beforeRevive)[0])), {
          leaseId: leaseB,
          expiresAt: reviveAttemptIso,
          extended: 0,
          matched: 0,
        });

        // Validation errors reject without touching a fresh baseDir.
        const nowMs = baseTimeMs + 200 * 1_000;
        const badCases: ReadonlyArray<ReadonlyArray<string>> = [
          ["--lease-id", "short", "--expires-at", isoOf(nowMs + 60_000)],
          ["--lease-id", leaseA, "--expires-at", isoOf(nowMs)],
          ["--lease-id", leaseA, "--expires-at", isoOf(nowMs - 1_000)],
          ["--lease-id", leaseA, "--expires-at", isoOf(nowMs + 300_001)],
          ["--lease-id", leaseA, "--expires-at", "2026-02-30T12:00:00Z"],
          ["--lease-id", leaseA, "--expires-at", "2026-12-07T22:05:00+02:00"],
        ];
        for (const extraArgs of badCases) {
          const emptyDir = makeBaseDir();
          const error = yield* run([
            "lazurio",
            "lease-extend",
            "--base-dir",
            emptyDir,
            ...extraArgs,
          ]).pipe(Effect.flip);
          assert.isTrue(
            CliError.isCliError(error) && error._tag === "UserError",
            extraArgs.join(" "),
          );
          assert.deepStrictEqual(NodeFS.readdirSync(emptyDir), [], extraArgs.join(" "));
        }
      }).pipe(Effect.provide(TestConsole.layer)),
  );
});

class NativeTokenApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

it.live(
  "keeps the CLI opt-in independent of App pairing and confirms only a committed HTTP exchange across restart",
  () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const config = ServerConfig.layerTest(process.cwd(), baseDir);
      const authLayer = layerAuth(ManagedPolicy.layerTest()).pipe(Layer.provideMerge(config));
      // Open the server-owned database before any CLI process, then reopen it for redemption.
      yield* EnvironmentAuth.EnvironmentAuth.pipe(Effect.provide(authLayer));
      const key = makeDpopKey();
      const now = (yield* DateTime.now).epochMilliseconds;
      const L = isoOf(Math.floor(now / 1000) * 1000 + 120000);
      const proof = key.thumbprint;
      let checks = 0;
      const reader = async (id: string, active: boolean) => {
        checks++;
        return {
          active: true,
          leaseId: id,
          subject: "11111111-1111-4111-8111-111111111111",
          grant: "assignee",
          username: null,
          organization: null,
          hosting: "environment-demo",
          origin: "https://t3code.demo.test",
          proofKeyThumbprint: proof,
          pairingAttemptHash: nativeHash(id),
          state: active ? "active" : "minting",
          expiresAt: active ? isoOf(now + 200000) : L,
          sessionExpiresAt: isoOf(now + 3600000),
          authorization_duration: null,
          authorization_duration_continuity: "unverified_legacy_personal",
        };
      };
      const routes = HttpApiBuilder.layer(NativeTokenApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provideMerge(authLayer),
        Layer.provideMerge(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const service = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) => Effect.promise(() => web.dispose()),
      );
      const context = yield* Effect.context<Digest.Digest>().pipe(
        Effect.map(Context.add(NativeLeaseReader, reader)),
      );
      const url = "http://127.0.0.1/oauth/token";
      const header = "X-Lazurio-Native-Chat-Confirmation";
      const post = (credential: string, refresh = false) =>
        Effect.promise(() =>
          service.handler(
            new Request(url, {
              method: "POST",
              headers: {
                host: "127.0.0.1",
                dpop: key.sign({
                  method: "POST",
                  url,
                  token: refresh ? credential : "",
                  iat: Math.floor(now / 1000),
                }),
              },
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: credential,
                subject_token_type: refresh
                  ? AuthAccessTokenType
                  : AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            }),
            context,
          ),
        );
      for (const authorized of [false, true]) {
        const id = authorized ? "test_lease_authorized" : "test_lease_unbound";
        const flags = authorized ? ["--native-lease-authorization-v1"] : [];
        const args = ["--base-dir", baseDir, "--lease-id", id, "--json", ...flags];
        yield* run([
          "lazurio",
          "pairing",
          ...args,
          "--session-expires-at",
          authorized ? L.replace(".000Z", "Z") : L.replace("Z", "9Z"),
        ]).pipe(Effect.provideService(NativeLeaseReader, reader));
        const code = JSON.parse((yield* printed).at(-1)!) as { credential: string };
        const response = yield* post(code.credential);
        assert.strictEqual(response.status, 200);
        const body = yield* Effect.promise(
          () => response.json() as Promise<Record<string, string>>,
        );
        assert.sameMembers(Object.keys(body), [
          "access_token",
          "issued_token_type",
          "token_type",
          "expires_in",
          "scope",
        ]);
        const confirmation = response.headers.get(header);
        if (authorized) assert.match(confirmation ?? "", /^v2\.[\w-]{43}$/);
        else {
          assert.isNull(confirmation);
          assert.strictEqual(checks, 0);
        }
        const replay = yield* post(code.credential);
        assert.strictEqual(replay.status, 401);
        assert.isNull(replay.headers.get(header));
        const refresh = yield* post(body.access_token!, true);
        assert.strictEqual(refresh.status, 200);
        assert.isNull(refresh.headers.get(header));
        yield* run([
          "lazurio",
          "lease-extend",
          ...args,
          "--expires-at",
          authorized ? isoOf(now + 160000) : isoOf(now + 160000).replace("Z", "9Z"),
        ]).pipe(Effect.provideService(NativeLeaseReader, reader));
        assert.strictEqual(JSON.parse((yield* printed).at(-1)!).extended, 1);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestConsole.layer)),
    ),
);
