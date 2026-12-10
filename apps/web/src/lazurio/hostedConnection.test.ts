import { describe, expect, it } from "@effect/vitest";
import { resolveDirectBearerWebSocketConnection } from "@t3tools/client-runtime/authorization";
import {
  connectionRegistrationCatalogEntry,
  connectionRoutes,
  sendsTokenInClear,
  usableRoutes,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  LAZURIO_HOSTED_PLACEHOLDER_TOKEN,
  parseLazurioHostedEnvironmentUrl,
  toHostedPlatformRegistration,
} from "./hostedEnvironments";
import { makeHostSocketConstructor } from "./hostSocket";
import type { LazurioHostSocketRequest } from "./remoteDesktopBridge";

describe("Lazurio hosted Bearer connection contract (directWebSocketHeaders)", () => {
  it.effect(
    "resolves a hosted Bearer registration to a token-free lazurio-app:// socket without cleartext refusal",
    () => {
      const envId = "00000000-0000-4000-8000-0000000e0001";
      const registration = toHostedPlatformRegistration({
        environmentId: envId,
        label: "Hosted Work",
      });
      if (registration === null) {
        throw new Error("Expected valid hosted registration");
      }
      const entry = connectionRegistrationCatalogEntry(registration);
      const routes = connectionRoutes(entry);
      const firstRoute = routes[0];
      expect(routes).toHaveLength(1);
      if (firstRoute === undefined) {
        throw new Error("Expected one connection route");
      }
      expect(sendsTokenInClear(routes, firstRoute)).toBe(false);
      expect(usableRoutes(entry)).toHaveLength(1);

      const layerCapabilities = Layer.mergeAll(
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Effect.succeedNone,
          clerkToken: Effect.die(new Error("CloudSession must not be called for hosted Bearer")),
        }),
        Layer.succeed(ClientCapabilities.AnalyticsDevice, {
          id: Effect.succeedNone,
        }),
      );

      return Effect.gen(function* () {
        const resolved = yield* resolveDirectBearerWebSocketConnection({
          wsBaseUrl: registration.profile.wsBaseUrl,
          bearerToken: LAZURIO_HOSTED_PLACEHOLDER_TOKEN,
          clientMetadata: {
            surface: "desktop",
            deviceType: "desktop",
            os: "linux",
            appVersion: "1.0.0",
          },
          connectionMethod: "direct",
        });

        expect(resolved.socketHeaders).toEqual({
          authorization: `Bearer ${LAZURIO_HOSTED_PLACEHOLDER_TOKEN}`,
        });
        expect(resolved.socketUrl).not.toContain("wsTicket=");
        expect(resolved.socketUrl).not.toContain("dpop=");

        const parsed = parseLazurioHostedEnvironmentUrl(resolved.socketUrl);
        expect(parsed?.environmentId).toBe(envId);
        expect(parsed?.pathAndQuery.startsWith("/ws")).toBe(true);

        const openedRequests: LazurioHostSocketRequest[] = [];
        const ctor = makeHostSocketConstructor(() => (request) => {
          openedRequests.push(request);
          return { send: () => {}, close: () => {} };
        });
        ctor(resolved.socketUrl, { headers: resolved.socketHeaders });
        expect(openedRequests).toEqual([
          {
            environmentId: envId,
            pathAndQuery: parsed?.pathAndQuery ?? "",
          },
        ]);
      }).pipe(Effect.provide(layerCapabilities));
    },
  );
});
