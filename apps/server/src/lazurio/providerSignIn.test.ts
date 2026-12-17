import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  type ProviderAuthState,
  type ChatGptHandoffInput,
  type ChatGptTransferredProfile,
  type ServerProvider,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

import * as ServerConfig from "../config.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as DirectAiPolicy from "./directAiPolicy.ts";
import * as ProviderSignIn from "./providerSignIn.ts";

const codex = ProviderInstanceId.make("codex_personal");
const claude = ProviderInstanceId.make("claudeAgent");
const antigravity = ProviderInstanceId.make("antigravity");
const antigravitySecond = ProviderInstanceId.make("antigravity_legacy");
const state = { phase: "waiting" } as unknown as ProviderAuthState;
const profile = {} as ChatGptTransferredProfile;

const makeProvider = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly displayName: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly authStatus: ServerProvider["auth"]["status"];
}): ServerProvider =>
  ({
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.displayName,
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    status: input.authStatus === "authenticated" ? "ready" : "warning",
    auth: { status: input.authStatus },
  }) as unknown as ServerProvider;

/** Upstream's auth service as far as these tests reach it: it records what reached it. */
const makeUpstream = () => {
  const reached: string[] = [];
  const record = (call: string) =>
    Effect.sync(() => {
      reached.push(call);
      return state;
    });
  const layer = Layer.succeed(ProviderAuthService.ProviderAuthService, {
    reconnectProfile: ({ instanceId }) => record(`reconnect ${instanceId}`).pipe(Effect.as(null)),
    importProfile: ({ instanceId }) => record(`import ${instanceId}`),
    start: ({ instanceId }) => record(`start ${instanceId}`),
    complete: ({ instanceId }) => record(`complete ${instanceId}`),
    respond: ({ instanceId }) => record(`respond ${instanceId}`),
    cancel: ({ instanceId }) => record(`cancel ${instanceId}`),
    removeMethod: ({ instanceId, methodId }) => record(`remove ${methodId} ${instanceId}`),
    logout: ({ instanceId }) => record(`logout ${instanceId}`),
    subscribe: () => Stream.empty,
    tryHandlePromptCommand: () => Effect.succeed(false),
  });
  return { reached, layer };
};

const defaultSnapshots = (): ReadonlyArray<ServerProvider> => [
  makeProvider({
    instanceId: codex,
    driver: "codex",
    displayName: "Codex",
    authStatus: "unauthenticated",
  }),
  makeProvider({
    instanceId: claude,
    driver: "claudeAgent",
    displayName: "Claude",
    authStatus: "unauthenticated",
  }),
  makeProvider({
    instanceId: antigravity,
    driver: "antigravity",
    displayName: "Antigravity",
    authStatus: "unknown",
  }),
];

const makeInstanceRegistryLayer = (snapshots: ReadonlyArray<ServerProvider>) =>
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(
        snapshots.find((provider) => provider.instanceId === instanceId)
          ? ({
              instanceId,
              driverKind: snapshots.find((provider) => provider.instanceId === instanceId)!.driver,
              enabled: snapshots.find((provider) => provider.instanceId === instanceId)!.enabled,
            } as ProviderInstance)
          : undefined,
      ),
    listInstances: Effect.succeed(
      snapshots.map(
        (provider) =>
          ({
            instanceId: provider.instanceId,
            driverKind: provider.driver,
            enabled: provider.enabled,
          }) as ProviderInstance,
      ),
    ),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
      PubSub.subscribe(pubsub),
    ),
  });

const makeProviderRegistryLayer = (snapshots: ReadonlyArray<ServerProvider>) =>
  Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed(snapshots),
    refresh: () => Effect.succeed(snapshots),
    refreshInstance: () => Effect.succeed(snapshots),
    reloadSecretsAndRefresh: () => Effect.succeed(snapshots),
    rebuildMissingAndRefresh: Effect.succeed(snapshots),
    applySecretAndRefresh: () => Effect.succeed(snapshots),
    refreshAfterUpdate: () => Effect.succeed(snapshots),
    refreshWorkspaceSnapshot: () => Effect.succeed(snapshots),
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
    setProviderMaintenanceActionState: () => Effect.succeed(snapshots),
    streamChanges: Stream.empty,
  });

const configLayer = (lazurioFolder: string | undefined) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) =>
      lazurioFolder === undefined ? config : { ...config, lazurioFolder },
    ),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-sign-in-" })));

