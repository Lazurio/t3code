import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as DirectAiPolicy from "./directAiPolicy.ts";

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly authStatus: ServerProvider["auth"]["status"];
}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    status: input.authStatus === "authenticated" ? "ready" : "warning",
    auth: { status: input.authStatus },
  }) as unknown as ServerProvider;

const makeRegistryLayers = (
  providers: ReadonlyArray<ServerProvider>,
  onRefresh?: (instanceId: ProviderInstanceId) => void,
) => {
  const instances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"] = {
    getInstance: (instanceId) =>
      Effect.succeed(
        providers.find((provider) => provider.instanceId === instanceId)
          ? ({
              instanceId,
              driverKind: providers.find((provider) => provider.instanceId === instanceId)!.driver,
              enabled: providers.find((provider) => provider.instanceId === instanceId)!.enabled,
            } as ProviderInstance)
          : undefined,
      ),
    listInstances: Effect.succeed(
      providers.map(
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
  };
  const registry: ProviderRegistry.ProviderRegistry["Service"] = {
    getProviders: Effect.succeed(providers),
    refresh: () => Effect.succeed(providers),
    refreshInstance: (instanceId) =>
      Effect.sync(() => {
        onRefresh?.(instanceId);
        return providers;
      }),
    reloadSecretsAndRefresh: () => Effect.succeed(providers),
    rebuildMissingAndRefresh: Effect.succeed(providers),
    applySecretAndRefresh: () => Effect.succeed(providers),
    refreshAfterUpdate: () => Effect.succeed(providers),
    refreshWorkspaceSnapshot: () => Effect.succeed(providers),
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
    setProviderMaintenanceActionState: () => Effect.succeed(providers),
    streamChanges: Stream.empty,
  };
  return { instances, registry };
};

it("parses Codex and Claude CLI auth status outputs fail-closed", () => {
  assert.strictEqual(
    DirectAiPolicy.parseCodexCliAuthStatus({ kind: "missing" }),
    "unauthenticated",
  );
  assert.strictEqual(DirectAiPolicy.parseCodexCliAuthStatus({ kind: "error" }), "unknown");
  assert.strictEqual(
    DirectAiPolicy.parseCodexCliAuthStatus({
      kind: "exited",
      exitCode: 0,
      stdout: "Logged in using ChatGPT\n",
    }),
    "authenticated",
  );
  assert.strictEqual(
    DirectAiPolicy.parseCodexCliAuthStatus({
      kind: "exited",
      exitCode: 1,
      stderr: "Not logged in\n",
    }),
    "unauthenticated",
  );
  assert.strictEqual(
    DirectAiPolicy.parseCodexCliAuthStatus({
      kind: "exited",
      exitCode: 1,
      stderr: "Error loading configuration\n",
    }),
    "unknown",
  );

  assert.strictEqual(
    DirectAiPolicy.parseClaudeCliAuthStatus({ kind: "missing" }),
    "unauthenticated",
  );
  assert.strictEqual(DirectAiPolicy.parseClaudeCliAuthStatus({ kind: "error" }), "unknown");
  assert.strictEqual(
    DirectAiPolicy.parseClaudeCliAuthStatus({
      kind: "exited",
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, email: "person@example.com" }),
    }),
    "authenticated",
  );
  assert.strictEqual(
    DirectAiPolicy.parseClaudeCliAuthStatus({
      kind: "exited",
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: false }),
    }),
    "unauthenticated",
  );
  assert.strictEqual(
    DirectAiPolicy.parseClaudeCliAuthStatus({
      kind: "exited",
      exitCode: 0,
      stdout: "not json",
    }),
    "unknown",
  );
});

