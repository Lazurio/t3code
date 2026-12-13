import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ThreadRouteTarget } from "../threadRoutes";
import type { LazurioHostedEnvironment, LazurioRemoteDesktopHost } from "./remoteDesktopBridge";

const WORK = EnvironmentId.make("env-work");
const TEAM = EnvironmentId.make("env-team");

// The app's new-thread handler stands in for the router's draft navigation and records its project.
const started = vi.hoisted(() => ({ projectRefs: [] as unknown[], options: [] as unknown[] }));
vi.mock(import("../hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  createNewThreadHandler: (() => async (projectRef: unknown, options: unknown) => {
    started.projectRefs.push(projectRef);
    started.options.push(options);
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
  let openListener: ((order: unknown) => void) | undefined;
  const unsubscribeOpen = vi.fn();
  const answers: unknown[] = [];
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
          onOpenEnvironmentRequest: (listener: (order: unknown) => void) => {
            openListener = listener;
            return unsubscribeOpen;
          },
          answerOpenEnvironmentRequest: (answer: unknown) => {
            answers.push(answer);
          },
        }
      : {}),
  };
  return {
    unsubscribeOpen,
    answers,
    order: (order: unknown) => openListener?.(order),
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
  it("reports the shown thread's Environment and answers the app's orders to open one", async () => {
    started.projectRefs = [];
    started.options = [];
    const reportActiveEnvironment = vi.fn((_environmentId: string | null) => {});
    using host = installHost(reportActiveEnvironment);

    await using screen = await render(
      <LazurioDesktopHostActiveEnvironment target={threadIn(WORK)} />,
    );
    await expect.poll(() => reportActiveEnvironment.mock.calls).toEqual([[WORK]]);
    await screen.rerender(<LazurioDesktopHostActiveEnvironment target={threadIn(TEAM)} />);
    await screen.rerender(<LazurioDesktopHostActiveEnvironment target={null} />);
    expect(reportActiveEnvironment.mock.calls).toEqual([[WORK], [TEAM], [null]]);

    // The contract before sent an id string: no longer an order. An unlisted Environment fails.
    host.order(TEAM);
    host.order({ kind: "prepare", requestId: 1, environmentId: "env-unlisted" });
    expect(host.answers).toEqual([{ kind: "failed", requestId: 1 }]);
    // Prepare writes nothing; commit makes the one write, marked as the order's own move.
    host.order({ kind: "prepare", requestId: 2, environmentId: TEAM });
    expect(host.answers.at(-1)).toEqual({ kind: "ready", requestId: 2 });
    expect(started.projectRefs).toEqual([]);
    host.order({ kind: "commit", requestId: 2 });
    await expect
      .poll(() => started.projectRefs)
      .toEqual([scopeProjectRef(TEAM, ProjectId.make("team-project"))]);
    expect(started.options).toEqual([{ historyState: { lazurioOpen: 2 } }]);
    // The write found nothing to open: failed, and a later cancel is confirmed all the same.
    await expect.poll(() => host.answers.at(-1)).toEqual({ kind: "failed", requestId: 2 });
    host.order({ kind: "cancel", requestId: 2 });
    expect(host.answers.at(-1)).toEqual({ kind: "cancelled", requestId: 2 });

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
