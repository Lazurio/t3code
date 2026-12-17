import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";

const toolsUrl = "https://launchpad.vm-01.example.lazurio.io/settings/start";

const state = vi.hoisted(() => ({
  lazurio: true,
  providers: [] as ReadonlyArray<ServerProvider>,
  start: vi.fn(),
  logout: vi.fn(),
  updateSettings: vi.fn(),
  persistInstance: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: ((atom: string) => {
    if (atom === "config") {
      return state.lazurio
        ? { lazurioFolder: "/home/person/Lazurio", lazurioToolsUrl: toolsUrl }
        : {};
    }
    if (atom === "providers") return state.providers;
    return true;
  }) as never,
}));

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: () => "config",
      providersValueAtom: () => "providers",
      providerAuthState: () => "auth-state",
      startProviderAuth: "startProviderAuth",
      respondProviderAuth: "respondProviderAuth",
      completeProviderAuth: "completeProviderAuth",
      cancelProviderAuth: "cancelProviderAuth",
      logoutProviderAuth: "logoutProviderAuth",
    } as never,
  };
});

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironment: (() => null) as never,
}));

vi.mock("../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => {
    if (atom === "auth-state") {
      return {
        data: {
          phase: "idle",
          flowId: null,
          authorizationUrl: null,
          interaction: null,
          expiresAt: null,
          methods: [{ id: "oauth-personal", name: "Google account" }],
        },
        error: null,
      };
    }
    return { data: null, error: null };
  },
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) => {
    if (cmd === "startProviderAuth") return state.start;
    if (cmd === "logoutProviderAuth") return state.logout;
    return vi.fn().mockResolvedValue({ _tag: "Success", value: {} });
  },
}));

vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ providerInstances: {} })) as never,
  useUpdateEnvironmentSettings: () => state.updateSettings,
  usePersistEnvironmentProviderInstanceMutation: () => state.persistInstance,
}));

vi.mock(import("../state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: (() => undefined) as never,
}));

vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

vi.mock("../localApi", () => ({
  ensureLocalApi: () => ({
    dialogs: { confirm: vi.fn().mockResolvedValue(true) },
    shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
  }),
}));

import { AddProviderInstanceDialog } from "../components/settings/AddProviderInstanceDialog";
import { ProviderAuthenticationSection } from "../components/settings/ProviderAuthenticationSection";

const environmentId = EnvironmentId.make("env-1");

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly authStatus: ServerProvider["auth"]["status"];
  readonly email?: string;
}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.displayName,
    enabled: true,
    installed: true,
    status: input.authStatus === "authenticated" ? "ready" : "warning",
    setup: { canAuthenticate: true, canInstall: true },
    auth: {
      status: input.authStatus,
      canLogout: true,
      ...(input.email ? { email: input.email } : {}),
    },
  }) as unknown as ServerProvider;

function setup(
  options: {
    readonly lazurio?: boolean;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly language?: string;
  } = {},
) {
  state.lazurio = options.lazurio ?? true;
  state.providers = options.providers ?? [];
  state.start.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  state.logout.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  state.updateSettings.mockReset();
  state.persistInstance.mockReset();
  return vi.spyOn(navigator, "language", "get").mockReturnValue(options.language ?? "en-US");
}