const authWith = (
  lazurioFolder: string | undefined,
  options: {
    readonly snapshots?: ReadonlyArray<ServerProvider>;
    readonly omitProviderRegistry?: boolean;
  } = {},
) => {
  const snapshots = options.snapshots ?? defaultSnapshots();
  const upstream = makeUpstream();
  const base = ProviderSignIn.guard(upstream.layer).pipe(
    Layer.provide(makeInstanceRegistryLayer(snapshots)),
    Layer.provide(configLayer(lazurioFolder)),
    Layer.provide(NodeServices.layer),
  );
  const layer = options.omitProviderRegistry
    ? base
    : base.pipe(Layer.provide(makeProviderRegistryLayer(snapshots)));
  return { reached: upstream.reached, layer };
};

const signedOutCliProbe = {
  checkCodex: () => Effect.succeed("unauthenticated" as const),
  checkClaude: () => Effect.succeed("unauthenticated" as const),
};

it.effect("a Lazurio Environment never starts or imports T3's own Codex sign-in", () => {
  const { reached, layer } = authWith("/home/person/Lazurio");
  return Effect.gen(function* () {
    const auth = yield* ProviderAuthService.ProviderAuthService;
    const started = yield* auth.start({ instanceId: codex }, "owner").pipe(Effect.flip);
    assert.strictEqual(started._tag, "ProviderSetupError");
    assert.strictEqual(started.operation, "start");
    assert.strictEqual(started.detail, ProviderSignIn.LAZURIO_CODEX_SIGN_IN);
    const imported = yield* auth.importProfile({ instanceId: codex, profile }).pipe(Effect.flip);
    assert.strictEqual(imported.operation, "import");
    // The export only feeds a handoff, which a Lazurio Environment's Codex never takes.
    const exported = yield* auth
      .reconnectProfile({ instanceId: codex, methodId: "chatgpt" })
      .pipe(Effect.flip);
    assert.strictEqual(exported.operation, "export");
    assert.deepStrictEqual(reached, []);

    // Everything else stays upstream's when no AI account is signed in: signing out, removing a
    // sign-in method, cancelling, and starting sign-in for another provider (e.g. Antigravity).
    yield* auth.logout({ instanceId: codex });
    yield* auth.removeMethod({ instanceId: codex, methodId: "chatgpt" });
    yield* auth.cancel({ instanceId: codex, flowId: "flow" }, "owner");
    yield* auth.start({ instanceId: antigravity }, "owner");
    assert.deepStrictEqual(reached, [
      `logout ${codex}`,
      `remove chatgpt ${codex}`,
      `cancel ${codex}`,
      `start ${antigravity}`,
    ]);
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, signedOutCliProbe),
  );
});

it.effect(
  "allows simultaneous Codex, Claude, and Antigravity sign-in while blocking a second account for the same provider until manual sign-out",
  () => {
    const withCodexAndClaudeSignedIn = authWith("/home/person/Lazurio", {
      snapshots: [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "unknown",
        }),
      ],
    });
    const withCodexAndAntigravitySignedIn = authWith("/home/person/Lazurio", {
      snapshots: [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          authStatus: "unauthenticated",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "authenticated",
        }),
      ],
    });
    const withAntigravityAlreadySignedIn = authWith("/home/person/Lazurio", {
      snapshots: [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: antigravitySecond,
          driver: "antigravity",
          displayName: "Antigravity Legacy",
          authStatus: "unauthenticated",
        }),
      ],
    });

    return Effect.gen(function* () {
      // Signing in to Antigravity succeeds while Codex and Claude are already signed in.
      yield* Effect.flatMap(ProviderAuthService.ProviderAuthService, (auth) =>
        auth.start({ instanceId: antigravity }, "owner"),
      ).pipe(Effect.provide(withCodexAndClaudeSignedIn.layer));
      assert.deepStrictEqual(withCodexAndClaudeSignedIn.reached, [`start ${antigravity}`]);

      // Signing in to Claude succeeds while Codex and Antigravity are already signed in.
      yield* Effect.flatMap(ProviderAuthService.ProviderAuthService, (auth) =>
        auth.start({ instanceId: claude }, "owner"),
      ).pipe(Effect.provide(withCodexAndAntigravitySignedIn.layer));
      assert.deepStrictEqual(withCodexAndAntigravitySignedIn.reached, [`start ${claude}`]);

      // In-place re-login on Antigravity OR starting sign-in on a second Antigravity instance is
      // blocked without logging out any existing account; manual logout stays open.
      const inPlaceBlocked = yield* Effect.flatMap(
        ProviderAuthService.ProviderAuthService,
        (auth) => auth.start({ instanceId: antigravity }, "owner").pipe(Effect.flip),
      ).pipe(Effect.provide(withAntigravityAlreadySignedIn.layer));
      assert.strictEqual(inPlaceBlocked._tag, "ProviderSetupError");
      assert.include(inPlaceBlocked.detail, "Antigravity");

      const secondInstanceBlocked = yield* Effect.flatMap(
        ProviderAuthService.ProviderAuthService,
        (auth) => auth.start({ instanceId: antigravitySecond }, "owner").pipe(Effect.flip),
      ).pipe(Effect.provide(withAntigravityAlreadySignedIn.layer));
      assert.strictEqual(secondInstanceBlocked._tag, "ProviderSetupError");
      assert.include(secondInstanceBlocked.detail, "Antigravity");
      assert.deepStrictEqual(withAntigravityAlreadySignedIn.reached, []);

      yield* Effect.flatMap(ProviderAuthService.ProviderAuthService, (auth) =>
        auth.logout({ instanceId: antigravity }),
      ).pipe(Effect.provide(withAntigravityAlreadySignedIn.layer));
      assert.deepStrictEqual(withAntigravityAlreadySignedIn.reached, [`logout ${antigravity}`]);
    }).pipe(Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, signedOutCliProbe));
  },
);

