/**
 * Lazurio overlay (root decisions 0181, 0201 point 4, Lazurio/t3code#46): refuses T3's own Codex
 * sign-in/handoff and enforces at most one active account per AI provider before starting any new
 * sign-in on a Lazurio Environment, while always keeping manual sign-out open and allowing
 * distinct providers (e.g. Codex, Claude, Antigravity) to stay signed in simultaneously.
 */
import {
  PROVIDER_DISPLAY_NAMES,
  ProviderSetupError,
  type ChatGptHandoffInput,
  type ProviderAuthState,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as DirectAiPolicy from "./directAiPolicy.ts";

export const LAZURIO_CODEX_SIGN_IN =
  "On a Lazurio Environment, Codex signs in through Lazurio on the Environment's Getting started page, not in T3 Code.";

export const LAZURIO_CHATGPT_HANDOFF =
  "A Lazurio Environment does not sign in to ChatGPT for another Environment.";

/**
 * Upstream's auth service from `live`, refusing T3's own Codex sign-in and enforcing at most one
 * active account per AI provider atomically across the entire sign-in flow on a Lazurio
 * Environment.
 */
export const guard = <E, R>(live: Layer.Layer<ProviderAuthService.ProviderAuthService, E, R>) =>
  Layer.effect(
    ProviderAuthService.ProviderAuthService,
    Effect.gen(function* () {
      const auth = yield* ProviderAuthService.ProviderAuthService;
      const config = yield* ServerConfig.ServerConfig;
      if (config.lazurioFolder === undefined) return auth;
      const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const buildProviders = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
      const buildServerSettings = yield* Effect.serviceOption(
        ServerSettingsService.ServerSettingsService,
      );
      const gate = (yield* DirectAiPolicy.LazurioDirectAiGate) ?? DirectAiPolicy.makeDirectAiGate();

      const resolveDriver = Effect.fn("LazurioProviderSignIn.resolveDriver")(function* (
        instanceId: ProviderInstanceId,
        operation: string,
      ) {
        const instance = yield* registry.getInstance(instanceId);
        if (instance === undefined) {
          return yield* new ProviderSetupError({
            instanceId,
            operation,
            detail: DirectAiPolicy.LAZURIO_PROVIDER_STATUS_UNAVAILABLE,
          });
        }
        return instance.driverKind;
      });

      const refuseCodex = (
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        operation: string,
      ): Effect.Effect<void, ProviderSetupError> =>
        driver === "codex"
          ? Effect.fail(
              new ProviderSetupError({ instanceId, operation, detail: LAZURIO_CODEX_SIGN_IN }),
            )
          : Effect.void;

      const resolveDescriptor = (instanceId: ProviderInstanceId) =>
        Effect.map(registry.getInstance(instanceId), (instance) => ({
          driver: instance?.driverKind,
          label:
            instance === undefined
              ? instanceId
              : (PROVIDER_DISPLAY_NAMES[
                  instance.driverKind as keyof typeof PROVIDER_DISPLAY_NAMES
                ] ?? instanceId),
        }));

      const syncAuthoritativeReservation = Effect.fn(
        "LazurioProviderSignIn.syncAuthoritativeReservation",
      )(function* (
        instanceId: ProviderInstanceId,
        ownerSessionId: string | null,
        nextState: ProviderAuthState,
      ) {
        const existing = gate.getReservation(instanceId);
        if (DirectAiPolicy.isActiveSignInPhase(nextState.phase)) {
          const [nowMs, descriptor] = yield* Effect.all([
            Clock.currentTimeMillis,
            resolveDescriptor(instanceId),
          ]);
          const driver = descriptor.driver ?? existing?.driver;
          if (driver === undefined) return;
          gate.reserve({
            instanceId,
            driver,
            label: descriptor.label,
            flowId: nextState.flowId ?? existing?.flowId ?? null,
            ownerSessionId: ownerSessionId ?? existing?.ownerSessionId ?? null,
            expiresAtMs: DirectAiPolicy.resolveReservationExpiryMs(nextState.expiresAt, nowMs),
          });
          return;
        }
        gate.release(instanceId, nextState.flowId ?? null, ownerSessionId);
      });

      const syncSubscriptionReservation = Effect.fn(
        "LazurioProviderSignIn.syncSubscriptionReservation",
      )(function* (
        instanceId: ProviderInstanceId,
        subscriberSessionId: string,
        nextState: ProviderAuthState,
      ) {
        const existing = gate.getReservation(instanceId);
        if (existing === undefined) return;
        const isOwner =
          existing.ownerSessionId !== null && existing.ownerSessionId === subscriberSessionId;
        const nextFlowId = nextState.flowId ?? null;
        // Non-owner subscribers receive a masked snapshot (flowId: null, expiresAt: null);
        // never let a non-owner snapshot overwrite or drop the authoritative flow reservation.
        if (!isOwner && (existing.flowId === null || nextFlowId !== existing.flowId)) {
          return;
        }
        // When the reservation tracks a concrete flowId, ignore snapshots from any other flow
        // (including delayed active or terminal events from a previous flow of the same owner)
        // and unattributed snapshots (flowId: null).
        if (existing.flowId !== null && nextFlowId !== existing.flowId) {
          return;
        }
        if (DirectAiPolicy.isActiveSignInPhase(nextState.phase)) {
          const nowMs = yield* Clock.currentTimeMillis;
          const current = gate.getReservation(instanceId);
          if (current !== existing) return;
          gate.reserve({
            ...current,
            flowId: current.flowId ?? nextFlowId,
            expiresAtMs:
              nextState.expiresAt !== null && nextState.expiresAt !== undefined
                ? DirectAiPolicy.resolveReservationExpiryMs(nextState.expiresAt, nowMs)
                : current.expiresAtMs,
          });
          return;
        }
        gate.release(instanceId, existing.flowId, existing.ownerSessionId);
      });

      const ensureNoOtherReservation = Effect.fn("LazurioProviderSignIn.ensureNoOtherReservation")(
        function* (instanceId: ProviderInstanceId, driver: ProviderDriverKind, operation: string) {
          const nowMs = yield* Clock.currentTimeMillis;
          const others = gate.getActiveReservations(nowMs, {
            driver,
            excludeInstanceId: instanceId,
          });
          if (others.length > 0) {
            return yield* new ProviderSetupError({
              instanceId,
              operation,
              detail: DirectAiPolicy.formatSignInInProgressMessage(
                others.map((entry) => entry.label),
              ),
            });
          }
        },
      );

      const ensureSingleActiveAccount = Effect.fn(
        "LazurioProviderSignIn.ensureSingleActiveAccount",
      )(function* (instanceId: ProviderInstanceId, driver: ProviderDriverKind, operation: string) {
        const providersOption = Option.isSome(buildProviders)
          ? buildProviders
          : yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
        if (Option.isNone(providersOption)) {
          return yield* new ProviderSetupError({
            instanceId,
            operation,
            detail: DirectAiPolicy.LAZURIO_PROVIDER_STATUS_UNAVAILABLE,
          });
        }
        const serverSettingsOption = Option.isSome(buildServerSettings)
          ? buildServerSettings
          : yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
        const verdict = yield* DirectAiPolicy.checkSingleActiveAiAccountLive({
          instances: registry,
          providers: providersOption.value,
          serverSettings: Option.getOrUndefined(serverSettingsOption),
          targetDriver: driver,
        });
        if (!verdict.allowed) {
          return yield* new ProviderSetupError({
            instanceId,
            operation,
            detail: DirectAiPolicy.formatSingleAccountBlockMessage(verdict),
          });
        }
      });

      const enforceBeforeSignIn = (instanceId: ProviderInstanceId, operation: string) =>
        resolveDriver(instanceId, operation).pipe(
          Effect.flatMap((driver) =>
            refuseCodex(instanceId, driver, operation).pipe(
              Effect.andThen(() => ensureNoOtherReservation(instanceId, driver, operation)),
              Effect.andThen(() => ensureSingleActiveAccount(instanceId, driver, operation)),
            ),
          ),
        );

      const enforceDuringFlow = (
        instanceId: ProviderInstanceId,
        flowId: string,
        ownerSessionId: string,
        operation: "respond" | "complete",
      ) =>
        enforceBeforeSignIn(instanceId, operation).pipe(
          Effect.tapError(() =>
            auth.cancel({ instanceId, flowId }, ownerSessionId).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  gate.release(instanceId, flowId, ownerSessionId);
                }),
              ),
              Effect.ignore,
            ),
          ),
        );

      return ProviderAuthService.ProviderAuthService.of({
        ...auth,
        start: Effect.fn("LazurioProviderSignIn.start")((input, ownerSessionId) =>
          gate.withPermit(
            enforceBeforeSignIn(input.instanceId, "start").pipe(
              Effect.andThen(() => auth.start(input, ownerSessionId)),
              Effect.tap((nextState) =>
                syncAuthoritativeReservation(input.instanceId, ownerSessionId, nextState),
              ),
            ),
          ),
        ),
        respond: Effect.fn("LazurioProviderSignIn.respond")((input, ownerSessionId) =>
          gate.withPermit(
            enforceDuringFlow(input.instanceId, input.flowId, ownerSessionId, "respond").pipe(
              Effect.andThen(() => auth.respond(input, ownerSessionId)),
              Effect.tap((nextState) =>
                syncAuthoritativeReservation(input.instanceId, ownerSessionId, nextState),
              ),
            ),
          ),
        ),
        complete: Effect.fn("LazurioProviderSignIn.complete")((input, ownerSessionId) =>
          gate.withPermit(
            enforceDuringFlow(input.instanceId, input.flowId, ownerSessionId, "complete").pipe(
              Effect.andThen(() => auth.complete(input, ownerSessionId)),
              Effect.tap((nextState) =>
                syncAuthoritativeReservation(input.instanceId, ownerSessionId, nextState),
              ),
            ),
          ),
        ),
        cancel: Effect.fn("LazurioProviderSignIn.cancel")((input, ownerSessionId) =>
          gate.withPermit(
            auth.cancel(input, ownerSessionId).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  gate.release(input.instanceId, input.flowId, ownerSessionId);
                }),
              ),
            ),
          ),
        ),
        logout: Effect.fn("LazurioProviderSignIn.logout")((input) =>
          gate.withPermit(
            auth.logout(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  gate.release(input.instanceId);
                }),
              ),
            ),
          ),
        ),
        subscribe: (input, ownerSessionId) =>
          auth
            .subscribe(input, ownerSessionId)
            .pipe(
              Stream.tap((nextState) =>
                syncSubscriptionReservation(input.instanceId, ownerSessionId, nextState),
              ),
            ),
        importProfile: Effect.fn("LazurioProviderSignIn.importProfile")((input) =>
          gate.withPermit(
            enforceBeforeSignIn(input.instanceId, "import").pipe(
              Effect.andThen(() => auth.importProfile(input)),
              Effect.tap((nextState) =>
                syncAuthoritativeReservation(input.instanceId, null, nextState),
              ),
            ),
          ),
        ),
        reconnectProfile: Effect.fn("LazurioProviderSignIn.reconnectProfile")((input) =>
          gate.withPermit(
            enforceBeforeSignIn(input.instanceId, "export").pipe(
              Effect.andThen(() => auth.reconnectProfile(input)),
            ),
          ),
        ),
      });
    }),
  ).pipe(Layer.provide(live));

/**
 * Upstream's ChatGPT handoff (Lazurio/t3code#145): a client asks the server on its own device to
 * sign in to ChatGPT in memory and hands the account to another Environment's instance. A Lazurio
 * Environment runs none, whatever the instance: it cannot tell a peer's Codex from another
 * provider, and the token would pass through its T3 Code all the same.
 */
export const handoff = <A, E, R>(
  config: { readonly lazurioFolder?: string | undefined },
  input: ChatGptHandoffInput,
  upstream: () => Stream.Stream<A, E, R>,
): Stream.Stream<A, E | ProviderSetupError, R> =>
  config.lazurioFolder === undefined
    ? Stream.suspend(upstream)
    : Stream.fail(
        new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "handoff",
          detail: LAZURIO_CHATGPT_HANDOFF,
        }),
      );
