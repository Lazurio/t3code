import { describe, expect, it, vi } from "vite-plus/test";

import {
  createLazurioRemoteDesktopBridge,
  getLazurioRemoteDesktopHost,
  hasLazurioHostedTransport,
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
    const showContextMenuSpy = vi.fn(async (..._args: unknown[]) => "rename");
    const bridge = createLazurioRemoteDesktopBridge(
      makeRemoteHost({
        openExternal,
        showContextMenu: async <T extends string>(
          items: Parameters<NonNullable<LazurioRemoteDesktopHost["showContextMenu"]>>[0],
          position?: Parameters<NonNullable<LazurioRemoteDesktopHost["showContextMenu"]>>[1],
          source?: Parameters<NonNullable<LazurioRemoteDesktopHost["showContextMenu"]>>[2],
        ) => {
          await showContextMenuSpy(items, position, source);
          return "rename" as T;
        },
      }),
    );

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
    expect(await bridge.showContextMenu([{ id: "rename", label: "Rename" }])).toBe("rename");
    expect(showContextMenuSpy).toHaveBeenCalledWith(
      [{ id: "rename", label: "Rename" }],
      undefined,
      undefined,
    );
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

  it("fails closed when the host contract version does not match or a required method is missing", () => {
    const badHost = {
      ...makeRemoteHost(),
      contractVersion: "lazurio.remote-desktop-bridge.v999",
    } as unknown as LazurioRemoteDesktopHost;

    expect(() => createLazurioRemoteDesktopBridge(badHost)).toThrow(
      LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    );

    const { openExternal: _omitted, ...hostWithoutOpenExternal } = makeRemoteHost();
    const invalidWindow: LazurioRemoteDesktopWindow = {
      lazurioDesktopHost: hostWithoutOpenExternal as unknown as LazurioRemoteDesktopHost,
    };
    expect(() => installLazurioRemoteDesktopBridge(invalidWindow)).toThrow(
      LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    );
    expect(invalidWindow.desktopBridge).toBeUndefined();

    // Partial hosted transport hooks (1 or 2 of the 3) fail closed.
    const partialHosted = makeRemoteHost({
      getHostedEnvironments: async () => [],
    });
    expect(() => createLazurioRemoteDesktopBridge(partialHosted)).toThrow(
      LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    );
    expect(getLazurioRemoteDesktopHost({ lazurioDesktopHost: partialHosted })).toBeUndefined();

    // Complete hosted transport hooks validate and are detected by hasLazurioHostedTransport.
    const fullHosted = makeRemoteHost({
      getHostedEnvironments: async () => [],
      onHostedEnvironmentsChange: () => () => {},
      openEnvironmentSocket: () => ({ send: () => {}, close: () => {} }),
    });
    expect(
      hasLazurioHostedTransport(getLazurioRemoteDesktopHost({ lazurioDesktopHost: fullHosted })),
    ).toBe(true);
    expect(
      hasLazurioHostedTransport(
        getLazurioRemoteDesktopHost({ lazurioDesktopHost: makeRemoteHost() }),
      ),
    ).toBe(false);
  });

  it("accepts the active Environment hooks each on its own and rejects one that is not a function", () => {
    const reportActiveEnvironment = (_environmentId: string | null) => {};
    const onOpenEnvironmentRequest = () => () => {};
    for (const hooks of [
      {},
      { reportActiveEnvironment },
      { onOpenEnvironmentRequest },
      { reportActiveEnvironment, onOpenEnvironmentRequest },
    ]) {
      const host = makeRemoteHost(hooks);
      expect(getLazurioRemoteDesktopHost({ lazurioDesktopHost: host })).toBe(host);
      expect(() => createLazurioRemoteDesktopBridge(host)).not.toThrow();
    }

    for (const hooks of [
      { reportActiveEnvironment: "env-01" },
      { onOpenEnvironmentRequest: {} },
      { reportActiveEnvironment, onOpenEnvironmentRequest: null },
    ]) {
      const host = makeRemoteHost(hooks as unknown as Partial<LazurioRemoteDesktopHost>);
      expect(getLazurioRemoteDesktopHost({ lazurioDesktopHost: host })).toBeUndefined();
      expect(() => createLazurioRemoteDesktopBridge(host)).toThrow(
        LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
      );
    }
  });
});
