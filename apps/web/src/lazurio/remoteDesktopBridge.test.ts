import { describe, expect, it, vi } from "vite-plus/test";

import {
  createLazurioRemoteDesktopBridge,
  installLazurioRemoteDesktopBridge,
  LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
  type LazurioRemoteDesktopHost,
  type LazurioRemoteDesktopWindow,
} from "./remoteDesktopBridge";

function makeRemoteHost(
  overrides: Partial<LazurioRemoteDesktopHost> = {},
): LazurioRemoteDesktopHost {
  return {
    contractVersion: LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    getAppBranding: () => ({
      baseName: "Lazurio App",
      stageLabel: "Nightly",
      displayName: "Lazurio App",
    }),
    getClientPlatform: () => "darwin",
    getSystemLocale: () => "cs-CZ",
    getPreferredSystemLanguages: () => ["cs-CZ", "en-US"],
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
    ...overrides,
  };
}

describe("Lazurio remote-only desktop bridge", () => {
  it("locks Local environment OFF and omits local setter and preview host", async () => {
    const openExternal = vi.fn(async (_url: string) => true);
    const bridge = createLazurioRemoteDesktopBridge(makeRemoteHost({ openExternal }));

    expect(Object.isFrozen(bridge)).toBe(true);
    expect(bridge.getLocalEnvironmentEnabled()).toBe(false);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual([]);
    expect(bridge.getRelayTelemetryEnabled()).toBe(false);
    expect(bridge.setLocalEnvironmentEnabled).toBeUndefined();
    expect(bridge.preview).toBeUndefined();
    expect(await bridge.getHostEnvironmentId?.()).toBeNull();

    await expect(bridge.getLocalEnvironmentBearerToken()).rejects.toThrow(
      /Local environment is disabled/i,
    );
    await expect(bridge.resolveSshHost("dev")).rejects.toThrow(/SSH environments is disabled/i);
    await expect(bridge.setWslBackendEnabled(true)).rejects.toThrow(/WSL backend is disabled/i);
    await expect(bridge.setServerExposureMode("network-accessible")).rejects.toThrow(
      /Local server exposure is disabled/i,
    );
    await expect(bridge.cliCommand.install()).rejects.toThrow(/T3 CLI installer is disabled/i);

    expect(await bridge.discoverSshHosts()).toEqual([]);
    expect(await bridge.getWslState()).toMatchObject({ available: false, enabled: false });
    expect(await bridge.getServerExposureState()).toMatchObject({
      mode: "local-only",
      tailscaleServeEnabled: false,
    });
    expect(await bridge.getUpdateState()).toMatchObject({ enabled: false, status: "disabled" });
    expect(await bridge.cliCommand.getState()).toMatchObject({ supported: false });

    expect(await bridge.openExternal("https://example.com")).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://example.com");
  });

  it("installs onto window.desktopBridge only when lazurioDesktopHost is present and desktopBridge is absent", () => {
    const emptyWindow: LazurioRemoteDesktopWindow = {};
    expect(installLazurioRemoteDesktopBridge(emptyWindow)).toBe(false);
    expect(emptyWindow.desktopBridge).toBeUndefined();

    const hostWindow: LazurioRemoteDesktopWindow = {
      lazurioDesktopHost: makeRemoteHost(),
    };
    expect(installLazurioRemoteDesktopBridge(hostWindow)).toBe(true);
    expect(hostWindow.desktopBridge?.getLocalEnvironmentEnabled()).toBe(false);
    expect(hostWindow.desktopBridge?.getClientPlatform()).toBe("darwin");

    // Second call is an idempotent no-op.
    const installed = hostWindow.desktopBridge;
    expect(installLazurioRemoteDesktopBridge(hostWindow)).toBe(false);
    expect(hostWindow.desktopBridge).toBe(installed);
  });

  it("fails closed when the host contract version does not match", () => {
    const badHost = {
      ...makeRemoteHost(),
      contractVersion: "lazurio.remote-desktop-bridge.v999",
    } as unknown as LazurioRemoteDesktopHost;

    expect(() => createLazurioRemoteDesktopBridge(badHost)).toThrow(
      LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    );
  });
});
