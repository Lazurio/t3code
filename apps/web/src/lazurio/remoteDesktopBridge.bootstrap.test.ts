import { describe, expect, it, vi } from "vite-plus/test";

import {
  LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
  type LazurioRemoteDesktopHost,
} from "./remoteDesktopBridge";

const mocks = vi.hoisted(() => ({
  showBootError: vi.fn().mockName("showBootError"),
  mainLoaded: vi.fn().mockName("mainLoaded"),
}));

vi.mock("../lib/bootError", () => ({ showBootError: mocks.showBootError }));
vi.mock("../main", () => {
  mocks.mainLoaded(window.desktopBridge?.getLocalEnvironmentEnabled());
  return { startup: Promise.resolve() };
});

function createValidHost(): LazurioRemoteDesktopHost {
  return {
    contractVersion: LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    getAppBranding: () => ({
      baseName: "Lazurio App",
      stageLabel: "Nightly",
      displayName: "Lazurio App",
    }),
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
  };
}

async function runBootstrapWithHost(lazurioDesktopHost: unknown) {
  vi.resetModules();
  mocks.showBootError.mockClear();
  mocks.mainLoaded.mockClear();
  const fakeWindow = Object.assign(new EventTarget(), {
    lazurioDesktopHost,
  }) as EventTarget & {
    desktopBridge?: unknown;
    lazurioDesktopHost?: unknown;
  };
  vi.stubGlobal("window", fakeWindow);
  try {
    const { boot } = await import("../bootstrap");
    await boot;
    return {
      desktopBridge: fakeWindow.desktopBridge,
      showBootError: mocks.showBootError,
      mainLoaded: mocks.mainLoaded,
    };
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("bootstrap with Lazurio remote desktop host", () => {
  it("shows boot error and skips loading main when host contract version does not match", async () => {
    const { desktopBridge, showBootError, mainLoaded } = await runBootstrapWithHost({
      ...createValidHost(),
      contractVersion: "lazurio.remote-desktop-bridge.v99",
    });

    expect(desktopBridge).toBeUndefined();
    expect(mainLoaded).not.toHaveBeenCalled();
    expect(showBootError).toHaveBeenCalledTimes(1);
    expect(String(showBootError.mock.calls[0]?.[0])).toContain(
      LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    );
  });

  it("shows boot error and skips loading main when host omits a required method", async () => {
    const { openExternal: _omitted, ...hostWithoutOpenExternal } = createValidHost();
    const { desktopBridge, showBootError, mainLoaded } =
      await runBootstrapWithHost(hostWithoutOpenExternal);

    expect(desktopBridge).toBeUndefined();
    expect(mainLoaded).not.toHaveBeenCalled();
    expect(showBootError).toHaveBeenCalledTimes(1);
  });

  it("shows boot error and skips loading main when host provides only part of the hosted transport", async () => {
    const { desktopBridge, showBootError, mainLoaded } = await runBootstrapWithHost({
      ...createValidHost(),
      getHostedEnvironments: async () => [],
    });

    expect(desktopBridge).toBeUndefined();
    expect(mainLoaded).not.toHaveBeenCalled();
    expect(showBootError).toHaveBeenCalledTimes(1);
  });

  it("installs the remote-only bridge before main loads when host is valid", async () => {
    const { desktopBridge, showBootError, mainLoaded } =
      await runBootstrapWithHost(createValidHost());

    expect(desktopBridge).toBeDefined();
    expect(showBootError).not.toHaveBeenCalled();
    expect(mainLoaded).toHaveBeenCalledTimes(1);
    expect(mainLoaded).toHaveBeenCalledWith(false);
  });
});