it.effect(
  "enforces single-slot built-in AI providers and per-provider single active account on settings mutations while allowing distinct providers simultaneously",
  () => {
    const lazurio = { lazurioFolder: "/home/person/Lazurio" };
    const codexSignedIn = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      authStatus: "authenticated",
    });
    const claudeSignedIn = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      authStatus: "authenticated",
    });
    const antigravitySignedOut = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      authStatus: "unknown",
    });
    const cursorSignedIn = makeProvider({
      instanceId: "cursor",
      driver: "cursor",
      displayName: "Grok Build",
      authStatus: "authenticated",
    });
    const opencodeSignedOut = makeProvider({
      instanceId: "opencode",
      driver: "opencode",
      displayName: "OpenCode",
      authStatus: "unauthenticated",
    });
    const refreshed: ProviderInstanceId[] = [];
    const { instances, registry } = makeRegistryLayers(
      [codexSignedIn, claudeSignedIn, antigravitySignedOut, cursorSignedIn, opencodeSignedOut],
      (id) => refreshed.push(id),
    );

    return Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;

      // Extra instance of a single-slot AI provider is always rejected (create, patch, or driver change).
      const extraAntigravity = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "create",
          instanceId: ProviderInstanceId.make("antigravity_work"),
          instance: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
      }).pipe(Effect.flip);
      assert.strictEqual(extraAntigravity._tag, "ServerSettingsError");
      assert.strictEqual(extraAntigravity.operation, "write-managed-setting");

      const extraCodexViaPatch = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: {
          providerInstances: {
            [ProviderInstanceId.make("codex_second")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
            },
          },
        },
        mutation: undefined,
      }).pipe(Effect.flip);
      assert.strictEqual(extraCodexViaPatch._tag, "ServerSettingsError");

      const extraClaudeViaPatch = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: {
          providerInstances: {
            [ProviderInstanceId.make("claude_second")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
            },
          },
        },
        mutation: undefined,
      }).pipe(Effect.flip);
      assert.strictEqual(extraClaudeViaPatch._tag, "ServerSettingsError");

      // Creating a second instance for a provider that ALREADY has an active account is rejected.
      const extraCursor = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "create",
          instanceId: ProviderInstanceId.make("cursor_work"),
          instance: { driver: ProviderDriverKind.make("cursor"), enabled: true },
        },
      }).pipe(Effect.flip);
      assert.strictEqual(extraCursor._tag, "ServerSettingsError");
      assert.include(String(extraCursor.cause), "Grok Build");
      assert.isAbove(refreshed.length, 0);

      // Adding credentials to Claude while Claude is ALREADY signed in is rejected.
      const duplicateClaudeKey = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("claudeAgent"),
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              { name: "ANTHROPIC_API_KEY", value: "sk-anthropic-second", sensitive: true },
            ],
          },
        },
      }).pipe(Effect.flip);
      assert.strictEqual(duplicateClaudeKey._tag, "ServerSettingsError");
      assert.include(String(duplicateClaudeKey.cause), "Claude");

      // Adding Antigravity API-key credentials while Codex AND Claude are ALREADY signed in IS ALLOWED
      // (three distinct providers simultaneously: Codex + Claude + Antigravity).
      yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("antigravity"),
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { authMethod: "gemini-api-key", apiKey: "AIza-test-key" },
          },
        },
      });

      // Creating a new instance of a distinct signed-out provider (OpenCode) while Codex, Claude,
      // and Grok Build are signed in is also allowed.
      yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "create",
          instanceId: ProviderInstanceId.make("opencode_work"),
          instance: { driver: ProviderDriverKind.make("opencode"), enabled: true },
        },
      });

      // Enabling Antigravity without credentials, editing display settings, and removing an extra
      // instance remain allowed.
      yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("antigravity"),
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { authMethod: "oauth-personal" },
          },
        },
      });
      yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: undefined,
        mutation: {
          operation: "remove",
          instanceId: ProviderInstanceId.make("legacy_extra"),
        },
      });
    }).pipe(
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, {
        checkCodex: () => Effect.succeed("unauthenticated"),
        checkClaude: () => Effect.succeed("unauthenticated"),
      }),
    );
  },
);

