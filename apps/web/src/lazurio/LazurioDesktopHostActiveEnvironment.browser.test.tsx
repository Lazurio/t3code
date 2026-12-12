import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ThreadRouteTarget } from "../threadRoutes";
import type { LazurioHostedEnvironment, LazurioRemoteDesktopHost } from "./remoteDesktopBridge";

const WORK = EnvironmentId.make("env-work");
const TEAM = EnvironmentId.make("env-team");

// The app's new-thread handler stands in for the router's draft navigation and records its project.
const started = vi.hoisted(() => ({ projectRefs: [] as unknown[] }));
vi.mock(import("../hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  createNewThreadHandler: (() => async (projectRef: unknown) => {
    started.projectRefs.push(projectRef);
    return null;
  }) as never,
}));
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readProjects: (() => [
    { environmentId: "env-work", id: "work-project", workspaceRoot: "/work", archivedAt: null },
    { environmentId: "env-team", id: "team-project", workspaceRoot: "/team", archivedAt: null },
  ]) as never,
  subscribeProjects: (() => () => {}) as never,
}));

import { render } from "../../test/render";
import { LazurioDesktopHostActiveEnvironment } from "./LazurioDesktopHostActiveEnvironment";

function installHost(
  report: LazurioRemoteDesktopHost["reportActiveEnvironment"] | null,
  { withOpenRequests = true } = {},
) {
  const previous = window.lazurioDesktopHost;
  let openListener: ((environmentId: string) => void) | undefined;
  const unsubscribeOpen = vi.fn();
  // Only the fields the active Environment link reads; validation sees a full v2 host elsewhere.
  window.lazurioDesktopHost = {
    contractVersion: "lazurio.remote-desktop-bridge.v2",
    getAppBranding: () => null,
    getClientPlatform: () => "linux",
    getSystemLocale: () => null,
    getPreferredSystemLanguages: () => [],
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
    getHostedEnvironments: async (): Promise<readonly LazurioHostedEnvironment[]> => [
      { environmentId: WORK, label: "Work" },
      { environmentId: TEAM, label: "Team" },
    ],
    onHostedEnvironmentsChange: () => () => {},
    openEnvironmentSocket: () => ({ send: () => {}, close: () => {} }),
    ...(report ? { reportActiveEnvironment: report } : {}),
    ...(withOpenRequests
      ? {
          onOpenEnvironmentRequest: (listener: (environmentId: string) => void) => {
            openListener = listener;
            return unsubscribeOpen;
          },
        }
      : {}),
  };
  return {
    unsubscribeOpen,
    requestOpen: (environmentId: string) => openListener?.(environmentId),
    [Symbol.dispose]: () => {
      if (previous === undefined) delete window.lazurioDesktopHost;
      else window.lazurioDesktopHost = previous;
    },
  };
}

const threadIn = (environmentId: EnvironmentId): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(environmentId, ThreadId.make("thread-1")),
});

describe("the chat layout and Lazurio App's active Environment", () => {
  it("reports the shown thread's Environment and opens a new thread where the app asks", async () => {
    started.projectRefs = [];
    const reportActiveEnvironment = vi.fn((_environmentId: string | null) => {});
    using host = installHost(reportActiveEnvironment);

    await using screen = await render(
      <LazurioDesktopHostActiveEnvironment target={threadIn(WORK)} />,
    );
    await expect.poll(() => reportActiveEnvironment.mock.calls).toEqual([[WORK]]);
    await screen.rerender(<LazurioDesktopHostActiveEnvironment target={threadIn(TEAM)} />);
    await screen.rerender(<LazurioDesktopHostActiveEnvironment target={null} />);
    expect(reportActiveEnvironment.mock.calls).toEqual([[WORK], [TEAM], [null]]);

    host.requestOpen("env-unlisted");
    host.requestOpen(TEAM);
    expect(started.projectRefs).toEqual([scopeProjectRef(TEAM, ProjectId.make("team-project"))]);

    await screen.unmount();
    expect(host.unsubscribeOpen).toHaveBeenCalledTimes(1);
  });

  it("leaves a host without the hooks as it was", async () => {
    using _host = installHost(null, { withOpenRequests: false });
    await using screen = await render(
      <LazurioDesktopHostActiveEnvironment target={threadIn(WORK)} />,
    );
    await screen.rerender(<LazurioDesktopHostActiveEnvironment target={null} />);
    await screen.unmount();
  });
});
