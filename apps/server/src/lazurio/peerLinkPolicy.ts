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

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MACHINE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const OS_USER_RE = /^[a-z][a-z0-9-]{0,31}$/;
const HOME_RE = /^\/home\/[a-z][a-z0-9-]{0,31}$/;
const LAZURIO_ROOT_RE = /^\/home\/[a-z][a-z0-9-]{0,31}\/Lazurio$/;
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const VERSION_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_UTC_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const HTTPS_URL_RE = /^https:\/\/[^\s]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USERNAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const RECORD_PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const HEADSCALE_URL_RE = /^https:\/\/[a-z0-9.-]+\/?$/;

const MACHINE_KEYS = new Set(["id", "kind", "name", "vmid"]);
const OPERATOR_KEYS = new Set(["os_user", "home", "lazurio_root"]);
const INSTALLED_KEYS = new Set(["machines_release", "deployment_head", "recorded_at"]);
const MACHINES_RELEASE_KEYS = new Set(["repository", "version", "commit"]);
const NETWORK_KEYS = new Set(["headscale_server_url", "headscale_hostname"]);
const RECEIPT_KEYS = new Set(["path", "schema_version"]);
const PERSONAL_HOST_KEYS = new Set(["kind", "estate_id", "custody_repository", "record_path"]);
const WORKSPACE_HOST_KEYS = new Set(["kind", "machine_id", "custody_repository", "provider"]);
const WORKSPACE_OWNER_KEYS = new Set([
  "kind",
  "organization",
  "organization_key",
  "organization_id",
  "team",
  "assignment",
]);
const PRINCIPAL_OWNER_KEYS = new Set(["kind", "github_login", "github_id"]);
const LAZURIO_ACCOUNT_OWNER_KEYS = new Set(["kind", "issuer", "subject", "username"]);
const AUTH_SOURCE_KEYS = new Set(["kind", "source"]);
const KIND_ONLY_KEYS = new Set(["kind"]);