it("does not treat redacted secret echoes on unrelated edits as new credentials", () => {
  const previous = {
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    config: { authMethod: "gemini-api-key", apiKey: "stored-secret" },
  };
  const nextAccentOnly = {
    ...previous,
    accentColor: "#2563eb",
    config: { authMethod: "gemini-api-key", apiKey: SECRET_REDACTED },
  };
  assert.strictEqual(
    DirectAiPolicy.introducesOrActivatesProviderCredentials(previous, nextAccentOnly),
    false,
  );

  const nextChangedKey = {
    ...previous,
    config: { authMethod: "gemini-api-key", apiKey: "brand-new-secret" },
  };
  assert.strictEqual(
    DirectAiPolicy.introducesOrActivatesProviderCredentials(previous, nextChangedKey),
    true,
  );

  // Reassigning an instance to a different driver while keeping the same (or redacted)
  // credentials activates credentials for the new driver.
  const previousOtherDriver = {
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-existing", sensitive: true }],
  };
  assert.strictEqual(
    DirectAiPolicy.introducesOrActivatesProviderCredentials(previousOtherDriver, {
      ...previousOtherDriver,
      driver: ProviderDriverKind.make("opencode"),
    }),
    true,
  );
  assert.strictEqual(
    DirectAiPolicy.introducesOrActivatesProviderCredentials(previousOtherDriver, {
      driver: ProviderDriverKind.make("opencode"),
      enabled: true,
      environment: [
        {
          name: "OPENROUTER_API_KEY",
          value: SECRET_REDACTED,
          sensitive: true,
          valueRedacted: true,
        },
      ],
    }),
    true,
  );
});

it.effect(
  "probes disabled Codex/Claude CLIs for the same provider without blocking distinct providers",
  () => {
    const disabledCodex = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: false,
      installed: false,
      authStatus: "unknown",
    });
    const disabledClaude = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: false,
      installed: false,
      authStatus: "unknown",
    });
    const antigravitySignedOut = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      authStatus: "unknown",
    });
    const { instances, registry } = makeRegistryLayers([
      disabledCodex,
      disabledClaude,
      antigravitySignedOut,
    ]);

    return Effect.gen(function* () {
      // Disabled Codex CLI signed in blocks adding a second Codex account...
      const codexVerdict = yield* DirectAiPolicy.checkSingleActiveAiAccountLive({
        instances,
        providers: registry,
        targetDriver: ProviderDriverKind.make("codex"),
      });
      assert.deepStrictEqual(codexVerdict, {
        allowed: false,
        reason: "already-signed-in",
        active: ["Codex"],
      });

      // ...and disabled Claude CLI signed in blocks adding a second Claude account...
      const claudeVerdict = yield* DirectAiPolicy.checkSingleActiveAiAccountLive({
        instances,
        providers: registry,
        targetDriver: ProviderDriverKind.make("claudeAgent"),
      });
      assert.deepStrictEqual(claudeVerdict, {
        allowed: false,
        reason: "already-signed-in",
        active: ["Claude"],
      });

      // ...while Antigravity (a distinct provider) remains allowed simultaneously.
      const antigravityVerdict = yield* DirectAiPolicy.checkSingleActiveAiAccountLive({
        instances,
        providers: registry,
        targetDriver: ProviderDriverKind.make("antigravity"),
      });
      assert.deepStrictEqual(antigravityVerdict, { allowed: true });
    }).pipe(
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, {
        checkCodex: () => Effect.succeed("authenticated"),
        checkClaude: () => Effect.succeed("authenticated"),
      }),
    );
  },
);

