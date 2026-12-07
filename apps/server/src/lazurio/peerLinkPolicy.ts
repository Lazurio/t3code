/**
 * Lazurio overlay: unidirectional PeerLink policy (`Personal -> Work -> Team`) classified from
 * `/etc/lazurio/lazurio.machine.json` (`lazurio.machine.v1`); fails closed on unreadable or
 * contradictory identity documents and disables "Link through" on managed Environments.
 */
import {
  type AuthSessionId,
  type ExecutionEnvironmentDescriptor,
  type LazurioEnvironmentTier,
  PeerLinkError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type LazurioMachineTier = "unmanaged" | LazurioEnvironmentTier | "unknown";

const LAZURIO_MACHINE_IDENTITY_PATH = "/etc/lazurio/lazurio.machine.json";

/** Path to `lazurio.machine.json`. Overridden in tests; production reads `/etc/lazurio/lazurio.machine.json`. */
export class MachineIdentityPath extends Context.Reference<string>(
  "t3/lazurio/peerLinkPolicy/MachineIdentityPath",
  { defaultValue: () => LAZURIO_MACHINE_IDENTITY_PATH },
) {}

export interface InboundPeerLinkCaller {
  readonly sessionId: AuthSessionId;
  readonly label: string;
  readonly peerLink: boolean;
}

/**
 * Extension point for time-bounded service links (disabled by default): when provided, allows a
 * Work Environment to target a specifically authorized peer and identifies inbound service-link
 * sessions so they neither auto-renew their TTL nor mint derived client pairings.
 */
export interface ServiceLinkPolicyShape {
  readonly isAuthorizedTarget: (peer: ExecutionEnvironmentDescriptor) => Effect.Effect<boolean>;
  readonly isServiceLinkSession: (caller: InboundPeerLinkCaller) => Effect.Effect<boolean>;
}

const DISABLED_SERVICE_LINK_POLICY: ServiceLinkPolicyShape = {
  isAuthorizedTarget: () => Effect.succeed(false),
  isServiceLinkSession: () => Effect.succeed(false),
};

export class ServiceLinkPolicy extends Context.Reference<ServiceLinkPolicyShape>(
  "t3/lazurio/peerLinkPolicy/ServiceLinkPolicy",
  { defaultValue: () => DISABLED_SERVICE_LINK_POLICY },
) {}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Validates only tier-critical fields of `/etc/lazurio/lazurio.machine.json` (`lazurio.machine.v1`)
 * so additive fields in future handovers never break classification, while malformed, incomplete,
 * contradictory, or unassigned workspace documents still fail closed as `"unknown"`.
 */
export function classifyMachineIdentityJson(raw: string): Exclude<LazurioMachineTier, "unmanaged"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "unknown";
  }
  if (!isRecord(parsed)) return "unknown";
  if (parsed.schema_version !== "lazurio.machine.v1") return "unknown";

  const relationships = parsed.relationships;
  let zone: string | undefined;
  if (relationships !== undefined) {
    if (!isRecord(relationships) || typeof relationships.zone !== "string") return "unknown";
    zone = relationships.zone;
  }

  const machine = parsed.machine;
  const owner = parsed.owner;
  if (!isRecord(machine) || !isRecord(owner)) return "unknown";

  if (machine.kind === "personal-vm") {
    if (zone !== undefined && zone !== "personal") return "unknown";
    if (owner.kind === "principal" || owner.kind === "lazurio-account") {
      return "personal";
    }
    if (owner.kind === "assignment" && owner.source === "auth") {
      return "personal";
    }
    return "unknown";
  }

  if (machine.kind === "workspace-vm") {
    if (zone !== undefined && zone !== "work") return "unknown";
    if (owner.kind !== "organization" || !isNonEmptyString(owner.organization)) {
      return "unknown";
    }
    // Fail closed when owner.assignment is absent: a workspace-vm without explicit assignment
    // (with or without owner.team) may be adopted as a Team Environment and must never guess work.
    const assignment = owner.assignment;
    if (!isRecord(assignment)) return "unknown";
    if (assignment.kind === "team") return "team";
    if (
      assignment.kind === "operator" ||
      assignment.kind === "automation" ||
      assignment.kind === "services"
    ) {
      return "work";
    }
    return "unknown";
  }

  return "unknown";
}

/** Reads `/etc/lazurio/lazurio.machine.json` (or `MachineIdentityPath`) and classifies this host. */
export const readMachineTier: Effect.Effect<LazurioMachineTier, never, FileSystem.FileSystem> =
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const identityPath = yield* MachineIdentityPath;
    return yield* fileSystem.readFileString(identityPath).pipe(
      Effect.map(classifyMachineIdentityJson),
      Effect.catch((error) => {
        if (error._tag === "PlatformError" && error.reason._tag === "NotFound") {
          return Effect.succeed<LazurioMachineTier>("unmanaged");
        }
        return Effect.logWarning(
          "Could not read Lazurio machine identity; failing PeerLink policy closed.",
          { identityPath, error },
        ).pipe(Effect.as<LazurioMachineTier>("unknown"));
      }),
    );
  });

