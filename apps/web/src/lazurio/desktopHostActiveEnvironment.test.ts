import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ScopedProjectRef } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  connectActiveEnvironmentHost,
  startThreadInEnvironment,
} from "./desktopHostActiveEnvironment";
import {
  LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
  type LazurioHostedEnvironment,
  type LazurioRemoteDesktopHost,
} from "./remoteDesktopBridge";

const WORK = "env-work";
const TEAM = "env-team";

type ActiveEnvironmentHook = "reportActiveEnvironment" | "onOpenEnvironmentRequest";

function makeHost(without: ReadonlyArray<ActiveEnvironmentHook> = []) {
  let listListener: ((environments: readonly LazurioHostedEnvironment[]) => void) | undefined;
  let openListener: ((environmentId: string) => void) | undefined;
  const unsubscribeList = vi.fn();
  const unsubscribeOpen = vi.fn();
  const reportActiveEnvironment = vi.fn((_environmentId: string | null) => {});
  const hostList: Promise<readonly LazurioHostedEnvironment[]> = Promise.resolve([
    { environmentId: WORK, label: "Work" },
    { environmentId: TEAM, label: "Team" },
  ]);
  const host: LazurioRemoteDesktopHost = {
    contractVersion: LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    getAppBranding: () => null,
    getClientPlatform: () => "darwin",
    getSystemLocale: () => "cs-CZ",
    getPreferredSystemLanguages: () => ["cs-CZ"],
    getClientSettings: async () => null,
    setClientSettings: async () => {},
    getConnectionCatalog: async () => null,
    setConnectionCatalog: async () => true,
    openExternal: async () => true,
    revealWindow: async () => {},
    setNotificationBadge: async () => {},
    onNotificationBadgeClear: () => () => {},
    getWindowFullscreenState: () => false,
    onWindowFullscreenStateChange: () => () => {},
    getWindowZoomFactor: () => 1,
    getHostedEnvironments: () => hostList,
    onHostedEnvironmentsChange: (listener) => {
      listListener = listener;
      return unsubscribeList;
    },
    openEnvironmentSocket: () => ({ send: () => {}, close: () => {} }),
    ...(without.includes("reportActiveEnvironment") ? {} : { reportActiveEnvironment }),
    ...(without.includes("onOpenEnvironmentRequest")
      ? {}
      : {
          onOpenEnvironmentRequest: (listener: (environmentId: string) => void) => {
            openListener = listener;
            return unsubscribeOpen;
          },
        }),
  };
  return {
    host,
    reportActiveEnvironment,
    unsubscribeList,
    unsubscribeOpen,
    // The link's own handler was attached first, so it has run once this settles.
    hostListed: () => hostList.then(() => {}),
    pushList: (environments: readonly LazurioHostedEnvironment[]) => listListener?.(environments),
    requestOpen: (environmentId: string) => openListener?.(environmentId),
  };
}

