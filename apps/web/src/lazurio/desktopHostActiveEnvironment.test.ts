import { describe, expect, it, vi } from "vite-plus/test";

import { connectActiveEnvironmentHost, decodeHostOpenOrder } from "./desktopHostActiveEnvironment";
import type { HostOpenOrder } from "./desktopHostOpenRequests";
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
  let openListener: ((order: unknown) => void) | undefined;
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
          onOpenEnvironmentRequest: (listener: (order: unknown) => void) => {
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
    requestOpen: (order: unknown) => openListener?.(order),
  };
}

const prepare = (requestId: number, environmentId: string): HostOpenOrder => ({
  kind: "prepare",
  requestId,
  environmentId,
});

describe("Lazurio active Environment host link", () => {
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

  it("passes only well-formed orders once the list is there, and unsubscribes on dispose", async () => {
    const { host, requestOpen, unsubscribeList, unsubscribeOpen, hostListed } = makeHost();
    const onOrder = vi.fn((_order: HostOpenOrder) => {});
    const link = connectActiveEnvironmentHost(host, onOrder);
    // Before the host's list: nothing passes.
    requestOpen(prepare(1, TEAM));
    await hostListed();
    expect(link?.isHosted(TEAM)).toBe(true);
    expect(link?.isHosted("env-unlisted")).toBe(false);

    // The id string of the contract before (Lazurio/t3code#361), and malformed orders: dropped.
    requestOpen(TEAM);
    requestOpen({ kind: "prepare", requestId: 0, environmentId: TEAM });
    requestOpen({ kind: "prepare", requestId: 2 });
    requestOpen({ kind: "open", requestId: 2, environmentId: TEAM });
    requestOpen({ kind: "commit", requestId: 2.5 });
    requestOpen(prepare(2, TEAM));
    requestOpen({ kind: "commit", requestId: 2, threadId: "never-passed" });
    expect(onOrder.mock.calls).toEqual([[prepare(2, TEAM)], [{ kind: "commit", requestId: 2 }]]);

    link?.dispose();
    expect(unsubscribeList).toHaveBeenCalledTimes(1);
    expect(unsubscribeOpen).toHaveBeenCalledTimes(1);
    requestOpen(prepare(3, WORK));
    expect(onOrder).toHaveBeenCalledTimes(2);
  });

  it("decodes the three orders and nothing else", () => {
    expect(decodeHostOpenOrder({ kind: "cancel", requestId: 7 })).toEqual({
      kind: "cancel",
      requestId: 7,
    });
    expect(decodeHostOpenOrder({ kind: "prepare", requestId: 7, environmentId: "" })).toBeNull();
    expect(decodeHostOpenOrder(null)).toBeNull();
    expect(decodeHostOpenOrder("env-work")).toBeNull();
  });

  it("works with either hook alone and stays inert for a host without them", async () => {
    const onlyReport = makeHost(["onOpenEnvironmentRequest"]);
    connectActiveEnvironmentHost(onlyReport.host, () => {})?.report(WORK);
    await onlyReport.hostListed();
    expect(onlyReport.reportActiveEnvironment.mock.calls).toEqual([[WORK]]);

    const onlyOpen = makeHost(["reportActiveEnvironment"]);
    const onOrder = vi.fn((_order: HostOpenOrder) => {});
    const link = connectActiveEnvironmentHost(onlyOpen.host, onOrder);
    await onlyOpen.hostListed();
    expect(() => link?.report(WORK)).not.toThrow();
    onlyOpen.requestOpen(prepare(1, WORK));
    expect(onOrder.mock.calls).toEqual([[prepare(1, WORK)]]);

    const older = makeHost(["reportActiveEnvironment", "onOpenEnvironmentRequest"]);
    expect(connectActiveEnvironmentHost(older.host, () => {})).toBeNull();
    expect(connectActiveEnvironmentHost(undefined, () => {})).toBeNull();
  });
});
