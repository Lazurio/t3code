import { EnvironmentId, UsageLimitSourceId, type UnifiedSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

const state = vi.hoisted(() => ({
  updateSettings: vi.fn(),
}));

vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ secretProviders: {} })) as never,
  useUpdateEnvironmentSettings: () => state.updateSettings,
}));

vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

import { UsageProviderSettings } from "../components/settings/UsageProviderSettings";

const environmentId = EnvironmentId.make("env-1");

describe("UsageProviderSettings (HTTP-only)", () => {
  it("renders only HTTP quota source controls, saves HTTP sources, and fits desktop and mobile viewports", async () => {
    state.updateSettings.mockReset();
    const longUrl =
      "https://quota-monitoring-service-eu-central-production.example.invalid/v1/workspaces/organization-long-slug/usage";
    const sources: UnifiedSettings["usageLimitSources"] = {
      [UsageLimitSourceId.make("http-existing")]: {
        kind: "http",
        label: "Workspace Quota Feed With Very Long UnbrokenIdentifierSegmentForWrappingCheck",
        url: longUrl,
        managementKey: "",
        enabled: true,
      },
    };

    for (const [width, height] of [
      [1280, 800],
      [390, 844],
    ] as const) {
      await page.viewport(width, height);
      const rendered = await render(
        <div className="p-4">
          <UsageProviderSettings
            environmentId={environmentId}
            environmentLabel="Work Environment"
            sources={sources}
            readOnly={false}
          />
        </div>,
      );

      expect(rendered.container.textContent).toContain("Add HTTP source");
      expect(rendered.container.textContent).not.toContain("Add hub");
      expect(rendered.container.textContent).toContain("HTTP quota source");
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
        document.documentElement.clientWidth,
      );

      if (width === 1280) {
        const addButton = Array.from(rendered.container.querySelectorAll("button")).find((button) =>
          button.textContent?.includes("Add HTTP source"),
        );
        expect(addButton).toBeTruthy();
        await act(async () => {
          addButton!.click();
        });

        const urlInput = document.querySelector("#usage-source-url") as HTMLInputElement | null;
        expect(urlInput).toBeTruthy();
        expect(document.body.textContent).toContain("Add an HTTP quota source");
        await userEvent.fill(urlInput!, "https://quota.example.test/v1/usage");

        const submitButton = Array.from(document.querySelectorAll("button[type='submit']")).find(
          (button) => button.textContent?.includes("Add source"),
        ) as HTMLButtonElement | undefined;
        expect(submitButton).toBeTruthy();
        expect(submitButton!.disabled).toBe(false);
        await act(async () => {
          submitButton!.click();
        });

        expect(state.updateSettings).toHaveBeenCalledTimes(1);
        const patch = state.updateSettings.mock.calls[0]?.[0] as {
          readonly usageLimitSources?: Record<
            string,
            { readonly kind?: string; readonly url?: string }
          >;
        };
        const savedEntries = Object.values(patch.usageLimitSources ?? {});
        expect(savedEntries).toEqual([
          expect.objectContaining({
            kind: "http",
            url: "https://quota.example.test/v1/usage",
            enabled: true,
          }),
        ]);
      }

      await rendered.unmount();
    }
  });
});
