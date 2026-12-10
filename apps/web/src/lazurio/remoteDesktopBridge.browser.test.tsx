import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { startElectronBrowserHost } from "~/browser/ElectronBrowserHost";
import { startSshPasswordPromptQueue } from "~/components/desktop/SshPasswordPromptDialog";
import { LocalEnvironmentSetting } from "~/components/settings/LocalEnvironmentSetting";
import { readPrimaryEnvironmentTarget } from "~/environments/primary/target";
import { createLocalApi } from "~/localApi";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";

import {
  installLazurioRemoteDesktopBridge,
  LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
  type LazurioRemoteDesktopHost,
} from "./remoteDesktopBridge";

function createTestHost(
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
    ...overrides,
  };
}

describe("Lazurio remote-only desktop bridge in browser", () => {
  it("disables local environment, hides LocalEnvironmentSetting, and keeps desktop boot hooks safe", async () => {
    const previousBridge = window.desktopBridge;
    const previousHost = window.lazurioDesktopHost;
    const openExternal = vi.fn(async (_url: string) => true);

    try {
      delete window.desktopBridge;
      window.lazurioDesktopHost = createTestHost({ openExternal });

      expect(installLazurioRemoteDesktopBridge(window)).toBe(true);
      expect(isLocalEnvironmentDisabled()).toBe(true);
      expect(readPrimaryEnvironmentTarget()).toBeNull();

      // Desktop startup hooks called from appInit.tsx stay clean no-ops without preview/SSH bridges.
      const stopBrowserHost = startElectronBrowserHost();
      const stopSshQueue = startSshPasswordPromptQueue();
      stopBrowserHost();
      stopSshQueue();

      // Local API routes external links through the narrow host and keeps pickFolder disabled.
      const localApi = createLocalApi();
      await localApi.shell.openExternal("https://example.com");
      expect(openExternal).toHaveBeenCalledWith("https://example.com");
      expect(await localApi.dialogs.pickFolder()).toBeNull();

      // LocalEnvironmentSetting renders nothing because setLocalEnvironmentEnabled is absent.
      await using screen = await render(
        <div data-testid="local-env-slot">
          <LocalEnvironmentSetting />
        </div>,
      );
      await expect.element(screen.getByTestId("local-env-slot")).toBeEmptyDOMElement();
    } finally {
      if (previousBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previousBridge;
      }
      if (previousHost === undefined) {
        delete window.lazurioDesktopHost;
      } else {
        window.lazurioDesktopHost = previousHost;
      }
    }
  });
});
