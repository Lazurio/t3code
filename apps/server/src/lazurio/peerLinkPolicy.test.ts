import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  MCP_PEER_LINK_SOFTWARE_ID,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LazurioPeerLinkPolicy from "./peerLinkPolicy.ts";

const VALID_OPERATOR = {
  os_user: "alice",
  home: "/home/alice",
  lazurio_root: "/home/alice/Lazurio",
};

const VALID_INSTALLED = {
  machines_release: {
    repository: "example-org/machines",
    version: "v0.1.0",
    commit: "a".repeat(40),
  },
  deployment_head: "b".repeat(40),
  recorded_at: "2026-12-06T12:00:00Z",
};

const VALID_NETWORK = {
  headscale_server_url: "https://hs.example.test",
  headscale_hostname: "work-01",
};

const VALID_RECEIPT = {
  path: "/etc/lazurio/assignment.json",
  schema_version: "lazurio.assignment.v1",
};

const makeWorkspaceIdentityJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema_version: "lazurio.machine.v1",
    machine: { id: "vm-1", kind: "workspace-vm", name: "work-01", vmid: 101 },
    owner: {
      kind: "organization",
      organization: "acme",
      assignment: { kind: "operator", github_login: "alice", github_id: 1 },
    },
    operator: VALID_OPERATOR,
    host: {
      kind: "virtualization-host",
      machine_id: "host-01",
      custody_repository: "acme/infra",
      provider: "proxmox",
    },
    installed: VALID_INSTALLED,
    account: null,
    ...overrides,
  });

const makePersonalIdentityJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema_version: "lazurio.machine.v1",
    machine: { id: "p-1", kind: "personal-vm", name: "alice", vmid: 201 },
    owner: { kind: "principal", github_login: "alice", github_id: 1 },
    operator: VALID_OPERATOR,
    host: {
      kind: "provider-estate",
      estate_id: "estate-01",
      custody_repository: "example-org/estate",
      record_path: "machines/p-1.yaml",
    },
    network: {
      headscale_server_url: "https://hs.example.test",
      headscale_hostname: "alice-personal",
    },
    installed: VALID_INSTALLED,
    account: null,
    ...overrides,
  });

const makeSharedAuthBase = () =>
  Layer.mergeAll(Sqlite.layerMemory, ServerSecretStore.layer, ServerEnvironment.layerIdentity).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-lazurio-policy-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

const layerAuthWithPolicy = (
  policy: Layer.Layer<never>,
  sharedBase?: Layer.Layer<
    Layer.Success<ReturnType<typeof makeSharedAuthBase>>,
    Layer.Error<ReturnType<typeof makeSharedAuthBase>>
  >,
) =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(policy),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
    Layer.provideMerge(sharedBase ?? makeSharedAuthBase()),
    Layer.fresh,
  );

