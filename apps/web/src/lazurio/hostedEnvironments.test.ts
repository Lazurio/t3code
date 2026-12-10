import { describe, expect, it } from "@effect/vitest";
import { PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import * as Chunk from "effect/Chunk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
      const collected = yield* source.registrations.pipe(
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
      const emissions = Chunk.toReadonlyArray(collected);
      expect(emissions).toHaveLength(2);
      expect(emissions[0]?.map((entry) => entry.target.environmentId)).toEqual(["env-01"]);
      expect(emissions[1]?.map((entry) => entry.target.environmentId)).toEqual(["env-02"]);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(mergedLayer));
  });
});
