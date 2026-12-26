// Adapts Lazurio App's narrow window.lazurioDesktopHost onto window.desktopBridge before ./main
// evaluates isElectron, locking Local environment OFF and leaving preview/local-backend absent.
import type { HostOpenAnswer } from "./desktopHostOpenRequests";
import type {
  ClientSettings,
  ContextMenuItem,
  ContextMenuSource,
  DesktopAppBranding,
  DesktopBridge,
  DesktopCliCommandState,
  DesktopMediaRead,
  DesktopServerExposureState,
  DesktopSnapShotState,
  DesktopTheme,
  DesktopUpdateState,
  DesktopWslState,
} from "@t3tools/contracts";

export const LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT = "lazurio.remote-desktop-bridge.v2" as const;

export interface LazurioHostedEnvironment {
  readonly environmentId: string;
  readonly label: string;
  readonly organization?: string;
}

export interface LazurioHostSocketRequest {
  readonly environmentId: string;
  readonly pathAndQuery: string;
}

export interface LazurioHostSocketCallbacks {
  readonly onOpen: () => void;
  readonly onMessage: (data: string | ArrayBuffer) => void;
  readonly onError: (message: string) => void;
  readonly onClose: (event: {
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;
  }) => void;
}

export interface LazurioHostSocketHandle {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: (code?: number, reason?: string) => void;
}

export interface LazurioRemoteDesktopHost {
  readonly contractVersion: typeof LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT;
  readonly getAppBranding: () => DesktopAppBranding | null;
  readonly getClientPlatform: () => string;
  readonly getSystemLocale: () => string | null;
  readonly getPreferredSystemLanguages: () => readonly string[];
  readonly getPrimaryPasteEnabled?: () => boolean;
  readonly getClientSettings: () => Promise<ClientSettings | null>;
  readonly setClientSettings: (settings: ClientSettings) => Promise<void>;
  readonly getConnectionCatalog: () => Promise<string | null>;
  readonly setConnectionCatalog: (catalog: string) => Promise<boolean>;
  readonly openExternal: (url: string) => Promise<boolean>;
  readonly revealWindow: () => Promise<void>;
  readonly setNotificationBadge: (badge: { count: number; image: string | null }) => Promise<void>;
  readonly onNotificationBadgeClear: (listener: () => void) => () => void;
  readonly getWindowFullscreenState: () => boolean;
  readonly onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => () => void;
  readonly getWindowZoomFactor: () => number;
  readonly setTheme?: (theme: DesktopTheme) => Promise<void>;
  readonly pasteAsText?: () => Promise<void>;
  readonly showContextMenu?: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
    source?: ContextMenuSource,
  ) => Promise<T | null>;
  readonly onMenuAction?: (listener: (action: string) => void) => () => void;
  readonly readMedia?: (url: string) => Promise<DesktopMediaRead | null>;
  readonly getPathForFile?: (file: File) => string;
  // Token-free hosted transport hooks (all three together or none; credentials stay in main).
  readonly getHostedEnvironments?: () => Promise<readonly LazurioHostedEnvironment[]>;
  readonly onHostedEnvironmentsChange?: (
    listener: (environments: readonly LazurioHostedEnvironment[]) => void,
  ) => () => void;
  readonly openEnvironmentSocket?: (
    request: LazurioHostSocketRequest,
    callbacks: LazurioHostSocketCallbacks,
  ) => LazurioHostSocketHandle;
  // Active Environment hooks, each optional on its own: the app frames the window by the Environment
  // of the thread open here, and sends numbered orders to open one of its hosted Environments,
  // which this Chat answers (Lazurio/lazurio-app-v2, docs/architecture/v2-boundary.md §4).
  readonly reportActiveEnvironment?: (environmentId: string | null) => void;
  readonly onOpenEnvironmentRequest?: (listener: (order: unknown) => void) => () => void;
  readonly answerOpenEnvironmentRequest?: (answer: HostOpenAnswer) => void;
}

export type LazurioHostedTransportHost = LazurioRemoteDesktopHost &
  Required<
    Pick<
      LazurioRemoteDesktopHost,
      "getHostedEnvironments" | "onHostedEnvironmentsChange" | "openEnvironmentSocket"
    >
  >;