describe("Lazurio active Environment host link", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the shown thread's hosted Environment once per change, and null otherwise", async () => {
    const { host, reportActiveEnvironment, hostListed } = makeHost();
    const link = connectActiveEnvironmentHost(host, () => {});
    expect(link).not.toBeNull();

    link?.report(WORK);
    // Nothing goes out before the host's list says which ids it knows.
    expect(reportActiveEnvironment).not.toHaveBeenCalled();
    await hostListed();
    expect(reportActiveEnvironment.mock.calls).toEqual([[WORK]]);

    link?.report(WORK);
    link?.report(TEAM);
    link?.report(TEAM);
    link?.report(null);
    link?.report(null);
    // An Environment the host never listed is reported as null, never as its id.
    link?.report("env-unlisted");
    link?.report(WORK);
    expect(reportActiveEnvironment.mock.calls).toEqual([[WORK], [TEAM], [null], [WORK]]);
  });

  it("follows the host's list: an Environment it drops is reported as null", async () => {
    const { host, reportActiveEnvironment, pushList, hostListed } = makeHost();
    const link = connectActiveEnvironmentHost(host, () => {});
    link?.report(TEAM);
    await hostListed();
    pushList([{ environmentId: WORK, label: "Work" }]);
    pushList([
      { environmentId: WORK, label: "Work" },
      { environmentId: TEAM, label: "Team" },
    ]);
    expect(reportActiveEnvironment.mock.calls).toEqual([[TEAM], [null], [TEAM]]);
  });

  it("reports null once when the link goes away while it framed an Environment", async () => {
    const framed = makeHost();
    const link = connectActiveEnvironmentHost(framed.host, () => {});
    link?.report(WORK);
    await framed.hostListed();
    expect(framed.reportActiveEnvironment.mock.calls).toEqual([[WORK]]);
    link?.dispose();
    link?.dispose();
    expect(framed.reportActiveEnvironment.mock.calls).toEqual([[WORK], [null]]);

    // Nothing framed yet: going away says nothing.
    const unframed = makeHost();
    const quiet = connectActiveEnvironmentHost(unframed.host, () => {});
    await unframed.hostListed();
    quiet?.dispose();
    expect(unframed.reportActiveEnvironment.mock.calls).toEqual([[null]]);
  });

  it("opens only a listed Environment and unsubscribes both listeners on dispose", async () => {
    const { host, requestOpen, unsubscribeList, unsubscribeOpen, hostListed } = makeHost();
    const openEnvironment = vi.fn((_environmentId: string) => {});
    const link = connectActiveEnvironmentHost(host, openEnvironment);
    await hostListed();

    requestOpen("env-unlisted");
    requestOpen(TEAM);
    expect(openEnvironment.mock.calls).toEqual([[TEAM]]);

    link?.dispose();
    expect(unsubscribeList).toHaveBeenCalledTimes(1);
    expect(unsubscribeOpen).toHaveBeenCalledTimes(1);
    requestOpen(WORK);
    expect(openEnvironment).toHaveBeenCalledTimes(1);
  });

  it("works with either hook alone and stays inert for a host without them", async () => {
    const onlyReport = makeHost(["onOpenEnvironmentRequest"]);
    connectActiveEnvironmentHost(onlyReport.host, () => {})?.report(WORK);
    await onlyReport.hostListed();
    expect(onlyReport.reportActiveEnvironment.mock.calls).toEqual([[WORK]]);

    const onlyOpen = makeHost(["reportActiveEnvironment"]);
    const openEnvironment = vi.fn((_environmentId: string) => {});
    const link = connectActiveEnvironmentHost(onlyOpen.host, openEnvironment);
    await onlyOpen.hostListed();
    expect(() => link?.report(WORK)).not.toThrow();
    onlyOpen.requestOpen(WORK);
    expect(openEnvironment.mock.calls).toEqual([[WORK]]);

    const older = makeHost(["reportActiveEnvironment", "onOpenEnvironmentRequest"]);
    expect(connectActiveEnvironmentHost(older.host, () => {})).toBeNull();
    expect(connectActiveEnvironmentHost(undefined, () => {})).toBeNull();
  });
});

describe("starting a thread in a requested Environment", () => {
  const project = (environmentId: string, id: string, archivedAt: string | null = null) => ({
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    archivedAt,
  });
  const pickFirst = (projects: ReadonlyArray<ReturnType<typeof project>>) => {
    const [first] = projects;
    return first ? scopeProjectRef(first.environmentId, first.id) : null;
  };

  it("starts a new thread in a live project of that Environment only", () => {
    const startThread = vi.fn((_projectRef: ScopedProjectRef) => {});
    const pickProject = vi.fn(pickFirst);
    startThreadInEnvironment(TEAM, {
      readProjects: () => [
        project(WORK, "work-project"),
        project(TEAM, "team-archived", "2026-01-01T00:00:00.000Z"),
        project(TEAM, "team-folder"),
      ],
      subscribeProjects: () => () => {},
      pickProject,
      startThread,
    });
    expect(pickProject.mock.calls[0]?.[0].map((candidate) => candidate.id)).toEqual([
      "team-folder",
    ]);
    expect(startThread.mock.calls).toEqual([
      [scopeProjectRef(EnvironmentId.make(TEAM), ProjectId.make("team-folder"))],
    ]);
  });

  it("waits for the Environment's first project, and a cancel or the time limit stops the wait", () => {
    vi.useFakeTimers();
    let listener: ((projects: ReadonlyArray<ReturnType<typeof project>>) => void) | undefined;
    const unsubscribe = vi.fn();
    const startThread = vi.fn((_projectRef: ScopedProjectRef) => {});
    const deps = {
      readProjects: () => [project(WORK, "work-project")],
      subscribeProjects: (next: NonNullable<typeof listener>) => {
        listener = next;
        return unsubscribe;
      },
      pickProject: pickFirst,
      startThread,
      timeoutMs: 1_000,
    };

    startThreadInEnvironment(TEAM, deps);
    listener?.([project(WORK, "work-project")]);
    expect(startThread).not.toHaveBeenCalled();
    listener?.([project(TEAM, "team-folder")]);
    expect(startThread).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    const cancel = startThreadInEnvironment(TEAM, deps);
    cancel();
    listener?.([project(TEAM, "team-folder")]);
    expect(startThread).toHaveBeenCalledTimes(1);

    startThreadInEnvironment(TEAM, deps);
    vi.advanceTimersByTime(1_000);
    listener?.([project(TEAM, "team-folder")]);
    expect(startThread).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(3);
  });
});
