import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFleetGraph,
  fleetEnvironmentNodeId,
  fleetLinkBackOffered,
  fleetLinkOffer,
  type FleetEnvironmentInput,
  type FleetLinkEdge,
} from "../components/settings/environmentsMap.logic";

const NOW = DateTime.makeUnsafe("2026-12-06T12:00:00.000Z");
const LATER = DateTime.makeUnsafe("2027-01-05T12:00:00.000Z");

const makeEnv = (
  id: string,
  overrides: Partial<FleetEnvironmentInput> = {},
): FleetEnvironmentInput => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [{ id: "r1", kind: "tailnet" }],
  activeRouteId: "r1",
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: [] },
  ...overrides,
});

describe("unidirectional PeerLink web suppression on EnvironmentsMap", () => {
  it("suppresses link-back offers when either side is a unidirectional Lazurio Environment", () => {
    const personalId = EnvironmentId.make("env:personal");
    const workId = EnvironmentId.make("env:work");
    const link = {
      environmentId: workId,
      label: "Work",
      urls: ["https://work.example"],
      access: "full-access" as const,
      linkedAt: NOW,
      expiresAt: LATER,
      lastReachedAt: NOW,
      lastError: null,
      status: "reachable" as const,
    };

    const unmanaged = buildFleetGraph({
      clientLabel: "Browser",
      now: NOW,
      environments: [
        makeEnv("env:personal", { outgoing: { state: "loaded", links: [link] } }),
        makeEnv("env:work"),
      ],
    });
    const unmanagedEdge = unmanaged.edges.find((e): e is FleetLinkEdge => e.kind === "link")!;
    expect(fleetLinkBackOffered(unmanaged, unmanagedEdge)).toBe(true);

    const managed = buildFleetGraph({
      clientLabel: "Browser",
      now: NOW,
      environments: [
        makeEnv("env:personal", {
          unidirectionalLinks: true,
          outgoing: { state: "loaded", links: [link] },
        }),
        makeEnv("env:work", { unidirectionalLinks: true }),
      ],
    });
    const managedEdge = managed.edges.find((e): e is FleetLinkEdge => e.kind === "link")!;
    expect(fleetLinkBackOffered(managed, managedEdge)).toBe(false);
  });

  it("suppresses link-through offers when the source or relay is a unidirectional Lazurio Environment", () => {
    const teamId = EnvironmentId.make("env:team");
    const linkToTeam = {
      environmentId: teamId,
      label: "Team",
      urls: ["https://team.example"],
      access: "full-access" as const,
      linkedAt: NOW,
      expiresAt: LATER,
      lastReachedAt: NOW,
      lastError: null,
      status: "reachable" as const,
    };

    const unmanaged = buildFleetGraph({
      clientLabel: "Browser",
      now: NOW,
      environments: [
        makeEnv("env:personal"),
        makeEnv("env:work", { outgoing: { state: "loaded", links: [linkToTeam] } }),
      ],
    });
    const unmanagedOffer = fleetLinkOffer(
      unmanaged,
      fleetEnvironmentNodeId(EnvironmentId.make("env:personal")),
      fleetEnvironmentNodeId(teamId),
    );
    expect(unmanagedOffer).toMatchObject({ kind: "link", path: "through-link" });

    const managed = buildFleetGraph({
      clientLabel: "Browser",
      now: NOW,
      environments: [
        makeEnv("env:personal", { unidirectionalLinks: true }),
        makeEnv("env:work", {
          unidirectionalLinks: true,
          outgoing: { state: "loaded", links: [linkToTeam] },
        }),
      ],
    });
    const managedOffer = fleetLinkOffer(
      managed,
      fleetEnvironmentNodeId(EnvironmentId.make("env:personal")),
      fleetEnvironmentNodeId(teamId),
    );
    expect(managedOffer).toMatchObject({ kind: "link", path: "pairing-code" });
  });
});