declare global {
  interface Window {
    lazurioDesktopHost?: LazurioRemoteDesktopHost;
  }
}

export interface LazurioRemoteDesktopWindow {
  desktopBridge?: DesktopBridge;
  lazurioDesktopHost?: LazurioRemoteDesktopHost;
}

const noopUnsubscribe = (): (() => void) => () => {};

const disabledError = (capability: string): Promise<never> =>
  Promise.reject(new Error(`${capability} is disabled in Lazurio App.`));

const DISABLED_WSL_STATE: DesktopWslState = Object.freeze({
  enabled: false,
  distro: null,
  available: false,
  wslOnly: false,
  distros: [],
  preflightError: null,
});

const DISABLED_SERVER_EXPOSURE_STATE: DesktopServerExposureState = Object.freeze({
  mode: "local-only",
  endpointUrl: null,
  advertisedHost: null,
  tailscaleServeEnabled: false,
  tailscaleServePort: 0,
});

const DISABLED_SNAPSHOT_STATE: DesktopSnapShotState = Object.freeze({
  mode: "unavailable",
  shortcut: { kind: "both-shift-keys" as const },
  shortcutRegistered: false,
  shortcutMessage: null,
  message: null,
});

const DISABLED_CLI_COMMAND_STATE: DesktopCliCommandState = Object.freeze({
  supported: false,
  installedPath: null,
  onPath: false,
  launcherPath: null,
});

const DISABLED_UPDATE_STATE: DesktopUpdateState = Object.freeze({
  enabled: false,
  status: "disabled",
  channel: "latest",
  currentVersion: "0.0.0",
  hostArch: "other",
  appArch: "other",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
});

function hasValidHostedTransportShape(candidate: Partial<LazurioRemoteDesktopHost>): boolean {
  const present = [
    candidate.getHostedEnvironments !== undefined,
    candidate.onHostedEnvironmentsChange !== undefined,
    candidate.openEnvironmentSocket !== undefined,
  ];
  if (present.every((value) => !value)) {
    return true;
  }
  return (
    typeof candidate.getHostedEnvironments === "function" &&
    typeof candidate.onHostedEnvironmentsChange === "function" &&
    typeof candidate.openEnvironmentSocket === "function"
  );
}

function hasValidActiveEnvironmentShape(candidate: Partial<LazurioRemoteDesktopHost>): boolean {
  return (
    (candidate.reportActiveEnvironment === undefined ||
      typeof candidate.reportActiveEnvironment === "function") &&
    (candidate.onOpenEnvironmentRequest === undefined ||
      typeof candidate.onOpenEnvironmentRequest === "function") &&
    (candidate.answerOpenEnvironmentRequest === undefined ||
      typeof candidate.answerOpenEnvironmentRequest === "function")
  );
}

function isValidRemoteDesktopHost(value: unknown): value is LazurioRemoteDesktopHost {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<LazurioRemoteDesktopHost>;
  return (
    candidate.contractVersion === LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT &&
    typeof candidate.getAppBranding === "function" &&
    typeof candidate.getClientPlatform === "function" &&
    typeof candidate.getSystemLocale === "function" &&
    typeof candidate.getPreferredSystemLanguages === "function" &&
    typeof candidate.getClientSettings === "function" &&
    typeof candidate.setClientSettings === "function" &&
    typeof candidate.getConnectionCatalog === "function" &&
    typeof candidate.setConnectionCatalog === "function" &&
    typeof candidate.openExternal === "function" &&
    typeof candidate.revealWindow === "function" &&
    typeof candidate.setNotificationBadge === "function" &&
    typeof candidate.onNotificationBadgeClear === "function" &&
    typeof candidate.getWindowFullscreenState === "function" &&
    typeof candidate.onWindowFullscreenStateChange === "function" &&
    typeof candidate.getWindowZoomFactor === "function" &&
    hasValidHostedTransportShape(candidate) &&
    hasValidActiveEnvironmentShape(candidate)
  );
}

export function getLazurioRemoteDesktopHost(
  target: LazurioRemoteDesktopWindow | undefined = typeof window === "undefined"
    ? undefined
    : window,
): LazurioRemoteDesktopHost | undefined {
  if (!target || !isValidRemoteDesktopHost(target.lazurioDesktopHost)) {
    return undefined;
  }
  return target.lazurioDesktopHost;
}

