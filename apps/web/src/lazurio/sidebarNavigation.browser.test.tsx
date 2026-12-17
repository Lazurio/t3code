import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("starts one draft above the tools and keeps the page Environment visible after collapse", async () => {
  const thread = threadWithHistory("sample", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  await page.viewport(1280, 800);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const sidebar = screen.getByRole("navigation", { name: "Threads" });
  const search = sidebar.getByRole("combobox", { name: "Search threads" });
  await expect.element(search).toBeVisible();
  await expect.element(sidebar.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect.element(sidebar.getByText(thread.title).first()).toBeVisible();
  const start = sidebar.getByRole("button", { name: /^(New chat|New thread)$/ });
  await expect.element(start).toHaveLength(1);
  const tools = ["Apps", "Files", "Automations", "Connections"].map((name) =>
    sidebar.getByRole("button", { name, exact: true }),
  );
  expect(tools.map((tool) => tool.query()?.textContent)).toEqual([
    "Apps",
    "Files",
    "Automations",
    "Connections",
  ]);
  const profile = sidebar.getByRole("button", { name: "Profile" });
  await expect.element(profile).toBeVisible();
  const rows = [start, ...tools, search, sidebar.getByText(thread.title).first(), profile];
  const positions = rows.map((row) => row.element().getBoundingClientRect().top);
  expect(positions).toEqual(positions.toSorted((a, b) => a - b));
  using navigate = vi.spyOn(router, "navigate");
  await start.click();
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  expect(navigate.mock.calls.filter(([target]) => target.to === "/draft/$draftId")).toHaveLength(1);
  await screen.getByRole("button", { name: "Toggle main sidebar" }).click();
  await expect.element(screen.getByText("Sample environment")).toBeVisible();
});
