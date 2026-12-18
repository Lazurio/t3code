import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { Blocks, Folder, Zap, Link, CircleUser, type LucideIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { SidebarNavigation } from "./sidebarNavigation";
import { AppRoot } from "~/AppRoot";
// Load the lazy editor during test collection, as in the sidebar shortcut tests.
import "~/components/ChatView";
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

if (!customElements.get("lazurio-environment")) {
  customElements.define(
    "lazurio-environment",
    class extends HTMLElement {
      connectedCallback() {
        this.textContent = this.hasAttribute("environment")
          ? "Other environment"
          : "Sample environment";
      }
    },
  );
}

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
  await using screen = await render(<AppRoot router={router} />, { router: false, locale: false });
  const sidebar = screen.getByRole("navigation", { name: "Threads" });
  const search = sidebar.getByRole("combobox", { name: "Search threads" });
  await expect.element(search).toBeVisible();
  await expect.element(sidebar.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect.element(sidebar.getByText(thread.title).first()).toBeVisible();
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  const original = sidebar.getByRole("button", { name: "New thread", exact: true });
  await expect.element(original).toHaveLength(1);

  expect(screen.container.querySelector("lazurio-column-head")).not.toBeNull();
  expect(screen.container.querySelector("lazurio-environment")).toBeNull();
  const open = vi.fn();
  const control = (label: string, Icon: LucideIcon) => (
    <Button
      variant="ghost"
      size="sm-touch"
      className="w-full justify-start pointer-coarse:min-h-11"
      onClick={() => open(label)}
    >
      <Icon />
      {label}
    </Button>
  );
  const shell = {
    apps: control("Apps", Blocks),
    files: control("Files", Folder),
    automations: control("Automations", Zap),
    integrations: control("Integrations", Link),
    profile: control("Profile", CircleUser),
  };
  await screen.rerender(
    <SidebarNavigation value={shell}>
      <AppRoot router={router} />
    </SidebarNavigation>,
  );
  const checkEnvironment = () => {
    const tags = screen.container.querySelectorAll("lazurio-environment");
    expect(tags).toHaveLength(1);
    const tag = tags[0]!;
    expect(tag).not.toHaveAttribute("environment");
    expect(tag).toBeVisible();
    expect(tag).toHaveTextContent("Sample environment");
    const box = tag.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    expect(box.width).toBeGreaterThan(0);
  };
  await vi.waitFor(checkEnvironment);
  expect(screen.container.querySelector("lazurio-column-head")).toBeNull();
  const names = ["Apps", "Files", "Automations", "Integrations"];
  const tools = names.map((name) => sidebar.getByRole("button", { name, exact: true }));
  const profile = sidebar.getByRole("button", { name: "Profile" });
  await expect.element(profile).toBeVisible();

  const start = sidebar.getByRole("button", { name: "New chat", exact: true });
  await expect.element(original).not.toBeInTheDocument();
  await expect.element(start).toHaveLength(1);
  await expect.element(sidebar.getByText(thread.title).first()).toBeVisible();
  const rows = [start, ...tools, search, sidebar.getByText(thread.title).first(), profile];
  const positions = rows.map((row) => row.element().getBoundingClientRect().top);
  expect(positions.every((top, index) => index === 0 || top > positions[index - 1]!)).toBe(true);
  for (const tool of [...tools, profile]) await tool.click();
  expect(open.mock.calls.flat()).toEqual([...names, "Profile"]);
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);
  await sidebar.getByRole("combobox", { name: "Projects" }).click();
  await page
    .getByRole("option", { name: /render/ })
    .first()
    .click();
  await expect.element(sidebar.getByRole("combobox", { name: "Projects: render" })).toBeVisible();
  await userEvent.fill(search, "sample");
  await expect.element(sidebar.getByRole("option")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await search.click();
  await expect.element(search).toHaveFocus();
  await sidebar.getByRole("button", { name: "Recent searches" }).click();
  await page.getByRole("menuitem", { name: "sample", exact: true }).click();
  await expect.element(search).toHaveValue("sample");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  using navigate = vi.spyOn(router, "navigate");
  await start.click();
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  expect(navigate.mock.calls.filter(([target]) => target.to === "/draft/$draftId")).toHaveLength(1);
  await screen.getByRole("button", { name: "Toggle main sidebar" }).click();
  await vi.waitFor(() =>
    expect(sidebar.element().getBoundingClientRect().right).toBeLessThanOrEqual(0),
  );
  await vi.waitFor(checkEnvironment);
  await page.viewport(390, 844);
  await screen.getByRole("button", { name: "Toggle main sidebar" }).click();
  const sheet = page.getByRole("navigation", { name: "Threads" });
  await expect.element(sheet.getByRole("button", { name: "Profile" })).toBeVisible();
  await vi.waitFor(() => expect(sheet.element().getBoundingClientRect().left).toBe(0));
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-sidebar-state="collapsed"]')).not.toBeNull(),
  );
  await vi.waitFor(checkEnvironment);
});