it.effect(
  "allows a batch patch activating distinct providers while rejecting two accounts for the same provider or a conflict on any target provider",
  () => {
    const lazurio = { lazurioFolder: "/home/person/Lazurio" };
    const { instances, registry } = makeRegistryLayers([
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        authStatus: "unauthenticated",
      }),
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        authStatus: "unauthenticated",
      }),
      makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity",
        authStatus: "unknown",
      }),
      makeProvider({
        instanceId: "opencode",
        driver: "opencode",
        displayName: "OpenCode",
        authStatus: "unauthenticated",
      }),
    ]);

    return Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;

      // Batch patch activating Codex + Claude + Antigravity (three distinct providers, one each) succeeds.
      yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: {
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              environment: [{ name: "OPENAI_API_KEY", value: "sk-openai-test", sensitive: true }],
            },
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [
                { name: "ANTHROPIC_API_KEY", value: "sk-anthropic-test", sensitive: true },
              ],
            },
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "AIza-test-key" },
            },
          },
        },
        mutation: undefined,
      });

      // Batch patch activating TWO instances of the SAME provider (OpenCode + OpenCode Work) is rejected.
      const sameProviderBatchErr = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed(
        {
          config: lazurio,
          serverSettings,
          providerInstances: instances,
          providerRegistry: registry,
          patch: {
            providerInstances: {
              [ProviderInstanceId.make("opencode")]: {
                driver: ProviderDriverKind.make("opencode"),
                enabled: true,
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-1", sensitive: true }],
              },
              [ProviderInstanceId.make("opencode_work")]: {
                driver: ProviderDriverKind.make("opencode"),
                displayName: "OpenCode Work",
                enabled: true,
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-2", sensitive: true }],
              },
            },
          },
          mutation: undefined,
        },
      ).pipe(Effect.flip);
      assert.strictEqual(sameProviderBatchErr._tag, "ServerSettingsError");
      assert.strictEqual(sameProviderBatchErr.operation, "write-managed-setting");
      assert.include(String(sameProviderBatchErr.cause), "OpenCode");
      assert.include(String(sameProviderBatchErr.cause), "OpenCode Work");

      // Combined patch + mutation activating TWO instances of the SAME provider is also rejected.
      const combinedSameProviderErr =
        yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
          config: lazurio,
          serverSettings,
          providerInstances: instances,
          providerRegistry: registry,
          patch: {
            providerInstances: {
              [ProviderInstanceId.make("opencode")]: {
                driver: ProviderDriverKind.make("opencode"),
                enabled: true,
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-1", sensitive: true }],
              },
            },
          },
          mutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("opencode_work"),
            instance: {
              driver: ProviderDriverKind.make("opencode"),
              displayName: "OpenCode Work",
              enabled: true,
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-2", sensitive: true }],
            },
          },
        }).pipe(Effect.flip);
      assert.strictEqual(combinedSameProviderErr._tag, "ServerSettingsError");
      assert.include(String(combinedSameProviderErr.cause), "OpenCode");

      // If one provider in a multi-provider batch is already active in persisted settings, the whole
      // batch fails atomically even when another provider in the same batch is signed out.
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId: ProviderInstanceId.make("claudeAgent"),
        instance: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          environment: [{ name: "ANTHROPIC_API_KEY", value: "sk-existing", sensitive: true }],
        },
      });
      const partialConflictErr = yield* DirectAiPolicy.assertProviderInstanceSettingsWriteAllowed({
        config: lazurio,
        serverSettings,
        providerInstances: instances,
        providerRegistry: registry,
        patch: {
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "AIza-ok" },
            },
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [
                { name: "ANTHROPIC_API_KEY", value: "sk-replacement", sensitive: true },
              ],
            },
          },
        },
        mutation: undefined,
      }).pipe(Effect.flip);
      assert.strictEqual(partialConflictErr._tag, "ServerSettingsError");
      assert.include(String(partialConflictErr.cause), "Claude");
    }).pipe(
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, {
        checkCodex: () => Effect.succeed("unauthenticated"),
        checkClaude: () => Effect.succeed("unauthenticated"),
      }),
    );
  },
);