describe("ProviderAuthenticationSection per-provider single-account enforcement on a Lazurio Environment", () => {
  it("allows Antigravity sign-in when Codex and Claude are already signed in (three distinct providers simultaneously)", async () => {
    const codex = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      authStatus: "authenticated",
    });
    const claude = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      authStatus: "authenticated",
    });
    const antigravity = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      authStatus: "unknown",
    });
    using _lang = setup({ lazurio: true, providers: [codex, claude, antigravity] });
    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel="This Environment"
        instanceId={antigravity.instanceId}
        provider={antigravity}
        readOnly={false}
      />,
    );
    const signInButton = [...screen.container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Sign in",
    );
    expect(signInButton).toBeDefined();
    expect(signInButton?.disabled).toBe(false);
    expect(screen.container.querySelector('[role="note"]')).toBeNull();
    expect(state.logout).not.toHaveBeenCalled();
  });

  it("shows no false overlap when Codex, Claude, and Antigravity are all signed in, hides Change account, and signs out only Antigravity", async () => {
    const codex = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      authStatus: "authenticated",
    });
    const claude = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      authStatus: "authenticated",
    });
    const antigravity = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      authStatus: "authenticated",
      email: "user@example.com",
    });
    using _lang = setup({ lazurio: true, providers: [codex, claude, antigravity] });
    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel="This Environment"
        instanceId={antigravity.instanceId}
        provider={antigravity}
        readOnly={false}
      />,
    );
    const buttonTexts = [...screen.container.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    );
    expect(buttonTexts).not.toContain("Change account");
    expect(buttonTexts).toContain("Sign out");
    expect(screen.container.querySelector('[role="note"]')).toBeNull();

    const signOutButton = [...screen.container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Sign out",
    );
    expect(signOutButton?.disabled).toBe(false);
    await act(async () => {
      signOutButton?.click();
      await Promise.resolve();
    });
    expect(state.logout).toHaveBeenCalledTimes(1);
    expect(state.logout).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId: antigravity.instanceId },
    });
  });

  it("blocks signing in on a second instance of the same provider until manual sign-out", async () => {
    const opencodePrimary = makeProvider({
      instanceId: "opencode",
      driver: "opencode",
      displayName: "OpenCode",
      authStatus: "authenticated",
    });
    const opencodeSecond = makeProvider({
      instanceId: "opencode_work",
      driver: "opencode",
      displayName: "OpenCode Work",
      authStatus: "unauthenticated",
    });
    using _lang = setup({ lazurio: true, providers: [opencodePrimary, opencodeSecond] });
    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel="This Environment"
        instanceId={opencodeSecond.instanceId}
        provider={opencodeSecond}
        readOnly={false}
      />,
    );
    const signInButton = [...screen.container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Sign in",
    );
    expect(signInButton).toBeDefined();
    expect(signInButton?.disabled).toBe(true);
    expect(screen.container.textContent).toContain("Only one account per AI provider");
    expect(screen.container.textContent).toContain("Sign out of OpenCode first");
    expect(state.logout).not.toHaveBeenCalled();
  });

  it("shows same-provider overlap cleanup notice without phone or desktop overflow on worst-case Czech copy", async () => {
    const longProviderName =
      "velmi-dlouhy-nazev-poskytovatele-bez-mezer-a-s-diakritikou-nejneobhospodarovavatelnejsi@example.cz";
    const antigravityPrimary = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      authStatus: "authenticated",
      email: "user@example.com",
    });
    const antigravityDuplicate = makeProvider({
      instanceId: "antigravity_legacy",
      driver: "antigravity",
      displayName: longProviderName,
      authStatus: "authenticated",
    });
    await page.viewport(390, 844);
    using _lang = setup({
      lazurio: true,
      providers: [antigravityPrimary, antigravityDuplicate],
      language: "cs-CZ",
    });
    await using screen = await render(
      <div className="w-[390px] max-w-full overflow-x-hidden p-3">
        <ProviderAuthenticationSection
          environmentId={environmentId}
          environmentLabel="Toto Prostředí"
          instanceId={antigravityPrimary.instanceId}
          provider={antigravityPrimary}
          readOnly={false}
        />
      </div>,
    );
    const buttonTexts = [...screen.container.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    );
    expect(buttonTexts).not.toContain("Change account");
    expect(buttonTexts).toContain("Sign out");
    expect(screen.container.textContent).toContain("U tohoto poskytovatele");
    expect(screen.container.textContent).toContain(longProviderName);
    // Verify zero horizontal overflow at phone width (390px) and desktop width (1280px) even with a 98-char unbreakable token.
    const wrapper = screen.container.firstElementChild as HTMLElement;
    expect(wrapper.scrollWidth).toBeLessThanOrEqual(wrapper.clientWidth + 1);
    await page.viewport(1280, 800);
    expect(wrapper.scrollWidth).toBeLessThanOrEqual(wrapper.clientWidth + 1);
  });
});

describe("AddProviderInstanceDialog on a Lazurio Environment", () => {
  it("replaces upstream's multi-account FAQ note with the Lazurio single-slot notice and disables adding a duplicate Codex slot", async () => {
    const codex = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      authStatus: "authenticated",
    });
    using _lang = setup({ lazurio: true, providers: [codex], language: "en-US" });
    await using _screen = await render(
      <AddProviderInstanceDialog
        open
        environmentId={environmentId}
        environmentLabel="This Environment"
        onOpenChange={() => undefined}
      />,
    );
    expect(document.body.textContent).toContain("already uses its single built-in slot");
    expect(document.body.textContent).toContain("second account for the same provider");
    expect(document.body.textContent).not.toContain("More info");
    expect(document.querySelector('a[href*="faq.md"]')).toBeNull();
    const configureManually = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Configure manually",
    );
    expect(configureManually?.disabled).toBe(true);
  });
});