it.effect(
  "fails closed per provider when provider status cannot be verified on a Lazurio Environment without blocking distinct providers",
  () => {
    const withoutRegistry = authWith("/home/person/Lazurio", { omitProviderRegistry: true });
    const withUnknownClaudeAndCodex = authWith("/home/person/Lazurio", {
      snapshots: [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          authStatus: "unknown",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          installed: true,
          authStatus: "unknown",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "unknown",
        }),
      ],
    });

    return Effect.gen(function* () {
      const missingErr = yield* Effect.flatMap(ProviderAuthService.ProviderAuthService, (auth) =>
        auth.start({ instanceId: antigravity }, "owner").pipe(Effect.flip),
      ).pipe(Effect.provide(withoutRegistry.layer));
      assert.strictEqual(missingErr._tag, "ProviderSetupError");
      assert.strictEqual(missingErr.detail, DirectAiPolicy.LAZURIO_PROVIDER_STATUS_UNAVAILABLE);
      assert.deepStrictEqual(withoutRegistry.reached, []);

      // Unverified Claude CLI blocks Claude sign-in...
      const unknownClaudeErr = yield* Effect.flatMap(
        ProviderAuthService.ProviderAuthService,
        (auth) => auth.start({ instanceId: claude }, "owner").pipe(Effect.flip),
      ).pipe(Effect.provide(withUnknownClaudeAndCodex.layer));
      assert.strictEqual(unknownClaudeErr._tag, "ProviderSetupError");
      assert.include(unknownClaudeErr.detail, "Claude");
      assert.deepStrictEqual(withUnknownClaudeAndCodex.reached, []);

      // ...but unverified Codex/Claude status does not block signing in to Antigravity (distinct provider).
      yield* Effect.flatMap(ProviderAuthService.ProviderAuthService, (auth) =>
        auth.start({ instanceId: antigravity }, "owner"),
      ).pipe(Effect.provide(withUnknownClaudeAndCodex.layer));
      assert.deepStrictEqual(withUnknownClaudeAndCodex.reached, [`start ${antigravity}`]);
    }).pipe(Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, signedOutCliProbe));
  },
);

it.effect("without T3CODE_LAZURIO_FOLDER the sign-in is upstream's", () => {
  const { reached, layer } = authWith(undefined, { omitProviderRegistry: true });
  return Effect.gen(function* () {
    const auth = yield* ProviderAuthService.ProviderAuthService;
    yield* auth.start({ instanceId: codex }, "owner");
    yield* auth.importProfile({ instanceId: codex, profile });
    yield* auth.reconnectProfile({ instanceId: codex, methodId: "chatgpt" });
    assert.deepStrictEqual(reached, [`start ${codex}`, `import ${codex}`, `reconnect ${codex}`]);
  }).pipe(Effect.provide(layer));
});

const handoffInput = (instanceId: ProviderInstanceId): ChatGptHandoffInput => ({
  instanceId,
  environmentId: EnvironmentId.make("environment-peer"),
  attemptId: "attempt-1",
  returnUrl: "http://127.0.0.1:3773/settings/providers",
  profile: null,
});

