import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { startElectronBrowserHost } from "~/browser/ElectronBrowserHost";
import { startSshPasswordPromptQueue } from "~/components/desktop/SshPasswordPromptDialog";
import { LocalEnvironmentSetting } from "~/components/settings/LocalEnvironmentSetting";
import { isContextMenuOpen } from "~/contextMenuFallback";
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
    const showContextMenuSpy = vi.fn(async (..._args: unknown[]) => "rename");

    try {
      delete window.desktopBridge;
      window.lazurioDesktopHost = createTestHost({
        openExternal,
        showContextMenu: async <T extends string>(
          items: Parameters<NonNullable<LazurioRemoteDesktopHost["showContextMenu"]>>[0],
          position?: Parameters<NonNullable<LazurioRemoteDesktopHost["showContextMenu"]>>[1],
          source?: Parameters<NonNullable<LazurioRemoteDesktopHost["showContextMenu"]>>[2],
        ) => {
          await showContextMenuSpy(items, position, source);
          return "rename" as T;
        },
      });

      expect(installLazurioRemoteDesktopBridge(window)).toBe(true);
      expect(isLocalEnvironmentDisabled()).toBe(true);
      expect(readPrimaryEnvironmentTarget()).toBeNull();

      // Desktop startup hooks called from appInit.tsx stay clean no-ops without preview/SSH bridges.
      const stopBrowserHost = startElectronBrowserHost();
      const stopSshQueue = startSshPasswordPromptQueue();
      stopBrowserHost();
      stopSshQueue();

      // Local API routes external links and context menus through the narrow host and keeps pickFolder disabled.
      const localApi = createLocalApi();
      await localApi.shell.openExternal("https://example.com");
      expect(openExternal).toHaveBeenCalledWith("https://example.com");
      expect(await localApi.dialogs.pickFolder()).toBeNull();
      expect(
        await localApi.contextMenu.show([{ id: "rename", label: "Rename" }], { x: 12, y: 24 }),
      ).toBe("rename");
      expect(showContextMenuSpy).toHaveBeenCalledWith(
        [{ id: "rename", label: "Rename" }],
        { x: 12, y: 24 },
        undefined,
      );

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

  it("falls back to the web context menu and dismisses it via localApi.contextMenu.close when host omits showContextMenu", async () => {
    const previousBridge = window.desktopBridge;
    const previousHost = window.lazurioDesktopHost;

    try {
      delete window.desktopBridge;
      window.lazurioDesktopHost = createTestHost();

      expect(installLazurioRemoteDesktopBridge(window)).toBe(true);
      expect(window.desktopBridge).toBeDefined();

      const localApi = createLocalApi();
      const menuResult = localApi.contextMenu.show([{ id: "rename", label: "Rename" }]);
      await expect.poll(() => isContextMenuOpen()).toBe(true);
      expect(document.activeElement?.getAttribute("role")).toBe("menu");
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
      expect(document.activeElement?.textContent).toContain("Rename");
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      expect(await menuResult).toBe("rename");
      expect(isContextMenuOpen()).toBe(false);

      // localApi.contextMenu.close() must also dismiss the DOM fallback while desktopBridge is set.
      const dismissedResult = localApi.contextMenu.show([{ id: "archive", label: "Archive" }]);
      await expect.poll(() => isContextMenuOpen()).toBe(true);
      await localApi.contextMenu.close();
      expect(isContextMenuOpen()).toBe(false);
      expect(await dismissedResult).toBeNull();
    } finally {
      await createLocalApi().contextMenu.close();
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