describe("lazurio.machine.json tier classification", () => {
  it("classifies valid personal, work, and team handover documents", () => {
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          relationships: { zone: "personal", peers: [] },
        }),
      ),
    ).toBe("personal");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          owner: {
            kind: "lazurio-account",
            issuer: "https://auth.example.test",
            subject: "11111111-2222-3333-4444-555555555555",
            username: "alice-user",
          },
        }),
      ),
    ).toBe("personal");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          machine: { id: "env-0001", kind: "personal-vm", name: "env-0001", vmid: 203 },
          owner: { kind: "assignment", source: "auth" },
          assignment_receipt: VALID_RECEIPT,
        }),
      ),
    ).toBe("personal");

    for (const assignment of [
      { kind: "operator", github_login: "alice", github_id: 1 },
      { kind: "automation", github_login: "alice", github_id: 1 },
      { kind: "services" },
    ]) {
      expect(
        LazurioPeerLinkPolicy.classifyMachineIdentityJson(
          makeWorkspaceIdentityJson({
            owner: { kind: "organization", organization: "acme", assignment },
            network: VALID_NETWORK,
            relationships: { zone: "work", peers: [] },
          }),
        ),
      ).toBe("work");
    }

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            assignment: { kind: "operator", source: "auth" },
          },
          assignment_receipt: VALID_RECEIPT,
        }),
      ),
    ).toBe("work");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            team: "platform",
            assignment: { kind: "team" },
          },
          relationships: { zone: "work", peers: [] },
        }),
      ),
    ).toBe("team");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: { kind: "organization", organization: "acme", assignment: { kind: "team" } },
        }),
      ),
    ).toBe("team");
  });

  it("fails closed as unknown when a workspace handover omits owner.assignment (legacy or ambiguous Team)", () => {
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: { kind: "organization", organization: "acme", team: "engineering" },
        }),
      ),
    ).toBe("unknown");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: { kind: "organization", organization: "acme" },
        }),
      ),
    ).toBe("unknown");
  });

  it("stays forward-compatible when additive extra keys appear in handover objects", () => {
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          future_root_field: { version: 2 },
          machine: {
            id: "p-1",
            kind: "personal-vm",
            name: "alice",
            vmid: 201,
            pool: "stock-personal",
            generation: 4,
          },
          owner: {
            kind: "assignment",
            source: "auth",
            assigned_at: "2026-12-07T00:00:00Z",
          },
          assignment_receipt: { ...VALID_RECEIPT, recorded_by: "agent-v2" },
          host: {
            kind: "provider-estate",
            estate_id: "estate-01",
            custody_repository: "example-org/estate",
            record_path: "machines/p-1.yaml",
            region: "eu-central",
          },
          operator: { ...VALID_OPERATOR, shell: "/bin/zsh" },
          installed: { ...VALID_INSTALLED, channel: "preview" },
          network: { ...VALID_NETWORK, tailnet_domain: "personal.lazurio.io" },
          relationships: { zone: "personal", peers: [], policy_version: 2 },
        }),
      ),
    ).toBe("personal");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          future_root_field: true,
          machine: {
            id: "vm-1",
            kind: "workspace-vm",
            name: "work-01",
            vmid: 101,
            pool: "stock-work",
          },
          owner: {
            kind: "organization",
            organization: "acme",
            organization_uuid: "11111111-2222-3333-4444-555555555555",
            assignment: {
              kind: "operator",
              source: "auth",
              incarnation: 3,
            },
          },
          assignment_receipt: { ...VALID_RECEIPT, extra_receipt_field: true },
          host: {
            kind: "virtualization-host",
            machine_id: "host-01",
            custody_repository: "acme/infra",
            provider: "proxmox",
            datacenter: "fsn1",
          },
          operator: { ...VALID_OPERATOR, extra_group: "docker" },
          installed: {
            ...VALID_INSTALLED,
            machines_release: { ...VALID_INSTALLED.machines_release, channel: "stable" },
          },
          network: { ...VALID_NETWORK, relay_mode: "tailnet-only" },
          relationships: { zone: "work", peers: [], extra: "allowed" },
        }),
      ),
    ).toBe("work");

    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          future_root_field: "team-extra",
          machine: {
            id: "vm-team-1",
            kind: "workspace-vm",
            name: "team-01",
            vmid: 102,
            extra_machine_key: 1,
          },
          owner: {
            kind: "organization",
            organization: "acme",
            team: "platform",
            extra_owner_key: ["a"],
            assignment: { kind: "team", team_id: "team-42", extra_assignment_key: true },
          },
          relationships: { zone: "work", extra_rel_key: 99 },
        }),
      ),
    ).toBe("team");
  });

  it("fails closed as unknown for malformed, incomplete, wrong-schema, contradictory, or unrecognized documents", () => {
    expect(LazurioPeerLinkPolicy.classifyMachineIdentityJson("{not json")).toBe("unknown");
    expect(LazurioPeerLinkPolicy.classifyMachineIdentityJson("{}")).toBe("unknown");
    expect(LazurioPeerLinkPolicy.classifyMachineIdentityJson("[]")).toBe("unknown");
    // Incomplete personal/workspace identities lacking required sections or provenance fail closed.
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        JSON.stringify({
          schema_version: "lazurio.machine.v1",
          machine: { kind: "personal-vm" },
          owner: { kind: "principal" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({ owner: { kind: "principal" } }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          owner: {
            kind: "principal",
            github_login: "alice",
            github_id: 1,
            organization: "acme",
            assignment: { kind: "team" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            github_login: "alice",
            assignment: { kind: "team" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          owner: { kind: "lazurio-account", issuer: "https://auth.example.test" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({ owner: { kind: "assignment", source: "auth" } }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({ network: undefined }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({ operator: undefined }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({ host: undefined }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          machine: { id: "vm-1", kind: "workspace-vm", name: "work-01" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          host: { kind: "virtualization-host" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          host: { kind: "provider-estate" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({ account: { id: "not-null" } }),
      ),
    ).toBe("unknown");
    // Malformed known field formats and optional known owner fields fail closed.
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          host: {
            kind: "virtualization-host",
            machine_id: "host-01",
            custody_repository: "not-a-repository",
            provider: "proxmox",
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            organization_id: "bad",
            assignment: { kind: "operator", github_login: "alice", github_id: 1 },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            team: "NOT A SLUG",
            assignment: { kind: "team" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          operator: { ...VALID_OPERATOR, home: "/tmp/alice" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          network: { ...VALID_NETWORK, headscale_server_url: "http://insecure.example.test" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({ installed: undefined }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          host: {
            kind: "provider-estate",
            estate_id: "estate-01",
            custody_repository: "acme/infra",
            record_path: "machines/w-1.yaml",
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            assignment: { kind: "operator", source: "invalid" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            assignment: { kind: "operator", github_login: "alice" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            assignment: { kind: "operator", source: "auth" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "acme",
            assignment: { kind: "team", github_login: "alice", github_id: 1 },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({ assignment_receipt: VALID_RECEIPT }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        JSON.stringify({
          schema_version: "lazurio.machine.v1",
          machine: { kind: "workspace-vm" },
          owner: {},
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({ schema_version: "lazurio.machine.v99" }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "",
            assignment: { kind: "operator" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "organization",
            organization: "   ",
            assignment: { kind: "team" },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: {
            kind: "principal",
            github_login: "alice",
            github_id: 1,
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          owner: { kind: "organization", organization: "acme" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          owner: { kind: "assignment", source: "manual" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          owner: { kind: "assignment" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makePersonalIdentityJson({
          relationships: { zone: "work", peers: [] },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          relationships: { zone: "personal", peers: [] },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          relationships: {},
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          relationships: null,
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          relationships: { zone: 42 },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: { kind: "organization", organization: "acme", assignment: { kind: "guest" } },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          owner: { kind: "organization", organization: "acme", assignment: "operator" },
        }),
      ),
    ).toBe("unknown");
    expect(
      LazurioPeerLinkPolicy.classifyMachineIdentityJson(
        makeWorkspaceIdentityJson({
          machine: { id: "h-1", kind: "conglomerate-host", name: "host-1", vmid: 101 },
        }),
      ),
    ).toBe("unknown");
  });

  it.effect("returns unmanaged when the identity file is absent, and unknown when unreadable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-machine-id-" });
        const missingPath = path.join(dir, "absent.machine.json");
        const presentPath = path.join(dir, "present.machine.json");
        yield* fs.writeFileString(
          presentPath,
          makeWorkspaceIdentityJson({
            owner: { kind: "organization", organization: "acme", assignment: { kind: "team" } },
          }),
        );

        const missingTier = yield* LazurioPeerLinkPolicy.readMachineTier.pipe(
          Effect.provideService(LazurioPeerLinkPolicy.MachineIdentityPath, missingPath),
        );
        expect(missingTier).toBe("unmanaged");

        const teamTier = yield* LazurioPeerLinkPolicy.readMachineTier.pipe(
          Effect.provideService(LazurioPeerLinkPolicy.MachineIdentityPath, presentPath),
        );
        expect(teamTier).toBe("team");

        // Any non-NotFound read failure (e.g. PermissionDenied) must fail closed as unknown.
        const unreadableFs = FileSystem.FileSystem.of({
          ...fs,
          readFileString: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: presentPath,
              }),
            ),
        });
        const unreadableTier = yield* LazurioPeerLinkPolicy.readMachineTier.pipe(
          Effect.provideService(LazurioPeerLinkPolicy.MachineIdentityPath, presentPath),
          Effect.provideService(FileSystem.FileSystem, unreadableFs),
        );
        expect(unreadableTier).toBe("unknown");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("ServerEnvironment descriptor tier and capabilities", () => {
  it.effect.each([
    {
      tier: "unmanaged" as const,
      advertisedTier: undefined,
      peerLinks: true,
      linkClientPairing: true,
      peerLinkPairingCodes: true,
      linkPairingForLink: true,
    },
    {
      tier: "personal" as const,
      advertisedTier: "personal" as const,
      peerLinks: true,
      linkClientPairing: false,
      peerLinkPairingCodes: false,
      linkPairingForLink: false,
    },
    {
      tier: "work" as const,
      advertisedTier: "work" as const,
      peerLinks: true,
      linkClientPairing: true,
      peerLinkPairingCodes: true,
      linkPairingForLink: false,
    },
    {
      tier: "team" as const,
      advertisedTier: "team" as const,
      peerLinks: false,
      linkClientPairing: true,
      peerLinkPairingCodes: true,
      linkPairingForLink: false,
    },
    {
      tier: "unknown" as const,
      advertisedTier: undefined,
      peerLinks: false,
      linkClientPairing: false,
      peerLinkPairingCodes: false,
      linkPairingForLink: false,
    },
  ])("advertises expected tier and link capabilities for $tier", (expected) =>
    Effect.gen(function* () {
      const env = yield* ServerEnvironment.ServerEnvironment;
      const descriptor = yield* env.getDescriptor;
      expect(descriptor.lazurioEnvironmentTier).toBe(expected.advertisedTier);
      expect(descriptor.capabilities.peerLinks).toBe(expected.peerLinks);
      expect(descriptor.capabilities.linkClientPairing).toBe(expected.linkClientPairing);
      expect(descriptor.capabilities.peerLinkPairingCodes).toBe(expected.peerLinkPairingCodes);
      expect(descriptor.capabilities.linkPairingForLink).toBe(expected.linkPairingForLink);
    }).pipe(
      Effect.provide(
        ServerEnvironment.layer.pipe(
          Layer.provide(LazurioPeerLinkPolicy.layerFromTier(expected.tier)),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-env-tier-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.fresh,
        ),
      ),
    ),
  );
});

describe("Inbound PeerLink authentication, registration, and TTL renewal guards", () => {
  it.effect.each(["personal", "unknown"] as const)(
    "refuses inbound peer-link registration, pairing, session issue, and pre-existing token auth without extending TTL on %s",
    (tier) =>
      Effect.gen(function* () {
        // Seed a pre-existing peer-link session in SQLite (e.g. from before an upgrade) using an unmanaged layer.
        const sharedBaseCtx = yield* Layer.build(makeSharedAuthBase());
        const sharedBaseLayer = Layer.succeedContext(sharedBaseCtx);
        const unmanagedCtx = yield* Layer.build(
          layerAuthWithPolicy(LazurioPeerLinkPolicy.layerFromTier("unmanaged"), sharedBaseLayer),
        );
        const unmanagedAuth = Context.get(unmanagedCtx, EnvironmentAuth.EnvironmentAuth);
        const seeded = yield* unmanagedAuth.issueMcpClientSession({
          label: "T3 Code · Stale Peer",
          access: "full-access",
          peerLink: true,
          client: { label: "T3 Code · Stale Peer", deviceType: "bot" },
        });
        const initialExpiry = seeded.expiresAt;

        // Advance the clock past PEER_LINK_RENEWAL_STEP (1 day) so a permitted call WOULD renew SQLite expires_at.
        yield* TestClock.adjust(Duration.days(2));

        const guardedLayer = layerAuthWithPolicy(
          LazurioPeerLinkPolicy.layerFromTier(tier),
          sharedBaseLayer,
        );
        const guardedCtx = yield* Layer.build(
          Layer.mergeAll(guardedLayer, McpOAuth.layer.pipe(Layer.provide(guardedLayer))),
        );
        const guardedAuth = Context.get(guardedCtx, EnvironmentAuth.EnvironmentAuth);
        const guardedSessions = Context.get(guardedCtx, SessionStore.SessionStore);
        const oauth = Context.get(guardedCtx, McpOAuth.McpOAuth);

        // 1. Pre-existing peer-link token MUST fail authentication...
        const authFailure = yield* guardedAuth
          .authenticateMcpClient(
            HttpServerRequest.fromWeb(
              new Request("https://peer.example/mcp", {
                headers: { authorization: `Bearer ${seeded.token}` },
              }),
            ),
          )
          .pipe(Effect.flip);
        expect(authFailure._tag).toBe("ServerAuthInvalidCredentialError");

        // ...AND its SQLite expires_at MUST NOT have been extended!
        const storedAfter = yield* guardedSessions.verify(seeded.token);
        expect(DateTime.toEpochMillis(storedAfter.expiresAt!)).toBe(
          DateTime.toEpochMillis(initialExpiry),
        );

        // 2. Issuing a new peer-link session MUST fail.
        const issueFailure = yield* guardedAuth
          .issueMcpClientSession({
            label: "T3 Code · New Peer",
            access: "auto",
            peerLink: true,
            client: { label: "T3 Code · New Peer", deviceType: "bot" },
          })
          .pipe(Effect.flip);
        expect(issueFailure._tag).toBe("ServerAuthInvalidCredentialError");

        // 3. Minting a peer-link pairing credential MUST fail with ManagedPolicyRefusedError.
        const pairingFailure = yield* guardedAuth
          .issuePairingCredential({ purpose: "peer-link", access: "auto" })
          .pipe(Effect.flip);
        expect(pairingFailure._tag).toBe("ManagedPolicyRefusedError");

        // 4. Consuming a peer-link approval code MUST fail.
        const consumeFailure = yield* guardedAuth
          .consumeMcpApprovalCode("any-code", "auto", true)
          .pipe(Effect.flip);
        expect(consumeFailure._tag).toBe("ServerAuthMcpApprovalCodeError");

        // 5. McpOAuth.register with MCP_PEER_LINK_SOFTWARE_ID MUST fail.
        const registerFailure = yield* oauth
          .register({
            client_name: "T3 Code · Work",
            redirect_uris: ["http://127.0.0.1/t3code-peer-link"],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          })
          .pipe(Effect.flip);
        expect(registerFailure.error).toBe("invalid_client_metadata");
        expect(registerFailure.error_description).toContain("inbound peer links");

        // 6. Regular (non-peer-link) MCP client sessions STILL work on personal/unknown hosts.
        const regular = yield* guardedAuth.issueMcpClientSession({
          label: "Local Agent",
          access: "auto",
          peerLink: false,
          client: { label: "Local Agent", deviceType: "bot" },
        });
        const authedRegular = yield* guardedAuth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            new Request("https://peer.example/mcp", {
              headers: { authorization: `Bearer ${regular.token}` },
            }),
          ),
        );
        expect(authedRegular.peerLink).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not auto-renew TTL or allow derived client pairing for service-link sessions",
    () =>
      Effect.gen(function* () {
        const serviceSessionIds = new Set<string>();
        const serviceLinkPolicy: LazurioPeerLinkPolicy.ServiceLinkPolicyShape = {
          isAuthorizedTarget: () => Effect.succeed(false),
          isServiceLinkSession: (caller) => Effect.succeed(serviceSessionIds.has(caller.sessionId)),
        };
        const sharedBaseCtx = yield* Layer.build(makeSharedAuthBase());
        const sharedBaseLayer = Layer.succeedContext(sharedBaseCtx);
        const workLayer = layerAuthWithPolicy(
          LazurioPeerLinkPolicy.layerFromTier("work").pipe(
            Layer.provide(
              Layer.succeed(LazurioPeerLinkPolicy.ServiceLinkPolicy, serviceLinkPolicy),
            ),
          ),
          sharedBaseLayer,
        );
        const workCtx = yield* Layer.build(
          Layer.mergeAll(workLayer, PeerClientPairing.layerIssuer.pipe(Layer.provide(workLayer))),
        );
        const auth = Context.get(workCtx, EnvironmentAuth.EnvironmentAuth);
        const sessions = Context.get(workCtx, SessionStore.SessionStore);
        const issuer = Context.get(workCtx, PeerClientPairing.PeerClientPairingIssuer);

        const standing = yield* auth.issueMcpClientSession({
          label: "T3 Code · Personal",
          access: "full-access",
          peerLink: true,
          client: { label: "T3 Code · Personal", deviceType: "bot" },
        });
        const service = yield* auth.issueMcpClientSession({
          label: "T3 Code · Service",
          access: "full-access",
          peerLink: true,
          client: { label: "T3 Code · Service", deviceType: "bot" },
        });
        serviceSessionIds.add(service.sessionId);

        yield* TestClock.adjust(Duration.days(2));

        // Standing link on work authenticates AND renews TTL.
        const authedStanding = yield* auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            new Request("https://work.example/mcp", {
              headers: { authorization: `Bearer ${standing.token}` },
            }),
          ),
        );
        expect(DateTime.toEpochMillis(authedStanding.linkExpiresAt!)).toBeGreaterThan(
          DateTime.toEpochMillis(standing.expiresAt),
        );

        // Service link authenticates WITHOUT extending SQLite TTL.
        const authedService = yield* auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            new Request("https://work.example/mcp", {
              headers: { authorization: `Bearer ${service.token}` },
            }),
          ),
        );
        expect(DateTime.toEpochMillis(authedService.linkExpiresAt!)).toBe(
          DateTime.toEpochMillis(service.expiresAt),
        );
        const verifiedService = yield* sessions.verify(service.token);
        expect(DateTime.toEpochMillis(verifiedService.expiresAt!)).toBe(
          DateTime.toEpochMillis(service.expiresAt),
        );

        // Standing link on work can mint a derived client pairing, but NEVER a "Link through" (request.link).
        const derivedClient = yield* issuer.issue(authedStanding, {
          scopes: [...AuthStandardClientScopes],
          clientLabel: "Browser",
        });
        expect(derivedClient.credential).toBeTruthy();

        const linkThroughFailure = yield* issuer
          .issue(authedStanding, {
            scopes: [],
            clientLabel: "Browser",
            link: { access: "auto" },
          })
          .pipe(Effect.flip);
        expect(linkThroughFailure._tag).toBe("PeerClientPairingRefused");
        if (linkThroughFailure._tag === "PeerClientPairingRefused") {
          expect(linkThroughFailure.reason).toBe("policy");
        }

        // Service-link session CANNOT mint derived client pairings at all.
        const serviceDerivedFailure = yield* issuer
          .issue(authedService, {
            scopes: [...AuthStandardClientScopes],
            clientLabel: "Browser",
          })
          .pipe(Effect.flip);
        expect(serviceDerivedFailure._tag).toBe("PeerClientPairingRefused");
        if (serviceDerivedFailure._tag === "PeerClientPairingRefused") {
          expect(serviceDerivedFailure.reason).toBe("policy");
        }
      }).pipe(Effect.scoped),
  );
});

describe("Outbound unidirectional PeerLink guards (Personal -> Work -> Team)", () => {
  const peerDescriptor = (id: string, label: string, tier?: "personal" | "work" | "team") => ({
    ...descriptorOf(id, label, { linkClientPairing: true, linkPairingForLink: true }),
    ...(tier === undefined ? {} : { lazurioEnvironmentTier: tier }),
  });

  const serveIsolatedPeer = (id: string, label: string, tier?: "personal" | "work" | "team") =>
    Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
      Effect.flatMap((server) =>
        servePeer(peerDescriptor(id, label, tier), Layer.empty).pipe(Effect.provideContext(server)),
      ),
    );

  const makeLinking = (
    selfId: string,
    selfLabel: string,
    tier: LazurioPeerLinkPolicy.LazurioMachineTier,
    serviceLinkPolicy?: LazurioPeerLinkPolicy.ServiceLinkPolicyShape,
    database?: Layer.Layer<
      import("effect/sql/SqlClient").SqlClient,
      Layer.Error<typeof Sqlite.layerMemory>
    >,
  ) => {
    const policy = LazurioPeerLinkPolicy.layerFromTier(tier, serviceLinkPolicy);
    const base = layerLinkingEnvironment(
      peerDescriptor(
        selfId,
        selfLabel,
        tier === "personal" || tier === "work" || tier === "team" ? tier : undefined,
      ),
      ServerSecretStore.layer,
      database ?? Sqlite.layerMemory,
    ).pipe(Layer.provide(policy));
    const auth = layerAuthWithPolicy(policy);
    return PeerClientPairing.layer.pipe(
      Layer.provide(policy),
      Layer.provide(auth),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(base),
    );
  };

  it.effect(
    "allows Personal -> Work and Personal -> legacy (no tier), but refuses Personal -> Personal and Personal -> Team",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const workPeer = yield* serveIsolatedPeer("env:work", "Work", "work");
          const legacyPeer = yield* serveIsolatedPeer("env:legacy", "Legacy");
          const personalPeer = yield* serveIsolatedPeer(
            "env:personal-2",
            "Other Personal",
            "personal",
          );
          const teamPeer = yield* serveIsolatedPeer("env:team", "Team", "team");

          const clientCtx = yield* Layer.build(
            makeLinking("env:personal-1", "Personal", "personal"),
          );
          const links = Context.get(clientCtx, PeerLinks.PeerLinks);
          const pairing = Context.get(clientCtx, PeerClientPairing.PeerClientPairing);

          // Personal -> Work succeeds.
          const workCode = yield* workPeer.auth.issuePairingCredential();
          const linkedWork = yield* links.link({
            url: workPeer.url,
            pairingCode: workCode.credential,
            access: "full-access",
          });
          expect(linkedWork.environmentId).toBe(EnvironmentId.make("env:work"));
          expect((yield* links.resolve(linkedWork.environmentId)).link.label).toBe("Work");

          // Personal -> legacy (v0.1.10 without lazurioEnvironmentTier) succeeds for rolling upgrades.
          const legacyCode = yield* legacyPeer.auth.issuePairingCredential();
          const linkedLegacy = yield* links.link({
            url: legacyPeer.url,
            pairingCode: legacyCode.credential,
            access: "auto",
          });
          expect(linkedLegacy.environmentId).toBe(EnvironmentId.make("env:legacy"));

          // Personal -> Personal refused BEFORE sign-in.
          const personalCode = yield* personalPeer.auth.issuePairingCredential();
          const personalErr = yield* links
            .link({ url: personalPeer.url, pairingCode: personalCode.credential, access: "auto" })
            .pipe(Effect.flip);
          expect(personalErr.reason).toBe("pairing_rejected");
          expect(yield* personalPeer.linkedSessions).toEqual([]);

          // Personal -> Team refused BEFORE sign-in.
          const teamCode = yield* teamPeer.auth.issuePairingCredential();
          const teamErr = yield* links
            .link({ url: teamPeer.url, pairingCode: teamCode.credential, access: "auto" })
            .pipe(Effect.flip);
          expect(teamErr.reason).toBe("pairing_rejected");
          expect(yield* teamPeer.linkedSessions).toEqual([]);

          // Outbound "Link through" (requestForLink) refused on Personal.
          const linkThroughErr = yield* pairing
            .requestForLink(
              { environmentId: linkedWork.environmentId, access: "auto" },
              { sessionId: AuthSessionId.make("session-1") },
            )
            .pipe(Effect.flip);
          expect(linkThroughErr.reason).toBe("disabled");
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "allows Work -> Team and authorized service-link target, but refuses Work -> Work, Work -> Personal, and Work -> legacy",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const teamPeer = yield* serveIsolatedPeer("env:team", "Team", "team");
          const otherWorkPeer = yield* serveIsolatedPeer("env:work-2", "Other Work", "work");
          const personalPeer = yield* serveIsolatedPeer("env:personal", "Personal", "personal");
          const legacyPeer = yield* serveIsolatedPeer("env:legacy", "Legacy");
          const serviceTargetPeer = yield* serveIsolatedPeer(
            "env:work-service",
            "Service Target Work",
            "work",
          );

          const defaultWorkCtx = yield* Layer.build(makeLinking("env:work-1", "Work", "work"));
          const links = Context.get(defaultWorkCtx, PeerLinks.PeerLinks);
          const pairing = Context.get(defaultWorkCtx, PeerClientPairing.PeerClientPairing);

          // Work -> Team succeeds.
          const teamCode = yield* teamPeer.auth.issuePairingCredential();
          const linkedTeam = yield* links.link({
            url: teamPeer.url,
            pairingCode: teamCode.credential,
            access: "auto",
          });
          expect(linkedTeam.environmentId).toBe(EnvironmentId.make("env:team"));

          // Work -> Work, Work -> Personal, Work -> legacy (undefined tier) ALL fail closed.
          for (const forbidden of [otherWorkPeer, personalPeer, legacyPeer, serviceTargetPeer]) {
            const code = yield* forbidden.auth.issuePairingCredential();
            const err = yield* links
              .link({ url: forbidden.url, pairingCode: code.credential, access: "auto" })
              .pipe(Effect.flip);
            expect(err.reason).toBe("pairing_rejected");
            expect(yield* forbidden.linkedSessions).toEqual([]);
          }

          // ServiceLinkPolicy extension slot authorizes a specific target peer.
          const serviceWorkCtx = yield* Layer.build(
            makeLinking("env:work-1", "Work", "work", {
              isAuthorizedTarget: (peer) =>
                Effect.succeed(peer.environmentId === EnvironmentId.make("env:work-service")),
              isServiceLinkSession: () => Effect.succeed(false),
            }),
          );
          const serviceLinks = Context.get(serviceWorkCtx, PeerLinks.PeerLinks);
          const serviceCode = yield* serviceTargetPeer.auth.issuePairingCredential();
          const linkedService = yield* serviceLinks.link({
            url: serviceTargetPeer.url,
            pairingCode: serviceCode.credential,
            access: "auto",
          });
          expect(linkedService.environmentId).toBe(EnvironmentId.make("env:work-service"));

          // Outbound "Link through" refused on Work.
          const linkThroughErr = yield* pairing
            .requestForLink(
              { environmentId: linkedTeam.environmentId, access: "auto" },
              { sessionId: AuthSessionId.make("session-1") },
            )
            .pipe(Effect.flip);
          expect(linkThroughErr.reason).toBe("disabled");
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "refuses pre-existing SQLite links in resolve when peer tier becomes disallowed, and disables all outbound on team and unknown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* servePeer(
            peerDescriptor("env:target", "Target", "team"),
            Layer.empty,
          );
          const sharedDb = yield* Layer.build(Sqlite.layerMemory);
          const dbLayer = Layer.succeedContext(sharedDb);
          const sharedSecrets = yield* Layer.build(
            ServerSecretStore.layer.pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-stale-" })),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          );
          const secretsLayer = Layer.succeedContext(sharedSecrets);

          // Create a valid Work -> Team link first.
          const workLinksCtx = yield* Layer.build(
            layerLinkingEnvironment(
              peerDescriptor("env:work", "Work", "work"),
              secretsLayer,
              dbLayer,
            ).pipe(Layer.provide(LazurioPeerLinkPolicy.layerFromTier("work"))),
          );
          const workLinks = Context.get(workLinksCtx, PeerLinks.PeerLinks);
          const code = yield* peer.auth.issuePairingCredential();
          const linked = yield* workLinks.link({
            url: peer.url,
            pairingCode: code.credential,
            access: "auto",
          });
          expect((yield* workLinks.resolve(linked.environmentId)).link.label).toBe("Target");

          // If the remote peer now advertises as "work", resolve MUST refuse the pre-existing SQLite link!
          yield* Ref.set(peer.descriptor, peerDescriptor("env:target", "Target", "work"));
          const staleErr = yield* workLinks.resolve(linked.environmentId).pipe(Effect.flip);
          expect(staleErr.reason).toBe("pairing_rejected");

          // On team and unknown hosts, outbound is completely disabled even with rows in SQLite.
          for (const blockedTier of ["team", "unknown"] as const) {
            const blockedCtx = yield* Layer.build(
              layerLinkingEnvironment(
                peerDescriptor("env:host", "Host", blockedTier === "team" ? "team" : undefined),
                secretsLayer,
                dbLayer,
              ).pipe(Layer.provide(LazurioPeerLinkPolicy.layerFromTier(blockedTier))),
            );
            const blockedLinks = Context.get(blockedCtx, PeerLinks.PeerLinks);
            expect(yield* blockedLinks.enabled).toBe(false);
            expect(yield* blockedLinks.list).toEqual([]);
            expect(yield* blockedLinks.names).toEqual([]);
            expect(Option.isNone(yield* blockedLinks.get(linked.environmentId))).toBe(true);
            const resolveErr = yield* blockedLinks.resolve(linked.environmentId).pipe(Effect.flip);
            expect(resolveErr.reason).toBe("disabled");
            const linkErr = yield* blockedLinks
              .link({ url: peer.url, pairingCode: "unused", access: "auto" })
              .pipe(Effect.flip);
            expect(linkErr.reason).toBe("disabled");
          }
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
