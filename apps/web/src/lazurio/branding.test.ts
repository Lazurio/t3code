import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  resolveServerBackedAppDisplayName,
  resolveServerBackedAppStageLabel,
} from "../branding.logic";

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

it("names a production build Lazurio Chat and keeps Dev for development", async () => {
  vi.stubEnv("DEV", false);
  const build = await import("../branding");

  expect(build.APP_BASE_NAME).toBe("Lazurio Chat");
  expect(build.APP_STAGE_LABEL).toBe("Latest");
  expect(build.APP_DISPLAY_NAME).toBe("Lazurio Chat");
  expect(build.DESKTOP_DOWNLOAD_URL).toBe("https://github.com/Lazurio/lazurio-app/releases");
  expect(build.MOBILE_APP_URL).toBe("https://github.com/Lazurio/lazurio-app/releases");

  vi.resetModules();
  vi.stubEnv("DEV", true);
  const development = await import("../branding");

  expect(development.APP_DISPLAY_NAME).toBe("Lazurio Chat (Dev)");
});

it("keeps the fallback stage label for preview primary server versions", () => {
  expect(
    resolveServerBackedAppStageLabel({
      primaryServerVersion: "0.1.14-preview.20261207.1",
      fallbackStageLabel: "Latest",
    }),
  ).toBe("Latest");
  expect(
    resolveServerBackedAppDisplayName({
      baseName: "Lazurio Chat",
      fallbackDisplayName: "Lazurio Chat",
      fallbackStageLabel: "Latest",
      primaryServerVersion: "0.1.14-preview.20261207.1",
    }),
  ).toBe("Lazurio Chat");
});