export function hasLazurioHostedTransport(
  host: LazurioRemoteDesktopHost | undefined,
): host is LazurioHostedTransportHost {
  return (
    host !== undefined &&
    typeof host.getHostedEnvironments === "function" &&
    typeof host.onHostedEnvironmentsChange === "function" &&
    typeof host.openEnvironmentSocket === "function"
  );
}

/**
 * Adapts the narrow remote-only `LazurioRemoteDesktopHost` into the `DesktopBridge` shape expected
 * by `@t3tools/web`, locking `Local environment: OFF` and failing closed on every local-only surface.
 */
export function createLazurioRemoteDesktopBridge(host: LazurioRemoteDesktopHost): DesktopBridge {
  if (!isValidRemoteDesktopHost(host)) {
    throw new Error(
      `Unsupported Lazurio remote desktop host contract (expected ${LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT}).`,
    );
  }

  // `setLocalEnvironmentEnabled` and `preview` are intentionally omitted so:
  // - `LocalEnvironmentSetting` returns `null` (no UI toggle to enable a local server), and
  // - `startElectronBrowserHost` stays inert (never mounts `<webview>` tags).
  const bridge: Omit<DesktopBridge, "setLocalEnvironmentEnabled" | "preview"> = {
    getAppBranding: () => host.getAppBranding(),
    getRelayTelemetryEnabled: () => false,
    getPathForFile: (file) => host.getPathForFile?.(file) ?? "",
    getClientPlatform: () => host.getClientPlatform(),
    setNotificationBadge: (badge) => host.setNotificationBadge(badge),
    onNotificationBadgeClear: (listener) => host.onNotificationBadgeClear(listener),
    onTrackpadScrollBegin: noopUnsubscribe,
    onTrackpadScrollEnd: noopUnsubscribe,
    revealWindow: () => host.revealWindow(),
    getSystemLocale: () => host.getSystemLocale(),
    getPreferredSystemLanguages: () => host.getPreferredSystemLanguages(),
    ...(host.getPrimaryPasteEnabled
      ? { getPrimaryPasteEnabled: () => host.getPrimaryPasteEnabled!() }
      : {}),
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => false,
    getHostEnvironmentId: () => Promise.resolve(null),
    getLocalEnvironmentBearerToken: () => disabledError("Local environment"),
    getClientSettings: () => host.getClientSettings(),
    setClientSettings: (settings) => host.setClientSettings(settings),
    getConnectionCatalog: () => host.getConnectionCatalog(),
    setConnectionCatalog: (catalog) => host.setConnectionCatalog(catalog),
    discoverSshHosts: () => Promise.resolve([]),
    resolveSshHost: () => disabledError("SSH environments"),
    requestSnapShotPermissions: () => disabledError("SnapShot"),
    getSnapShotState: () => Promise.resolve(DISABLED_SNAPSHOT_STATE),
    setupSnapShot: () => disabledError("SnapShot"),
    previewSnapShotConfig: () => Promise.resolve(null),
    applySnapShotConfig: () => disabledError("SnapShot"),
    checkSnapShotShortcut: () => Promise.resolve({ available: false, message: null }),
    setSnapShotShortcutSuppressed: () => Promise.resolve(),
    listPendingSnapShots: () => Promise.resolve([]),
    readSnapShot: () => disabledError("SnapShot"),
    setSnapShotAnimationDestination: () => Promise.resolve(),
    dismissSnapShotAnimation: () => Promise.resolve(),
    acknowledgeSnapShot: () => Promise.resolve(),
    ensureSshEnvironment: () => disabledError("SSH environments"),
    releaseSshTunnelClaim: () => Promise.resolve(),
    disconnectSshEnvironment: () => Promise.resolve(),
    fetchSshEnvironmentDescriptor: () => disabledError("SSH environments"),
    bootstrapSshBearerSession: () => disabledError("SSH environments"),
    fetchSshSessionState: () => disabledError("SSH environments"),
    onSshPasswordPrompt: noopUnsubscribe,
    onSshPasswordPromptSettled: noopUnsubscribe,
    resolveSshPasswordPrompt: () => Promise.resolve(),
    getServerExposureState: () => Promise.resolve(DISABLED_SERVER_EXPOSURE_STATE),
    setServerExposureMode: () => disabledError("Local server exposure"),
    setTailscaleServeEnabled: () => disabledError("Local Tailscale Serve"),
    getAdvertisedEndpoints: () => Promise.resolve([]),
    getWslState: () => Promise.resolve(DISABLED_WSL_STATE),
    setWslBackendEnabled: () => disabledError("WSL backend"),
    setWslDistro: () => disabledError("WSL backend"),
    setWslOnly: () => disabledError("WSL backend"),
    pickFolder: () => Promise.resolve(null),
    toLocalBackendPath: () => Promise.resolve(null),
    pickProjectFavicon: () => Promise.resolve(null),
    pickThemeFiles: () => Promise.resolve(null),
    setTheme: (theme) => (host.setTheme ? host.setTheme(theme) : Promise.resolve()),
    showContextMenu: (items, position, source) =>
      host.showContextMenu
        ? host.showContextMenu(items, position, source)
        : import("../contextMenuFallback").then(({ showContextMenuFallback }) =>
            showContextMenuFallback(items, position, source),
          ),
    receiveProviderAuthCallback: () => disabledError("Desktop provider auth callback"),
    cancelProviderAuthCallback: () => Promise.resolve(),
    startFileDrag: () => Promise.resolve(false),
    openExternal: (url) => host.openExternal(url),
    readMedia: (url) => (host.readMedia ? host.readMedia(url) : Promise.resolve(null)),
    openSystemSettings: () => Promise.resolve(false),
    checkSystemPermission: () => Promise.resolve(false),
    probeRemoteEditors: () => Promise.resolve([]),
    pasteAsText: () => (host.pasteAsText ? host.pasteAsText() : Promise.resolve()),
    onMenuAction: (listener) =>
      host.onMenuAction ? host.onMenuAction(listener) : noopUnsubscribe(),
    onSnapShotEvent: noopUnsubscribe,
    onQuitShortcut: noopUnsubscribe,
    getWindowFullscreenState: () => host.getWindowFullscreenState(),
    onWindowFullscreenStateChange: (listener) => host.onWindowFullscreenStateChange(listener),
    getWindowZoomFactor: () => host.getWindowZoomFactor(),
    getUpdateState: () => Promise.resolve(DISABLED_UPDATE_STATE),
    setUpdateChannel: () => Promise.resolve(DISABLED_UPDATE_STATE),
    checkForUpdate: () => Promise.resolve({ checked: false, state: DISABLED_UPDATE_STATE }),
    downloadUpdate: () =>
      Promise.resolve({ accepted: false, completed: false, state: DISABLED_UPDATE_STATE }),
    installUpdate: () =>
      Promise.resolve({ accepted: false, completed: false, state: DISABLED_UPDATE_STATE }),
    onUpdateState: noopUnsubscribe,
    cliCommand: Object.freeze({
      getState: () => Promise.resolve(DISABLED_CLI_COMMAND_STATE),
      install: () => disabledError("T3 CLI installer"),
      uninstall: () => disabledError("T3 CLI installer"),
      addToPath: () => disabledError("T3 CLI installer"),
    }),
    webLinks: Object.freeze({
      setReady: () => Promise.resolve(),
      onOpen: noopUnsubscribe,
    }),
    appActivation: Object.freeze({
      setReady: () => Promise.resolve(),
      complete: () => Promise.resolve(),
      onRequest: noopUnsubscribe,
    }),
  };

  return Object.freeze(bridge as DesktopBridge);
}

/**
 * Installs the adapted remote-only bridge onto `window.desktopBridge` before `./main` loads, when
 * hosted inside Lazurio App (`window.lazurioDesktopHost` is present and `window.desktopBridge` is
 * not already set). No-op in browsers and upstream T3 Code Desktop.
 */
export function installLazurioRemoteDesktopBridge(
  target: LazurioRemoteDesktopWindow | undefined = typeof window === "undefined"
    ? undefined
    : window,
): boolean {
  if (!target || target.desktopBridge !== undefined || target.lazurioDesktopHost === undefined) {
    return false;
  }
  target.desktopBridge = createLazurioRemoteDesktopBridge(target.lazurioDesktopHost);
  return true;
}
