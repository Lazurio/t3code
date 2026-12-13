import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  CredentialStore,
} from "@t3tools/client-runtime/connection";
import { PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { LazurioHostedEnvironment, LazurioHostedTransportHost } from "./remoteDesktopBridge";

// Exposes Lazurio App's main-process-managed Environments to client-runtime as platform-managed
// Bearer registrations on `lazurio-app://<envId>.env/` with a constant placeholder token.
// Real DPoP credentials and WebSocket tickets never enter the renderer (Lazurio/t3code#357).

const LAZURIO_HOSTED_SCHEME = "lazurio-app:" as const;
const LAZURIO_HOSTED_HOST_SUFFIX = ".env" as const;
export const LAZURIO_HOSTED_PLACEHOLDER_TOKEN = "lazurio-host" as const;
export const LAZURIO_HOSTED_CONNECTION_PREFIX = "lazurio-host:" as const;

const HOSTED_ENVIRONMENT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export interface ParsedLazurioHostedUrl {
  readonly environmentId: string;
  readonly pathAndQuery: string;
}

export function isValidHostedEnvironmentId(environmentId: string): boolean {
  return HOSTED_ENVIRONMENT_ID_PATTERN.test(environmentId);
}

export function lazurioHostedEnvironmentOrigin(environmentId: string): string {
  if (!isValidHostedEnvironmentId(environmentId)) {
    throw new Error(`Invalid Lazurio hosted environment id: ${environmentId}`);
  }
  return `${LAZURIO_HOSTED_SCHEME}//${environmentId}${LAZURIO_HOSTED_HOST_SUFFIX}`;
}

export function lazurioHostedEnvironmentBaseUrl(environmentId: string): string {
  return `${lazurioHostedEnvironmentOrigin(environmentId)}/`;
}

/**
 * Parses a host-proxied `lazurio-app://<envId>.env/...` URL and rejects credentials, custom ports,
 * or non-`.env` hosts (such as `lazurio-app://shell/`).
 */
export function parseLazurioHostedEnvironmentUrl(rawUrl: string): ParsedLazurioHostedUrl | null {
  const parsed = URL.parse(rawUrl);
  if (parsed === null) {
    return null;
  }
  if (
    parsed.protocol !== LAZURIO_HOSTED_SCHEME ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname.endsWith(LAZURIO_HOSTED_HOST_SUFFIX)) {
    return null;
  }
  const environmentId = hostname.slice(0, -LAZURIO_HOSTED_HOST_SUFFIX.length);
  if (!isValidHostedEnvironmentId(environmentId)) {
    return null;
  }
  const pathname = parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`;
  return {
    environmentId,
    pathAndQuery: `${pathname}${parsed.search}`,
  };
}

export function isLazurioHostedEnvironmentUrl(rawUrl: string): boolean {
  return parseLazurioHostedEnvironmentUrl(rawUrl) !== null;
}

export function toHostedPlatformRegistration(
  environment: LazurioHostedEnvironment,
): BearerConnectionRegistration | null {
  if (!isValidHostedEnvironmentId(environment.environmentId)) {
    return null;
  }
  const label = environment.label.trim();
  if (label.length === 0) {
    return null;
  }
  const environmentId = EnvironmentId.make(environment.environmentId);
  const connectionId = `${LAZURIO_HOSTED_CONNECTION_PREFIX}${environment.environmentId}`;
  const baseUrl = lazurioHostedEnvironmentBaseUrl(environment.environmentId);
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId,
      label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId,
      label,
      httpBaseUrl: baseUrl,
      wsBaseUrl: baseUrl,
    }),
    credential: new BearerConnectionCredential({
      token: LAZURIO_HOSTED_PLACEHOLDER_TOKEN,
    }),
  });
}

export function mapHostedPlatformRegistrations(
  environments: readonly LazurioHostedEnvironment[],
): ReadonlyArray<BearerConnectionRegistration> {
  const seen = new Set<string>();
  const registrations: Array<BearerConnectionRegistration> = [];
  for (const environment of environments) {
    if (seen.has(environment.environmentId)) {
      continue;
    }
    const registration = toHostedPlatformRegistration(environment);
    if (registration === null) {
      continue;
    }
    seen.add(environment.environmentId);
    registrations.push(registration);
  }
  return registrations;
}

// Keep the target identity across equivalent list refreshes. Removing it retires
// every socket bound to that object, even if the same id is advertised again.
export function makeHostedRegistrations() {
  const targets = new Map<string, BearerConnectionTarget>();
  return {
    replace(registrations: ReadonlyArray<BearerConnectionRegistration>) {
      const previous = new Map(targets);
      targets.clear();
      return registrations.map((registration) => {
        const { target } = registration;
        const old = previous.get(target.environmentId);
        if (old && old.label === target.label) {
          targets.set(target.environmentId, old);
          return new BearerConnectionRegistration({ ...registration, target: old });
        }
        targets.set(target.environmentId, target);
        return registration;
      });
    },
    bind({ target, environmentId }: { target: unknown; environmentId: string }) {
      const valid = () => targets.has(environmentId) && targets.get(environmentId) === target;
      return valid() ? valid : null;
    },
  };
}

function makeHostedPlatformConnectionSource(
  host: Pick<LazurioHostedTransportHost, "getHostedEnvironments" | "onHostedEnvironmentsChange">,
  current: Map<string, BearerConnectionCredential>,
  view: ReturnType<typeof makeHostedRegistrations>,
) {
  return PlatformConnectionSource.PlatformConnectionSource.of({
    registrations: Stream.callback<ReadonlyArray<BearerConnectionRegistration>>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const publish = (environments: readonly LazurioHostedEnvironment[]) => {
            const registrations = view.replace(mapHostedPlatformRegistrations(environments));
            current.clear();
            for (const { target, credential } of registrations) {
              if (
                credential._tag === "BearerConnectionCredential" &&
                credential.token === LAZURIO_HOSTED_PLACEHOLDER_TOKEN
              ) {
                current.set(target.connectionId, credential);
              }
            }
            Queue.offerUnsafe(queue, registrations);
          };
          let closed = false;
          let emittedFromSubscription = false;
          const unsubscribe = host.onHostedEnvironmentsChange((environments) => {
            if (closed) {
              return;
            }
            emittedFromSubscription = true;
            publish(environments);
          });
          void host.getHostedEnvironments().then(
            (environments) => {
              if (closed || emittedFromSubscription) {
                return;
              }
              publish(environments);
            },
            () => {
              if (closed || emittedFromSubscription) {
                return;
              }
              publish([]);
            },
          );
          return () => {
            closed = true;
            view.replace([]);
            current.clear();
            unsubscribe();
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ).pipe(Effect.asVoid),
    ),
  });
}

export function layerHostedPlatformConnectionSource(
  host: Pick<LazurioHostedTransportHost, "getHostedEnvironments" | "onHostedEnvironmentsChange">,
  view = makeHostedRegistrations(),
) {
  return Layer.effectContext(
    Effect.gen(function* () {
      const base = yield* CredentialStore.ConnectionCredentialStore;
      // The connection runtime subscribes once per view (connection/layer.ts).
      // The host's current list is the only source of placeholders. No catalog write, no
      // persistence, and no authority inferred from a connection id or URL.
      const current = new Map<string, BearerConnectionCredential>();
      const credentials = CredentialStore.make({
        get: (id) =>
          id.startsWith(LAZURIO_HOSTED_CONNECTION_PREFIX)
            ? Effect.sync(() => Option.fromUndefinedOr(current.get(id)))
            : base.get(id),
        put: (id, value) =>
          !id.startsWith(LAZURIO_HOSTED_CONNECTION_PREFIX)
            ? base.put(id, value)
            : Effect.suspend(() =>
                current.get(id) === value
                  ? Effect.void
                  : Effect.fail(
                      new ConnectionBlockedError({
                        reason: "configuration",
                        detail: "No matching hosted registration.",
                      }),
                    ),
              ),
        // A removal has already disappeared from the list. A delayed cleanup for an old
        // registration must not delete its replacement under the same id.
        remove: (id) =>
          id.startsWith(LAZURIO_HOSTED_CONNECTION_PREFIX) ? Effect.void : base.remove(id),
      });
      const source = makeHostedPlatformConnectionSource(host, current, view);
      return Context.make(PlatformConnectionSource.PlatformConnectionSource, source).pipe(
        Context.add(CredentialStore.ConnectionCredentialStore, credentials),
      );
    }),
  );
}