const hasOnlyKeys = (record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(record).every((key) => allowed.has(key));

const isStringMatching = (value: unknown, pattern: RegExp, maxLength?: number): value is string =>
  typeof value === "string" &&
  (maxLength === undefined || value.length <= maxLength) &&
  pattern.test(value);

const isSafePositiveInt = (
  value: unknown,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

const isValidOperator = (value: unknown): boolean =>
  isRecord(value) &&
  hasOnlyKeys(value, OPERATOR_KEYS) &&
  isStringMatching(value.os_user, OS_USER_RE) &&
  isStringMatching(value.home, HOME_RE) &&
  isStringMatching(value.lazurio_root, LAZURIO_ROOT_RE);

const isValidInstalled = (value: unknown): boolean =>
  isRecord(value) &&
  hasOnlyKeys(value, INSTALLED_KEYS) &&
  isRecord(value.machines_release) &&
  hasOnlyKeys(value.machines_release, MACHINES_RELEASE_KEYS) &&
  isStringMatching(value.machines_release.repository, REPO_RE) &&
  isStringMatching(value.machines_release.version, VERSION_RE) &&
  isStringMatching(value.machines_release.commit, COMMIT_RE) &&
  isStringMatching(value.deployment_head, COMMIT_RE) &&
  isStringMatching(value.recorded_at, ISO_UTC_RE);

const isValidNetwork = (value: unknown): boolean =>
  isRecord(value) &&
  hasOnlyKeys(value, NETWORK_KEYS) &&
  isStringMatching(value.headscale_server_url, HEADSCALE_URL_RE) &&
  isStringMatching(value.headscale_hostname, SLUG_RE);

const isValidAssignmentReceipt = (value: unknown): boolean =>
  isRecord(value) &&
  hasOnlyKeys(value, RECEIPT_KEYS) &&
  value.path === "/etc/lazurio/assignment.json" &&
  value.schema_version === "lazurio.assignment.v1";

const isValidReceiptPresence = (value: unknown, authSourced: boolean): boolean =>
  authSourced ? isValidAssignmentReceipt(value) : value === undefined;

const classifyPersonalOwner = (owner: unknown): { readonly authSourced: boolean } | null => {
  if (!isRecord(owner)) return null;
  if (owner.kind === "principal") {
    return hasOnlyKeys(owner, PRINCIPAL_OWNER_KEYS) &&
      isStringMatching(owner.github_login, SLUG_RE, 39) &&
      isSafePositiveInt(owner.github_id)
      ? { authSourced: false }
      : null;
  }
  if (owner.kind === "lazurio-account") {
    return hasOnlyKeys(owner, LAZURIO_ACCOUNT_OWNER_KEYS) &&
      isStringMatching(owner.issuer, HTTPS_URL_RE, 255) &&
      isStringMatching(owner.subject, UUID_RE) &&
      typeof owner.username === "string" &&
      owner.username.length >= 3 &&
      owner.username.length <= 32 &&
      USERNAME_RE.test(owner.username)
      ? { authSourced: false }
      : null;
  }
  if (owner.kind === "assignment") {
    return hasOnlyKeys(owner, AUTH_SOURCE_KEYS) && owner.source === "auth"
      ? { authSourced: true }
      : null;
  }
  return null;
};

const classifyWorkspaceAssignment = (
  assignment: unknown,
): { readonly tier: "work" | "team"; readonly authSourced: boolean } | null => {
  if (!isRecord(assignment)) return null;
  if (assignment.kind === "team") {
    return hasOnlyKeys(assignment, KIND_ONLY_KEYS) ? { tier: "team", authSourced: false } : null;
  }
  if (assignment.kind === "services") {
    return hasOnlyKeys(assignment, KIND_ONLY_KEYS) ? { tier: "work", authSourced: false } : null;
  }
  if (assignment.kind === "operator") {
    if (
      hasOnlyKeys(assignment, PRINCIPAL_OWNER_KEYS) &&
      isStringMatching(assignment.github_login, SLUG_RE, 39) &&
      isSafePositiveInt(assignment.github_id)
    ) {
      return { tier: "work", authSourced: false };
    }
    if (hasOnlyKeys(assignment, AUTH_SOURCE_KEYS) && assignment.source === "auth") {
      return { tier: "work", authSourced: true };
    }
    return null;
  }
  if (assignment.kind === "automation") {
    return hasOnlyKeys(assignment, PRINCIPAL_OWNER_KEYS) &&
      isStringMatching(assignment.github_login, SLUG_RE, 39) &&
      isSafePositiveInt(assignment.github_id)
      ? { tier: "work", authSourced: false }
      : null;
  }
  return null;
};

/**
 * Validates and classifies `/etc/lazurio/lazurio.machine.json` (`lazurio.machine.v1`).
 * Any malformed, incomplete, contradictory, or unassigned workspace document fails closed as `"unknown"`.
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
  if (parsed.account !== null) return "unknown";
  if (!isValidOperator(parsed.operator)) return "unknown";
  if (!isValidInstalled(parsed.installed)) return "unknown";

  const machine = parsed.machine;
  if (
    !isRecord(machine) ||
    !hasOnlyKeys(machine, MACHINE_KEYS) ||
    !isStringMatching(machine.id, SLUG_RE) ||
    !isSafePositiveInt(machine.vmid, 100, 999_999_999)
  ) {
    return "unknown";
  }

  const relationships = parsed.relationships;
  let zone: string | undefined;
  if (relationships !== undefined) {
    if (!isRecord(relationships) || typeof relationships.zone !== "string") return "unknown";
    zone = relationships.zone;
  }

  if (machine.kind === "personal-vm") {
    if (!isStringMatching(machine.name, SLUG_RE, 32)) return "unknown";
    if (zone !== undefined && zone !== "personal") return "unknown";
    if (!isValidNetwork(parsed.network)) return "unknown";
    const host = parsed.host;
    if (
      !isRecord(host) ||
      !hasOnlyKeys(host, PERSONAL_HOST_KEYS) ||
      host.kind !== "provider-estate" ||
      !isStringMatching(host.estate_id, SLUG_RE) ||
      !isStringMatching(host.custody_repository, REPO_RE) ||
      !isStringMatching(host.record_path, RECORD_PATH_RE, 256)
    ) {
      return "unknown";
    }
    const ownerResult = classifyPersonalOwner(parsed.owner);
    if (ownerResult === null) return "unknown";
    if (!isValidReceiptPresence(parsed.assignment_receipt, ownerResult.authSourced)) {
      return "unknown";
    }
    return "personal";
  }

  if (machine.kind === "workspace-vm") {
    if (!isStringMatching(machine.name, MACHINE_NAME_RE)) return "unknown";
    if (zone !== undefined && zone !== "work") return "unknown";
    if (parsed.network !== undefined && !isValidNetwork(parsed.network)) return "unknown";
    const host = parsed.host;
    if (
      !isRecord(host) ||
      !hasOnlyKeys(host, WORKSPACE_HOST_KEYS) ||
      host.kind !== "virtualization-host" ||
      !isStringMatching(host.machine_id, SLUG_RE) ||
      !isStringMatching(host.custody_repository, REPO_RE) ||
      !isStringMatching(host.provider, SLUG_RE)
    ) {
      return "unknown";
    }
    const owner = parsed.owner;
    if (
      !isRecord(owner) ||
      !hasOnlyKeys(owner, WORKSPACE_OWNER_KEYS) ||
      owner.kind !== "organization" ||
      !isStringMatching(owner.organization, SLUG_RE)
    ) {
      return "unknown";
    }
    if (
      owner.organization_key !== undefined &&
      (typeof owner.organization_key !== "string" ||
        owner.organization_key.length < 1 ||
        owner.organization_key.length > 128)
    ) {
      return "unknown";
    }
    if (owner.organization_id !== undefined && !isSafePositiveInt(owner.organization_id)) {
      return "unknown";
    }
    if (owner.team !== undefined && !isStringMatching(owner.team, SLUG_RE)) {
      return "unknown";
    }
    // Fail closed when owner.assignment is absent: a workspace-vm without explicit assignment
    // (with or without owner.team) may be adopted as a Team Environment and must never guess work.
    const assignmentResult = classifyWorkspaceAssignment(owner.assignment);
    if (assignmentResult === null) return "unknown";
    if (!isValidReceiptPresence(parsed.assignment_receipt, assignmentResult.authSourced)) {
      return "unknown";
    }
    return assignmentResult.tier;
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