it.effect("a Lazurio Environment runs no ChatGPT handoff, for any instance", () =>
  Effect.gen(function* () {
    const started: string[] = [];
    const upstream = (instanceId: ProviderInstanceId) => () => {
      started.push(instanceId);
      return Stream.make("upstream");
    };
    const lazurio = { lazurioFolder: "/home/person/Lazurio" };
    for (const instanceId of [codex, claude, ProviderInstanceId.make("codex_on_a_peer")]) {
      const refused = yield* Stream.runCollect(
        ProviderSignIn.handoff(lazurio, handoffInput(instanceId), upstream(instanceId)),
      ).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "ProviderSetupError");
      assert.strictEqual(refused.operation, "handoff");
      assert.strictEqual(refused.detail, ProviderSignIn.LAZURIO_CHATGPT_HANDOFF);
    }
    assert.deepStrictEqual(started, []);

    // Without T3CODE_LAZURIO_FOLDER the handoff is upstream's.
    const handed = yield* Stream.runCollect(
      ProviderSignIn.handoff({}, handoffInput(codex), upstream(codex)),
    );
    assert.deepStrictEqual(Array.from(handed), ["upstream"]);
    assert.deepStrictEqual(started, [codex]);
  }),
);

it.effect(
  "reserves an in-flight sign-in across start/complete/respond and blocks conflicting activation or late completion",
  () => {
    const reached: string[] = [];
    const snapshotsWithSecondAntigravity = (): ReadonlyArray<ServerProvider> => [
      ...defaultSnapshots(),
      makeProvider({
        instanceId: antigravitySecond,
        driver: "antigravity",
        displayName: "Antigravity Legacy",
        authStatus: "unauthenticated",
      }),
    ];
    let currentSnapshots: ReadonlyArray<ServerProvider> = snapshotsWithSecondAntigravity();
    const sharedGate = DirectAiPolicy.makeDirectAiGate();
    let completeResultPhase: ProviderAuthState["phase"] = "succeeded";

    const dynamicUpstream = Layer.succeed(ProviderAuthService.ProviderAuthService, {
      reconnectProfile: ({ instanceId }) =>
        Effect.sync(() => {
          reached.push(`reconnect ${instanceId}`);
          return null;
        }),
      importProfile: ({ instanceId }) =>
        Effect.sync(() => {
          reached.push(`import ${instanceId}`);
          return {
            instanceId,
            phase: "succeeded",
            flowId: null,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      start: ({ instanceId }) =>
        Effect.sync(() => {
          reached.push(`start ${instanceId}`);
          return {
            instanceId,
            phase: "waiting",
            flowId: `flow-${instanceId}`,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      complete: ({ instanceId, flowId }) =>
        Effect.sync(() => {
          reached.push(`complete ${instanceId} ${flowId}`);
          return {
            instanceId,
            phase: completeResultPhase,
            flowId,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      respond: ({ instanceId, flowId }) =>
        Effect.sync(() => {
          reached.push(`respond ${instanceId} ${flowId}`);
          return {
            instanceId,
            phase: "verifying",
            flowId,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      cancel: ({ instanceId, flowId }) =>
        Effect.sync(() => {
          reached.push(`cancel ${instanceId} ${flowId}`);
          return {
            instanceId,
            phase: "cancelled",
            flowId,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      removeMethod: ({ instanceId, methodId }) =>
        Effect.sync(() => {
          reached.push(`remove ${methodId} ${instanceId}`);
          return {
            instanceId,
            phase: "idle",
            flowId: null,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      logout: ({ instanceId }) =>
        Effect.sync(() => {
          reached.push(`logout ${instanceId}`);
          return {
            instanceId,
            phase: "idle",
            flowId: null,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      subscribe: () => Stream.empty,
      tryHandlePromptCommand: () => Effect.succeed(false),
    });

    const dynamicRegistry = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.sync(() => currentSnapshots),
      refresh: () => Effect.sync(() => currentSnapshots),
      refreshInstance: () => Effect.sync(() => currentSnapshots),
      reloadSecretsAndRefresh: () => Effect.sync(() => currentSnapshots),
      rebuildMissingAndRefresh: Effect.sync(() => currentSnapshots),
      applySecretAndRefresh: () => Effect.sync(() => currentSnapshots),
      refreshAfterUpdate: () => Effect.sync(() => currentSnapshots),
      refreshWorkspaceSnapshot: () => Effect.sync(() => currentSnapshots),
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
      setProviderMaintenanceActionState: () => Effect.sync(() => currentSnapshots),
      streamChanges: Stream.empty,
    });

    const instanceLayer = makeInstanceRegistryLayer(snapshotsWithSecondAntigravity());
    const settingsLayer = ServerSettingsService.layerTest();
    const fullLayer = Layer.mergeAll(
      ProviderSignIn.guard(dynamicUpstream).pipe(
        Layer.provide(instanceLayer),
        Layer.provide(dynamicRegistry),
        Layer.provide(settingsLayer),
        Layer.provide(configLayer("/home/person/Lazurio")),
        Layer.provide(Layer.succeed(DirectAiPolicy.LazurioDirectAiGate, sharedGate)),
        Layer.provide(NodeServices.layer),
      ),
      instanceLayer,
      dynamicRegistry,
      settingsLayer,
    );

    return Effect.gen(function* () {
      const auth = yield* ProviderAuthService.ProviderAuthService;
      const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const providers = yield* ProviderRegistry.ProviderRegistry;
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;

      // 1. Starting Antigravity sign-in reserves the Antigravity provider slot.
      const started = yield* auth.start({ instanceId: antigravity }, "owner");
      assert.strictEqual(started.phase, "waiting");

      // Another instance of the SAME provider cannot start sign-in while Antigravity sign-in is in flight.
      const concurrentSameProviderStart = yield* auth
        .start({ instanceId: antigravitySecond }, "owner")
        .pipe(Effect.flip);
      assert.strictEqual(concurrentSameProviderStart._tag, "ProviderSetupError");
      assert.include(concurrentSameProviderStart.detail, "Antigravity");

      // Settings credential write for the SAME provider is also blocked while sign-in is in flight.
      const concurrentSameProviderWrite =
        yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
          {
            config: { lazurioFolder: "/home/person/Lazurio" },
            serverSettings,
            providerInstances: instances,
            providerRegistry: providers,
            patch: undefined,
            mutation: {
              operation: "upsert",
              instanceId: antigravity,
              instance: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: { authMethod: "gemini-api-key", apiKey: "AIza-race" },
              },
            },
            gate: sharedGate,
          },
          serverSettings.updateProviderInstance({
            operation: "upsert",
            instanceId: antigravity,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "AIza-race" },
            },
          }),
        ).pipe(Effect.flip);
      assert.strictEqual(concurrentSameProviderWrite._tag, "ServerSettingsError");
      assert.include(String(concurrentSameProviderWrite.cause), "Antigravity");

      // A DIFFERENT provider (Claude) CAN start sign-in and save credentials concurrently.
      const claudeStarted = yield* auth.start({ instanceId: claude }, "owner");
      assert.strictEqual(claudeStarted.phase, "waiting");
      yield* auth.cancel({ instanceId: claude, flowId: `flow-${claude}` }, "owner");

      // 2. If another account for the SAME provider becomes active mid-flow, both complete and
      // respond re-check, cancel the in-flight flow, release the reservation, and fail.
      currentSnapshots = [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "unknown",
        }),
        makeProvider({
          instanceId: antigravitySecond,
          driver: "antigravity",
          displayName: "Antigravity Legacy",
          authStatus: "authenticated",
        }),
      ];

      const blockedComplete = yield* auth
        .complete(
          {
            instanceId: antigravity,
            flowId: `flow-${antigravity}`,
            callbackUrl: "http://127.0.0.1:4321/callback?code=abc",
          },
          "owner",
        )
        .pipe(Effect.flip);
      assert.strictEqual(blockedComplete._tag, "ProviderSetupError");
      assert.strictEqual(blockedComplete.operation, "complete");
      assert.include(blockedComplete.detail, "Antigravity Legacy");
      assert.strictEqual(sharedGate.isReserved(antigravity), false);
      assert.include(reached, `cancel ${antigravity} flow-${antigravity}`);
      assert.notInclude(reached, `complete ${antigravity} flow-${antigravity}`);

      // Same re-check on respond when the same provider becomes active mid-flow.
      currentSnapshots = snapshotsWithSecondAntigravity();
      yield* auth.start({ instanceId: antigravity }, "owner");
      assert.strictEqual(sharedGate.isReserved(antigravity), true);
      currentSnapshots = [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "unknown",
        }),
        makeProvider({
          instanceId: antigravitySecond,
          driver: "antigravity",
          displayName: "Antigravity Legacy",
          authStatus: "authenticated",
        }),
      ];
      const blockedRespond = yield* auth
        .respond(
          {
            instanceId: antigravity,
            flowId: `flow-${antigravity}`,
            interactionId: `flow-${antigravity}`,
            response: { type: "credentials", values: { code: "123456" } },
          },
          "owner",
        )
        .pipe(Effect.flip);
      assert.strictEqual(blockedRespond._tag, "ProviderSetupError");
      assert.strictEqual(blockedRespond.operation, "respond");
      assert.include(blockedRespond.detail, "Antigravity Legacy");
      assert.strictEqual(sharedGate.isReserved(antigravity), false);
      assert.notInclude(reached, `respond ${antigravity} flow-${antigravity}`);

      // 3. Clean completion succeeds even when Codex and Claude are signed in (different providers),
      // and releases the Antigravity reservation.
      currentSnapshots = [
        makeProvider({
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: claude,
          driver: "claudeAgent",
          displayName: "Claude",
          authStatus: "authenticated",
        }),
        makeProvider({
          instanceId: antigravity,
          driver: "antigravity",
          displayName: "Antigravity",
          authStatus: "unknown",
        }),
        makeProvider({
          instanceId: antigravitySecond,
          driver: "antigravity",
          displayName: "Antigravity Legacy",
          authStatus: "unauthenticated",
        }),
      ];
      completeResultPhase = "succeeded";
      yield* auth.start({ instanceId: antigravity }, "owner");
      assert.strictEqual(sharedGate.isReserved(antigravity), true);
      const finished = yield* auth.complete(
        {
          instanceId: antigravity,
          flowId: `flow-${antigravity}`,
          callbackUrl: "http://127.0.0.1:4321/callback?code=ok",
        },
        "owner",
      );
      assert.strictEqual(finished.phase, "succeeded");
      assert.strictEqual(sharedGate.isReserved(antigravity), false);
    }).pipe(
      Effect.provide(fullLayer),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, signedOutCliProbe),
    );
  },
);

it.effect(
  "preserves the authoritative reservation across non-owner subscriptions and rejected cancels",
  () => {
    const sharedGate = DirectAiPolicy.makeDirectAiGate();
    const snapshots = [
      ...defaultSnapshots(),
      makeProvider({
        instanceId: antigravitySecond,
        driver: "antigravity",
        displayName: "Antigravity Legacy",
        authStatus: "unauthenticated",
      }),
    ];
    const activeFlowId = "flow-owner-a";
    const ownerA = "session-owner-a";
    const ownerB = "session-other-client";

    const upstream = Layer.succeed(ProviderAuthService.ProviderAuthService, {
      reconnectProfile: () => Effect.succeed(null),
      importProfile: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "succeeded",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      start: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "waiting",
          flowId: activeFlowId,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      complete: ({ instanceId, flowId }) =>
        Effect.succeed({
          instanceId,
          phase: "succeeded",
          flowId,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      respond: ({ instanceId, flowId }) =>
        Effect.succeed({
          instanceId,
          phase: "verifying",
          flowId,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      cancel: ({ instanceId, flowId }, callerSessionId) =>
        callerSessionId === ownerA && flowId === activeFlowId
          ? Effect.succeed({
              instanceId,
              phase: "cancelled",
              flowId,
              expiresAt: null,
            } as unknown as ProviderAuthState)
          : Effect.fail(
              new ProviderSetupError({
                instanceId,
                operation: "cancel",
                detail: "Only the client that started sign-in can cancel it.",
              }),
            ),
      removeMethod: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "idle",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      logout: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "idle",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      subscribe: ({ instanceId }, subscriberSessionId) =>
        subscriberSessionId === ownerA
          ? Stream.make({
              instanceId,
              phase: "succeeded",
              flowId: activeFlowId,
              expiresAt: null,
            } as unknown as ProviderAuthState)
          : // Simulates visibleSnapshot masking for another client: active state with flowId: null,
            // followed by an unowned idle snapshot.
            Stream.make(
              {
                instanceId,
                phase: "waiting",
                flowId: null,
                expiresAt: null,
                message: "Sign-in is in progress in another client.",
              } as unknown as ProviderAuthState,
              {
                instanceId,
                phase: "idle",
                flowId: null,
                expiresAt: null,
              } as unknown as ProviderAuthState,
            ),
      tryHandlePromptCommand: () => Effect.succeed(false),
    });

    const instanceLayer = makeInstanceRegistryLayer(snapshots);
    const registryLayer = makeProviderRegistryLayer(snapshots);
    const settingsLayer = ServerSettingsService.layerTest();
    const layer = Layer.mergeAll(
      ProviderSignIn.guard(upstream).pipe(
        Layer.provide(instanceLayer),
        Layer.provide(registryLayer),
        Layer.provide(settingsLayer),
        Layer.provide(configLayer("/home/person/Lazurio")),
        Layer.provide(Layer.succeed(DirectAiPolicy.LazurioDirectAiGate, sharedGate)),
        Layer.provide(NodeServices.layer),
      ),
      instanceLayer,
      registryLayer,
      settingsLayer,
    );

    return Effect.gen(function* () {
      const auth = yield* ProviderAuthService.ProviderAuthService;
      const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const providers = yield* ProviderRegistry.ProviderRegistry;
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;

      // Client A starts Antigravity sign-in.
      yield* auth.start({ instanceId: antigravity }, ownerA);
      assert.strictEqual(sharedGate.getReservation(antigravity)?.flowId, activeFlowId);
      assert.strictEqual(sharedGate.getReservation(antigravity)?.ownerSessionId, ownerA);

      // Client B subscribes and sees masked snapshot (flowId: null) and idle: reservation stays intact.
      yield* Stream.runDrain(auth.subscribe({ instanceId: antigravity }, ownerB));
      assert.strictEqual(sharedGate.getReservation(antigravity)?.flowId, activeFlowId);
      assert.strictEqual(sharedGate.getReservation(antigravity)?.ownerSessionId, ownerA);

      // Client B calls cancel with an arbitrary flowId; upstream refuses, reservation stays intact.
      const refusedCancel = yield* auth
        .cancel({ instanceId: antigravity, flowId: "forged-flow-id" }, ownerB)
        .pipe(Effect.flip);
      assert.strictEqual(refusedCancel._tag, "ProviderSetupError");
      assert.strictEqual(sharedGate.getReservation(antigravity)?.flowId, activeFlowId);

      // Neither another Antigravity instance start nor an Antigravity settings credential write
      // can slip past the live Antigravity flow.
      const blockedStart = yield* auth
        .start({ instanceId: antigravitySecond }, ownerB)
        .pipe(Effect.flip);
      assert.strictEqual(blockedStart._tag, "ProviderSetupError");
      assert.include(blockedStart.detail, "Antigravity");

      const blockedWrite = yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: { lazurioFolder: "/home/person/Lazurio" },
          serverSettings,
          providerInstances: instances,
          providerRegistry: providers,
          patch: undefined,
          mutation: {
            operation: "upsert",
            instanceId: antigravity,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "AIza-bypass" },
            },
          },
          gate: sharedGate,
        },
        serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId: antigravity,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { authMethod: "gemini-api-key", apiKey: "AIza-bypass" },
          },
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(blockedWrite._tag, "ServerSettingsError");
      assert.include(String(blockedWrite.cause), "Antigravity");

      // Real owner cancelling the real flow releases the reservation cleanly.
      yield* auth.cancel({ instanceId: antigravity, flowId: activeFlowId }, ownerA);
      assert.strictEqual(sharedGate.isReserved(antigravity), false);

      // Real owner receiving a terminal event on subscribe also releases the reservation cleanly.
      yield* auth.start({ instanceId: antigravity }, ownerA);
      assert.strictEqual(sharedGate.isReserved(antigravity), true);
      yield* Stream.runDrain(auth.subscribe({ instanceId: antigravity }, ownerA));
      assert.strictEqual(sharedGate.isReserved(antigravity), false);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, signedOutCliProbe),
    );
  },
);

it.effect(
  "ignores delayed active, terminal, and unattributed snapshots from a previous flow of the same owner",
  () => {
    const sharedGate = DirectAiPolicy.makeDirectAiGate();
    const snapshots = [
      ...defaultSnapshots(),
      makeProvider({
        instanceId: antigravitySecond,
        driver: "antigravity",
        displayName: "Antigravity Legacy",
        authStatus: "unauthenticated",
      }),
    ];
    const ownerA = "session-owner-a";
    let flowCounter = 0;
    let subscribeEvents: ReadonlyArray<ProviderAuthState> = [];

    const upstream = Layer.succeed(ProviderAuthService.ProviderAuthService, {
      reconnectProfile: () => Effect.succeed(null),
      importProfile: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "succeeded",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      start: ({ instanceId }) =>
        Effect.sync(() => {
          flowCounter += 1;
          return {
            instanceId,
            phase: "starting",
            flowId: `flow-${flowCounter}`,
            expiresAt: null,
          } as unknown as ProviderAuthState;
        }),
      complete: ({ instanceId, flowId }) =>
        Effect.succeed({
          instanceId,
          phase: "succeeded",
          flowId,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      respond: ({ instanceId, flowId }) =>
        Effect.succeed({
          instanceId,
          phase: "verifying",
          flowId,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      cancel: ({ instanceId, flowId }) =>
        Effect.succeed({
          instanceId,
          phase: "cancelled",
          flowId,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      removeMethod: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "idle",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      logout: ({ instanceId }) =>
        Effect.succeed({
          instanceId,
          phase: "idle",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState),
      subscribe: () => Stream.fromIterable(subscribeEvents),
      tryHandlePromptCommand: () => Effect.succeed(false),
    });

    const instanceLayer = makeInstanceRegistryLayer(snapshots);
    const registryLayer = makeProviderRegistryLayer(snapshots);
    const settingsLayer = ServerSettingsService.layerTest();
    const layer = Layer.mergeAll(
      ProviderSignIn.guard(upstream).pipe(
        Layer.provide(instanceLayer),
        Layer.provide(registryLayer),
        Layer.provide(settingsLayer),
        Layer.provide(configLayer("/home/person/Lazurio")),
        Layer.provide(Layer.succeed(DirectAiPolicy.LazurioDirectAiGate, sharedGate)),
        Layer.provide(NodeServices.layer),
      ),
      instanceLayer,
      registryLayer,
      settingsLayer,
    );

    return Effect.gen(function* () {
      const auth = yield* ProviderAuthService.ProviderAuthService;
      const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const providers = yield* ProviderRegistry.ProviderRegistry;
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;

      // Same owner starts flow-1, cancels it, and immediately starts flow-2.
      const flow1 = yield* auth.start({ instanceId: antigravity }, ownerA);
      assert.strictEqual(flow1.flowId, "flow-1");
      yield* auth.cancel({ instanceId: antigravity, flowId: "flow-1" }, ownerA);
      assert.strictEqual(sharedGate.isReserved(antigravity), false);

      const flow2 = yield* auth.start({ instanceId: antigravity }, ownerA);
      assert.strictEqual(flow2.flowId, "flow-2");
      assert.strictEqual(sharedGate.getReservation(antigravity)?.flowId, "flow-2");
      assert.strictEqual(sharedGate.getReservation(antigravity)?.ownerSessionId, ownerA);

      // Delayed active and terminal snapshots from flow-1, plus a stale unattributed idle snapshot,
      // arrive on the same owner's subscription stream after flow-2 is reserved.
      subscribeEvents = [
        {
          instanceId: antigravity,
          phase: "waiting",
          flowId: "flow-1",
          expiresAt: null,
        } as unknown as ProviderAuthState,
        {
          instanceId: antigravity,
          phase: "verifying",
          flowId: "flow-1",
          expiresAt: null,
        } as unknown as ProviderAuthState,
        {
          instanceId: antigravity,
          phase: "cancelled",
          flowId: "flow-1",
          expiresAt: null,
        } as unknown as ProviderAuthState,
        {
          instanceId: antigravity,
          phase: "failed",
          flowId: "flow-1",
          expiresAt: null,
        } as unknown as ProviderAuthState,
        {
          instanceId: antigravity,
          phase: "idle",
          flowId: null,
          expiresAt: null,
        } as unknown as ProviderAuthState,
      ];
      yield* Stream.runDrain(auth.subscribe({ instanceId: antigravity }, ownerA));

      // flow-2 reservation must remain intact and continue blocking both another same-provider start
      // and same-provider settings credential writes.
      assert.strictEqual(sharedGate.getReservation(antigravity)?.flowId, "flow-2");
      assert.strictEqual(sharedGate.getReservation(antigravity)?.ownerSessionId, ownerA);

      const blockedStart = yield* auth
        .start({ instanceId: antigravitySecond }, ownerA)
        .pipe(Effect.flip);
      assert.strictEqual(blockedStart._tag, "ProviderSetupError");
      assert.include(blockedStart.detail, "Antigravity");

      const blockedWrite = yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: { lazurioFolder: "/home/person/Lazurio" },
          serverSettings,
          providerInstances: instances,
          providerRegistry: providers,
          patch: undefined,
          mutation: {
            operation: "upsert",
            instanceId: antigravity,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "AIza-stale-flow" },
            },
          },
          gate: sharedGate,
        },
        serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId: antigravity,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { authMethod: "gemini-api-key", apiKey: "AIza-stale-flow" },
          },
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(blockedWrite._tag, "ServerSettingsError");
      assert.include(String(blockedWrite.cause), "Antigravity");

      // Active and then terminal snapshots for flow-2 itself update and cleanly release the reservation.
      subscribeEvents = [
        {
          instanceId: antigravity,
          phase: "waiting",
          flowId: "flow-2",
          expiresAt: null,
        } as unknown as ProviderAuthState,
      ];
      yield* Stream.runDrain(auth.subscribe({ instanceId: antigravity }, ownerA));
      assert.strictEqual(sharedGate.getReservation(antigravity)?.flowId, "flow-2");

      subscribeEvents = [
        {
          instanceId: antigravity,
          phase: "succeeded",
          flowId: "flow-2",
          expiresAt: null,
        } as unknown as ProviderAuthState,
      ];
      yield* Stream.runDrain(auth.subscribe({ instanceId: antigravity }, ownerA));
      assert.strictEqual(sharedGate.isReserved(antigravity), false);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, signedOutCliProbe),
    );
  },
);
