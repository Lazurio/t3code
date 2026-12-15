import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
} from "../modelSelection";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const provider = (
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<string>,
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(instanceId),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: {} })),
  slashCommands: [],
  skills: [],
});

const providers = [
  provider(claude, ["claude-opus-5-5", "claude-sonnet-5-5"]),
  provider(codex, ["gpt-6.3-astra", "gpt-6.3-mini"]),
];

const offered = (settings: UnifiedSettings) =>
  Object.fromEntries(
    [...getCustomModelOptionsByInstance(settings, providers)].map(([instanceId, options]) => [
      instanceId,
      options.map((option) => option.slug),
    ]),
  );

describe("allowed models in the model picker", () => {
  it("offers only listed models of a listed instance, and none for an empty list", () => {
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      allowedModels: { [claude]: ["claude-opus-5-5"] },
    };
    expect(offered(settings)).toEqual({
      [claude]: ["claude-opus-5-5"],
      [codex]: ["gpt-6.3-astra", "gpt-6.3-mini"],
    });
    expect(
      resolveAppModelSelectionForInstance(claude, settings, providers, "claude-sonnet-5-5", {
        preserveUnavailableSelection: true,
      }),
    ).toBe("claude-opus-5-5");
    expect(offered({ ...DEFAULT_UNIFIED_SETTINGS, allowedModels: { [codex]: [] } })[codex]).toEqual(
      [],
    );
  });

  it("offers every model without the setting", () => {
    expect(offered(DEFAULT_UNIFIED_SETTINGS)).toEqual({
      [claude]: ["claude-opus-5-5", "claude-sonnet-5-5"],
      [codex]: ["gpt-6.3-astra", "gpt-6.3-mini"],
    });
  });
});
