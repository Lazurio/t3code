import { describe, expect, it } from "@effect/vitest";
import {
  BearerConnectionCredential,
  type BearerConnectionRegistration,
  ConnectionBlockedError,
  CredentialStore,
} from "@t3tools/client-runtime/connection";
import { PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import {
  isLazurioHostedEnvironmentUrl,
  isValidHostedEnvironmentId,
  LAZURIO_HOSTED_CONNECTION_PREFIX,
  LAZURIO_HOSTED_PLACEHOLDER_TOKEN,
  lazurioHostedEnvironmentBaseUrl,
  lazurioHostedEnvironmentOrigin,
  layerHostedPlatformConnectionSource,
  mapHostedPlatformRegistrations,
  parseLazurioHostedEnvironmentUrl,
  toHostedPlatformRegistration,
} from "./hostedEnvironments";
import type { LazurioHostedEnvironment } from "./remoteDesktopBridge";

describe("Lazurio hosted environment URLs and registrations", () => {
  it("builds and parses lazurio-app://<envId>.env/ URLs and rejects shell or malformed URLs", () => {
    const envId = "00000000-0000-4000-8000-0000000e0001";
    expect(isValidHostedEnvironmentId(envId)).toBe(true);
    expect(lazurioHostedEnvironmentOrigin(envId)).toBe(`lazurio-app://${envId}.env`);
    expect(lazurioHostedEnvironmentBaseUrl(envId)).toBe(`lazurio-app://${envId}.env/`);

    expect(parseLazurioHostedEnvironmentUrl(`lazurio-app://${envId}.env/ws?a=1&b=2#frag`)).toEqual({
      environmentId: envId,
      pathAndQuery: "/ws?a=1&b=2",
    });
    expect(parseLazurioHostedEnvironmentUrl(`lazurio-app://${envId}.env/ws/voice`)).toEqual({
      environmentId: envId,
      pathAndQuery: "/ws/voice",
    });
    expect(isLazurioHostedEnvironmentUrl(`lazurio-app://${envId}.env/`)).toBe(true);

    for (const invalid of [
      "lazurio-app://shell/index.html",
      "lazurio-app://shell/ws",
      "https://t3code.example.lazurio.io/ws",
      "wss://t3code.example.lazurio.io/ws",
      "lazurio-app://user:pass@env-01.env/ws",
      "lazurio-app://env-01.env:8443/ws",
      "lazurio-app://.env/ws",
      "lazurio-app://a.b.env/ws",
      "not a url",
    ]) {
      expect(parseLazurioHostedEnvironmentUrl(invalid)).toBeNull();
      expect(isLazurioHostedEnvironmentUrl(invalid)).toBe(false);
    }

    expect(() => lazurioHostedEnvironmentOrigin("bad.id")).toThrow(/Invalid Lazurio hosted/);
  });

  it("maps valid hosted environments into BearerConnectionRegistration with placeholder token only", () => {
    const envId = "00000000-0000-4000-8000-0000000e0001";
    const registration = toHostedPlatformRegistration({
      environmentId: envId,
      label: "  Pracovní Prostředí  ",
      organization: "Ukázková",
    });
    expect(registration).not.toBeNull();
    expect(registration?._tag).toBe("BearerConnectionRegistration");
    expect(registration?.target.environmentId).toBe(envId);
    expect(registration?.target.connectionId).toBe(`${LAZURIO_HOSTED_CONNECTION_PREFIX}${envId}`);
    expect(registration?.target.label).toBe("Pracovní Prostředí");
    expect(registration?.profile.httpBaseUrl).toBe(`lazurio-app://${envId}.env/`);
    expect(registration?.profile.wsBaseUrl).toBe(`lazurio-app://${envId}.env/`);
    expect(registration?.credential).toMatchObject({
      _tag: "BearerConnectionCredential",
      token: LAZURIO_HOSTED_PLACEHOLDER_TOKEN,
    });

    // Rejects invalid ids, empty labels, and deduplicates repeated environment ids.
    const mapped = mapHostedPlatformRegistrations([
      { environmentId: "bad.id", label: "Ignored" },
      { environmentId: envId, label: "   " },
      { environmentId: envId, label: "First" },
      { environmentId: envId, label: "Duplicate" },
      { environmentId: "env-02", label: "Second" },
    ]);
    expect(mapped.map((item) => item.target.label)).toEqual(["First", "Second"]);
  });

  it.effect("emits initial environments, live updates, and unsubscribes on scope close", () => {
    let listener: ((envs: readonly LazurioHostedEnvironment[]) => void) | undefined;
    const unsubscribe = vi.fn();
    const initial: readonly LazurioHostedEnvironment[] = [
      { environmentId: "env-01", label: "Work" },
    ];
    const host = {
      getHostedEnvironments: vi.fn(async () => initial),
      onHostedEnvironmentsChange: vi.fn(
        (cb: (envs: readonly LazurioHostedEnvironment[]) => void) => {
          listener = cb;
          return unsubscribe;
        },
      ),
    };

    const baseLayer = Layer.succeed(
      PlatformConnectionSource.PlatformConnectionSource,
      PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty }),
    );
    // Verifies Layer.merge replaces the empty PlatformConnectionSource with the hosted source.
    const mergedLayer = Layer.merge(baseLayer, layerHostedPlatformConnectionSource(host));

    return Effect.gen(function* () {
      const source = yield* PlatformConnectionSource.PlatformConnectionSource;
      let pushedUpdate = false;
      const emissions = yield* source.registrations.pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            if (!pushedUpdate) {
              pushedUpdate = true;
              listener?.([{ environmentId: "env-02", label: "Team" }]);
            }
          }),
        ),
        Stream.take(2),
        Stream.runCollect,
      );
      expect(emissions).toHaveLength(2);
      expect(emissions[0]?.map((entry) => entry.target.environmentId)).toEqual(["env-01"]);
      expect(emissions[1]?.map((entry) => entry.target.environmentId)).toEqual(["env-02"]);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(mergedLayer));
  });

  it.effect(
    "resolves only the current host registration while the desktop catalog stays closed",
    () => {
      const initial = Promise.withResolvers<ReadonlyArray<LazurioHostedEnvironment>>();
      const target = { environmentId: "env-01", label: "Work" };
      const id = "lazurio-host:env-01";
      let publish: (list: ReadonlyArray<LazurioHostedEnvironment>) => void;
      const host = {
        getHostedEnvironments: () => initial.promise,
        onHostedEnvironmentsChange: (listener: typeof publish) => {
          publish = listener;
          listener([target]);
          return () => {};
        },
      };
      const closed = Layer.succeed(
        CredentialStore.ConnectionCredentialStore,
        CredentialStore.make({
          get: () => Effect.succeedNone,
          put: () =>
            Effect.fail(
              new ConnectionBlockedError({ reason: "configuration", detail: "Closed catalog" }),
            ),
          remove: () => Effect.void,
        }),
      );

      return Effect.gen(function* () {
        const credentials = yield* CredentialStore.ConnectionCredentialStore;
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        const seen: Array<BearerConnectionRegistration> = [];
        yield* source.registrations.pipe(
          Stream.take(3),
          Stream.runForEach((entries) =>
            Effect.gen(function* () {
              const entry = entries[0];
              if (entry === undefined) {
                expect(yield* credentials.get(id)).toEqual(Option.none());
                publish([target]);
                return;
              }
              if (entry._tag !== "BearerConnectionRegistration")
                throw new Error("Expected hosted target");
              yield* credentials.put(id, entry.credential);
              expect(yield* credentials.get(id)).toEqual(Option.some(entry.credential));
              expect(yield* credentials.get("lazurio-host:foreign")).toEqual(Option.none());
              expect(
                yield* Effect.isFailure(credentials.put("lazurio-host:foreign", entry.credential)),
              ).toBe(true);
              expect(
                yield* Effect.isFailure(
                  credentials.put(id, new BearerConnectionCredential({ token: "other" })),
                ),
              ).toBe(true);
              const previous = seen[0];
              seen.push(entry);
              if (!previous) {
                publish([]);
                initial.resolve([{ environmentId: "stale", label: "Old" }]);
                yield* Effect.promise(() => initial.promise);
                expect(yield* credentials.get("lazurio-host:stale")).toEqual(Option.none());
                expect(yield* Effect.isFailure(credentials.put(id, entry.credential))).toBe(true);
              } else {
                expect(yield* Effect.isFailure(credentials.put(id, previous.credential))).toBe(
                  true,
                );
                yield* credentials.remove(id);
                expect(yield* credentials.get(id)).toEqual(Option.some(entry.credential));
              }
            }),
          ),
        );
        expect(seen).toHaveLength(2);
        publish([target]);
        expect(yield* credentials.get(id)).toEqual(Option.none());
      }).pipe(Effect.provide(Layer.merge(closed, layerHostedPlatformConnectionSource(host))));
    },
  );
});