it.effect(
  "serializes concurrent same-provider credential writes atomically while allowing distinct providers and scoping sign-in reservations per provider",
  () => {
    const lazurio = { lazurioFolder: "/home/person/Lazurio" };
    const { instances, registry } = makeRegistryLayers([
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        authStatus: "unauthenticated",
      }),
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        authStatus: "unauthenticated",
      }),
      makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity",
        authStatus: "unknown",
      }),
      makeProvider({
        instanceId: "opencode",
        driver: "opencode",
        displayName: "OpenCode",
        authStatus: "unauthenticated",
      }),
    ]);

    return Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;
      const gate = DirectAiPolicy.makeDirectAiGate();

      // An active Antigravity sign-in reservation blocks adding Antigravity credentials...
      const nowMs = yield* Clock.currentTimeMillis;
      gate.reserve({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        label: "Antigravity",
        flowId: "flow-active",
        ownerSessionId: "owner-1",
        expiresAtMs: nowMs + 60_000,
      });
      const sameProviderReservedErr = yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: lazurio,
          serverSettings,
          providerInstances: instances,
          providerRegistry: registry,
          patch: undefined,
          mutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("antigravity"),
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { authMethod: "gemini-api-key", apiKey: "AIza-race" },
            },
          },
          gate,
        },
        serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("antigravity"),
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { authMethod: "gemini-api-key", apiKey: "AIza-race" },
          },
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(sameProviderReservedErr._tag, "ServerSettingsError");
      assert.include(String(sameProviderReservedErr.cause), "Antigravity");

      // ...while adding credentials for a DIFFERENT provider (Claude) succeeds concurrently.
      yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: lazurio,
          serverSettings,
          providerInstances: instances,
          providerRegistry: registry,
          patch: undefined,
          mutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make("claudeAgent"),
            instance: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [
                { name: "ANTHROPIC_API_KEY", value: "sk-anthropic-ok", sensitive: true },
              ],
            },
          },
          gate,
        },
        serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("claudeAgent"),
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [{ name: "ANTHROPIC_API_KEY", value: "sk-anthropic-ok", sensitive: true }],
          },
        }),
      );

      gate.release(ProviderInstanceId.make("antigravity"), "flow-active");

      // Two concurrent writes targeting TWO instances of the SAME provider (opencode + opencode_work)
      // while ProviderRegistry still shows both signed out: exactly one commits, the second fails atomically.
      const opencodeDefault = {
        operation: "upsert" as const,
        instanceId: ProviderInstanceId.make("opencode"),
        instance: {
          driver: ProviderDriverKind.make("opencode"),
          enabled: true,
          environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-1", sensitive: true }],
        },
      };
      const opencodeSecond = {
        operation: "create" as const,
        instanceId: ProviderInstanceId.make("opencode_work"),
        instance: {
          driver: ProviderDriverKind.make("opencode"),
          displayName: "OpenCode Work",
          enabled: true,
          environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-2", sensitive: true }],
        },
      };
      const [firstExit, secondExit] = yield* Effect.all(
        [
          Effect.exit(
            DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
              {
                config: lazurio,
                serverSettings,
                providerInstances: instances,
                providerRegistry: registry,
                patch: undefined,
                mutation: opencodeDefault,
                gate,
              },
              serverSettings.updateProviderInstance(opencodeDefault),
            ),
          ),
          Effect.exit(
            DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
              {
                config: lazurio,
                serverSettings,
                providerInstances: instances,
                providerRegistry: registry,
                patch: undefined,
                mutation: opencodeSecond,
                gate,
              },
              serverSettings.updateProviderInstance(opencodeSecond),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      assert.strictEqual(
        Number(firstExit._tag === "Success") + Number(secondExit._tag === "Success"),
        1,
      );
      const saved = yield* serverSettings.getSettings;
      const opencodeCredentialedIds = Object.entries(saved.providerInstances)
        .filter(
          ([, instance]) =>
            instance.driver === "opencode" && DirectAiPolicy.hasActiveProviderCredentials(instance),
        )
        .map(([id]) => id);
      assert.strictEqual(opencodeCredentialedIds.length, 1);
    }).pipe(
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, {
        checkCodex: () => Effect.succeed("unauthenticated"),
        checkClaude: () => Effect.succeed("unauthenticated"),
      }),
    );
  },
);

