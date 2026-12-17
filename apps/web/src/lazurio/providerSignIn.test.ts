import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isSingleSlotProviderOnLazurio,
  lazurioSignInOf,
  lazurioSingleAccountStatus,
  runsChatGptHandoff,
  t3AccountToDisconnect,
} from "./providerSignIn";

const folder = "/home/person/Lazurio";
const toolsUrl = "https://launchpad.vm.org.lazurio.io/settings/start";

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly authStatus: ServerProvider["auth"]["status"];
}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.displayName,
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    status: input.authStatus === "authenticated" ? "ready" : "warning",
    auth: { status: input.authStatus },
  }) as unknown as ServerProvider;

describe("where Codex signs in", () => {
  it("stays T3's own sign-in without T3CODE_LAZURIO_FOLDER, or before the config arrives", () => {
    expect(lazurioSignInOf(null)).toBeNull();
    expect(lazurioSignInOf(undefined)).toBeNull();
    expect(lazurioSignInOf({})).toBeNull();
    // The page alone does not make an Environment a Lazurio one.
    expect(lazurioSignInOf({ lazurioToolsUrl: toolsUrl })).toBeNull();
  });

  it("is the Getting started page on a Lazurio Environment, when the Environment names it", () => {
    expect(lazurioSignInOf({ lazurioFolder: folder, lazurioToolsUrl: toolsUrl })).toEqual({
      toolsUrl,
    });
    // Without the page T3 still never offers its own sign-in; it only has nowhere to link.
    expect(lazurioSignInOf({ lazurioFolder: folder })).toEqual({ toolsUrl: undefined });
  });
});

describe("a ChatGPT account only T3 uses, on a Lazurio Environment", () => {
  const signedIn = { auth: { status: "authenticated" as const } };
  it("can still be disconnected while a managed Codex instance is signed in to it", () => {
    expect(t3AccountToDisconnect("managed", signedIn)).toBe(true);
  });

  it("is nothing to disconnect once signed out, or when Codex uses its own CLI's sign-in", () => {
    expect(t3AccountToDisconnect("managed", { auth: { status: "unauthenticated" } })).toBe(false);
    expect(t3AccountToDisconnect("managed", { auth: { status: "unknown" } })).toBe(false);
    expect(t3AccountToDisconnect("managed", undefined)).toBe(false);
    // The CLI's sign-in belongs to the CLI and Lazurio, not to T3.
    expect(t3AccountToDisconnect("existing", signedIn)).toBe(false);
    expect(t3AccountToDisconnect(undefined, signedIn)).toBe(false);
  });
});

describe("upstream's ChatGPT handoff through the primary Environment", () => {
  it("runs on a primary that is no Lazurio Environment", () => {
    expect(runsChatGptHandoff({})).toBe(true);
    expect(runsChatGptHandoff(null)).toBe(true);
  });

  it("never on a Lazurio Environment, which refuses it", () => {
    expect(runsChatGptHandoff({ lazurioFolder: folder })).toBe(false);
  });
});

describe("per-provider single active AI account and single-slot drivers on a Lazurio Environment", () => {
  it("marks Codex, Claude, and Antigravity as single-slot built-in drivers", () => {
    expect(isSingleSlotProviderOnLazurio("codex")).toBe(true);
    expect(isSingleSlotProviderOnLazurio("claudeAgent")).toBe(true);
    expect(isSingleSlotProviderOnLazurio("antigravity")).toBe(true);
    expect(isSingleSlotProviderOnLazurio("cursor")).toBe(false);
    expect(isSingleSlotProviderOnLazurio("opencode")).toBe(false);
  });

  it("allows Codex, Claude, and Antigravity simultaneously while blocking a second account or unverified CLI for the same provider", () => {
    const codexSignedIn = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      authStatus: "authenticated",
    });
    const claudeSignedIn = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      authStatus: "authenticated",
    });
    const antigravityInitial = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      authStatus: "unknown",
    });

    // Codex and Claude being signed in does NOT block signing in to Antigravity.
    expect(
      lazurioSingleAccountStatus([codexSignedIn, claudeSignedIn, antigravityInitial], {
        targetDriver: "antigravity",
        targetInstanceId: antigravityInitial.instanceId,
      }),
    ).toEqual({
      blockedByActive: [],
      blockedByUnknown: [],
      activeCliAccount: false,
      hasOverlap: false,
    });

    // All three providers (Codex, Claude, Antigravity) signed in simultaneously is NOT an overlap.
    const antigravitySignedIn = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      authStatus: "authenticated",
    });
    for (const provider of [codexSignedIn, claudeSignedIn, antigravitySignedIn]) {
      const status = lazurioSingleAccountStatus(
        [codexSignedIn, claudeSignedIn, antigravitySignedIn],
        { targetDriver: provider.driver, targetInstanceId: provider.instanceId },
      );
      expect(status.hasOverlap).toBe(false);
      expect(status.blockedByActive).toEqual([provider.displayName]);
    }

    // A second instance of the SAME provider IS blocked when an instance of that provider is active.
    const opencodeSignedIn = makeProvider({
      instanceId: "opencode",
      driver: "opencode",
      displayName: "OpenCode",
      authStatus: "authenticated",
    });
    const opencodeWork = makeProvider({
      instanceId: "opencode_work",
      driver: "opencode",
      displayName: "OpenCode Work",
      authStatus: "unauthenticated",
    });
    expect(
      lazurioSingleAccountStatus([codexSignedIn, opencodeSignedIn, opencodeWork], {
        targetDriver: "opencode",
        targetInstanceId: opencodeWork.instanceId,
      }),
    ).toEqual({
      blockedByActive: ["OpenCode"],
      blockedByUnknown: [],
      activeCliAccount: false,
      hasOverlap: false,
    });

    // Unverified CLI status blocks only that same provider, not distinct providers.
    const claudeUnknown = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      authStatus: "unknown",
    });
    expect(
      lazurioSingleAccountStatus([codexSignedIn, claudeUnknown, antigravityInitial], {
        targetDriver: "claudeAgent",
      }),
    ).toEqual({
      blockedByActive: [],
      blockedByUnknown: ["Claude"],
      activeCliAccount: false,
      hasOverlap: false,
    });
    expect(
      lazurioSingleAccountStatus([codexSignedIn, claudeUnknown, antigravityInitial], {
        targetDriver: "antigravity",
      }),
    ).toEqual({
      blockedByActive: [],
      blockedByUnknown: [],
      activeCliAccount: false,
      hasOverlap: false,
    });

    // Two active instances of the SAME provider trigger same-provider overlap cleanup notice.
    const claudeLegacySignedIn = makeProvider({
      instanceId: "claude_legacy",
      driver: "claudeAgent",
      displayName: "Claude Legacy",
      authStatus: "authenticated",
    });
    expect(
      lazurioSingleAccountStatus([codexSignedIn, claudeSignedIn, claudeLegacySignedIn], {
        targetDriver: "claudeAgent",
        targetInstanceId: claudeSignedIn.instanceId,
      }),
    ).toEqual({
      blockedByActive: ["Claude", "Claude Legacy"],
      blockedByUnknown: [],
      activeCliAccount: true,
      hasOverlap: true,
    });
  });
});