export interface PeerLinkPolicyShape {
  readonly tier: LazurioMachineTier;
  /** Value advertised in `ExecutionEnvironmentDescriptor.lazurioEnvironmentTier`, if any. */
  readonly advertisedTier: LazurioEnvironmentTier | undefined;
  readonly allowsInbound: boolean;
  readonly allowsOutbound: boolean;
  readonly allowsLinkThrough: boolean;
  /** Whether an already-admitted inbound PeerLink session may extend its SQLite TTL on use. */
  readonly shouldRenewInboundSession: (caller: InboundPeerLinkCaller) => Effect.Effect<boolean>;
  /** Whether an inbound PeerLink caller may mint a derived client or link pairing credential. */
  readonly canIssueDerivedPairing: (
    caller: InboundPeerLinkCaller,
    request: { readonly link?: unknown },
  ) => Effect.Effect<boolean>;
  /** Checks whether this host may link to or resolve calls against `peer`. */
  readonly allowOutboundTarget: (
    peer: ExecutionEnvironmentDescriptor,
  ) => Effect.Effect<void, PeerLinkError>;
}

function makePeerLinkPolicy(
  tier: LazurioMachineTier,
  serviceLinkPolicy: ServiceLinkPolicyShape = DISABLED_SERVICE_LINK_POLICY,
): PeerLinkPolicyShape {
  const advertisedTier: LazurioEnvironmentTier | undefined =
    tier === "personal" || tier === "work" || tier === "team" ? tier : undefined;
  const allowsInbound = tier === "unmanaged" || tier === "work" || tier === "team";
  const allowsOutbound = tier === "unmanaged" || tier === "personal" || tier === "work";
  const allowsLinkThrough = tier === "unmanaged";

  return {
    tier,
    advertisedTier,
    allowsInbound,
    allowsOutbound,
    allowsLinkThrough,
    shouldRenewInboundSession: (caller) => {
      if (!allowsInbound) return Effect.succeed(false);
      if (tier === "unmanaged") return Effect.succeed(true);
      return serviceLinkPolicy
        .isServiceLinkSession(caller)
        .pipe(Effect.map((isServiceLink) => !isServiceLink));
    },
    canIssueDerivedPairing: (caller, request) => {
      if (!allowsInbound) return Effect.succeed(false);
      if (request.link !== undefined && !allowsLinkThrough) return Effect.succeed(false);
      if (tier === "unmanaged") return Effect.succeed(true);
      return serviceLinkPolicy
        .isServiceLinkSession(caller)
        .pipe(Effect.map((isServiceLink) => !isServiceLink));
    },
    allowOutboundTarget: Effect.fn("LazurioPeerLinkPolicy.allowOutboundTarget")(function* (
      peer: ExecutionEnvironmentDescriptor,
    ) {
      if (tier === "unmanaged") return;
      if (tier === "team") {
        return yield* new PeerLinkError({
          reason: "disabled",
          message: "Team environments do not initiate links to other environments.",
        });
      }
      if (tier === "unknown") {
        return yield* new PeerLinkError({
          reason: "disabled",
          message:
            "This environment's machine identity could not be verified, so outbound links are refused.",
        });
      }
      const targetTier = peer.lazurioEnvironmentTier;
      if (tier === "personal") {
        // Rolling-upgrade compatibility: accept `work` or an older peer that omits the tier field.
        if (targetTier === "work" || targetTier === undefined) return;
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: `Personal environments link only to work environments (refused ${peer.label}).`,
        });
      }
      // tier === "work": allow `team` or a specifically authorized service-link target only; fail closed otherwise.
      if (targetTier === "team") return;
      const authorized = yield* serviceLinkPolicy.isAuthorizedTarget(peer);
      if (authorized) return;
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `Work environments link only to team environments (refused ${peer.label}).`,
      });
    }),
  };
}

const UNMANAGED_PEER_LINK_POLICY: PeerLinkPolicyShape = makePeerLinkPolicy("unmanaged");

/** Resolved unidirectional PeerLink policy for this server process; defaults to unmanaged. */
export class PeerLinkPolicy extends Context.Reference<PeerLinkPolicyShape>(
  "t3/lazurio/peerLinkPolicy/PeerLinkPolicy",
  { defaultValue: () => UNMANAGED_PEER_LINK_POLICY },
) {}

/** Builds `PeerLinkPolicy` from `/etc/lazurio/lazurio.machine.json` and `ServiceLinkPolicy`. */
export const layer: Layer.Layer<never, never, FileSystem.FileSystem> = Layer.effect(
  PeerLinkPolicy,
  Effect.gen(function* () {
    const tier = yield* readMachineTier;
    const serviceLinkPolicy = yield* ServiceLinkPolicy;
    return makePeerLinkPolicy(tier, serviceLinkPolicy);
  }),
);

/** Builds `PeerLinkPolicy` directly for a fixed tier (primarily for tests). */
export const layerFromTier = (
  tier: LazurioMachineTier,
  serviceLinkPolicy?: ServiceLinkPolicyShape,
): Layer.Layer<never> =>
  Layer.effect(
    PeerLinkPolicy,
    Effect.gen(function* () {
      const effectiveServiceLink = serviceLinkPolicy ?? (yield* ServiceLinkPolicy);
      return makePeerLinkPolicy(tier, effectiveServiceLink);
    }),
  );