it.effect(
  "blocks changing an existing default-ID instance's driver with active credentials when the target provider already has an active account or an in-flight sign-in",
  () => {
    const lazurio = { lazurioFolder: "/home/person/Lazurio" };
    const opencodeDefaultId = ProviderInstanceId.make("opencode");
    const opencodeWorkId = ProviderInstanceId.make("opencode_work");
    const initialSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [opencodeDefaultId]: {
          driver: ProviderDriverKind.make("cursor"),
          enabled: true,
          environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-carried", sensitive: true }],
        },
      },
    };
    const retypedMutation = {
      operation: "upsert" as const,
      instanceId: opencodeDefaultId,
      instance: {
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        environment: [{ name: "OPENROUTER_API_KEY", value: "sk-or-carried", sensitive: true }],
      },
    };

    const withActiveOpencode = makeRegistryLayers([
      makeProvider({
        instanceId: "opencode_work",
        driver: "opencode",
        displayName: "OpenCode Work",
        authStatus: "authenticated",
      }),
    ]);
    const withSignedOutOpencode = makeRegistryLayers([
      makeProvider({
        instanceId: "opencode_work",
        driver: "opencode",
        displayName: "OpenCode Work",
        authStatus: "unauthenticated",
      }),
    ]);

    return Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsService.ServerSettingsService;
      const gate = DirectAiPolicy.makeDirectAiGate();

      // 1. Blocked when another instance of the target driver (opencode_work) is already authenticated.
      const activeErr = yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: lazurio,
          serverSettings,
          providerInstances: withActiveOpencode.instances,
          providerRegistry: withActiveOpencode.registry,
          patch: undefined,
          mutation: retypedMutation,
          gate,
        },
        serverSettings.updateProviderInstance(retypedMutation),
      ).pipe(Effect.flip);
      assert.strictEqual(activeErr._tag, "ServerSettingsError");
      assert.include(String(activeErr.cause), "OpenCode Work");

      // 2. Blocked when the target driver has an in-flight sign-in reservation even if not yet authenticated.
      const nowMs = yield* Clock.currentTimeMillis;
      gate.reserve({
        instanceId: opencodeWorkId,
        driver: ProviderDriverKind.make("opencode"),
        label: "OpenCode Work",
        flowId: "flow-opencode-work",
        ownerSessionId: "owner-1",
        expiresAtMs: nowMs + 60_000,
      });
      const reservedErr = yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: lazurio,
          serverSettings,
          providerInstances: withSignedOutOpencode.instances,
          providerRegistry: withSignedOutOpencode.registry,
          patch: undefined,
          mutation: retypedMutation,
          gate,
        },
        serverSettings.updateProviderInstance(retypedMutation),
      ).pipe(Effect.flip);
      assert.strictEqual(reservedErr._tag, "ServerSettingsError");
      assert.include(String(reservedErr.cause), "OpenCode Work");

      // 3. Allowed once the target driver has neither an active account nor an in-flight sign-in.
      gate.release(opencodeWorkId, "flow-opencode-work");
      yield* DirectAiPolicy.withProviderInstanceSettingsWriteGuard(
        {
          config: lazurio,
          serverSettings,
          providerInstances: withSignedOutOpencode.instances,
          providerRegistry: withSignedOutOpencode.registry,
          patch: undefined,
          mutation: retypedMutation,
          gate,
        },
        serverSettings.updateProviderInstance(retypedMutation),
      );
      const saved = yield* serverSettings.getSettings;
      assert.strictEqual(saved.providerInstances[opencodeDefaultId]?.driver, "opencode");
    }).pipe(
      Effect.provide(ServerSettingsService.layerTest(initialSettings)),
      Effect.provideService(DirectAiPolicy.LazurioCliAuthProbe, {
        checkCodex: () => Effect.succeed("unauthenticated"),
        checkClaude: () => Effect.succeed("unauthenticated"),
      }),
    );
  },
);
