import { expect, it, vi } from "vite-plus/test";
import { cdp, page, server, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { Button } from "~/components/ui/button";
import { SidebarProvider } from "~/components/ui/sidebar";
import { render } from "../../test/render";
import { SidebarThreadHeader } from "~/components/sidebar/SidebarThreadHeader";
import { SidebarNavigation } from "./sidebarNavigation";

const tools = ["Apps", "Files", "Automations", "Integrations"];
const control = (label: string) => (
  <Button variant="ghost" size="sm-touch" className="w-full justify-start pointer-coarse:min-h-11">
    {label}
  </Button>
);
const shell = {
  apps: control("Apps"),
  files: control("Files"),
  automations: control("Automations"),
  integrations: control("Integrations"),
  profile: control("Profile"),
};

function header(optional: boolean, disabled = false, onNewThread = vi.fn()) {
  const row = (
    <SidebarThreadHeader
      hasProjects={!disabled}
      projectScope={<button type="button">Projects</button>}
      onNewThread={onNewThread}
      newThreadDisabled={disabled}
      newThreadShortcutLabel="Ctrl+N"
      newThreadInProjectShortcutLabel="Ctrl+Shift+N"
      showNewThreadInProjectHint
      searchInputRef={{ current: null }}
      searchQuery=""
      onSearchQueryChange={vi.fn()}
      onSearchKeyDown={vi.fn()}
      isSearching={false}
      searchResultCount={0}
      activeSearchResultIndex={0}
      onClearSearch={vi.fn()}
    />
  );
  return (
    <SidebarProvider>
      <SharedTooltipProvider>
        <input aria-label="Before" readOnly />
        <div style={{ width: 256 }}>
          {optional ? <SidebarNavigation value={shell}>{row}</SidebarNavigation> : row}
        </div>
        <input aria-label="After" readOnly />
      </SharedTooltipProvider>
    </SidebarProvider>
  );
}

it.each([false, true])(
  "follows the header in both directions with shell slots %s",
  async (optional) => {
    await using screen = await render(header(optional));
    const order = optional
      ? ["New chat", ...tools, "Search threads", "Projects"]
      : ["Search threads", "Projects", "New thread"];
    async function traverse(from: string, key: string) {
      await screen.getByRole("textbox", { name: from }).click();
      const seen = [];
      for (let i = 0; i <= order.length; i++) {
        await userEvent.keyboard(key);
        seen.push(
          document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
        );
      }
      return seen;
    }
    const forward = await traverse("Before", "{Tab}");
    const backward = await traverse("After", "{Shift>}{Tab}{/Shift}");
    expect({ forward, backward }).toEqual({
      forward: [...order, "After"],
      backward: [...order.toReversed(), "Before"],
    });
  },
);

it.each([
  ["en", "New chat", "New thread"],
  ["cs", "Nový chat", "Nové vlákno"],
] as const)(
  "shows the same action name to sighted and screen reader users in %s",
  async (locale, name, original) => {
    const start = vi.fn();
    await using screen = await render(header(false, true, start), { locale });
    const icon = screen.getByRole("button", { name: original, exact: true });
    await expect.element(icon).toBeDisabled();
    (icon.element() as HTMLButtonElement).click();
    await screen.rerender(header(true, true, start));
    const button = screen.getByRole("button", { name, exact: true });
    await expect.element(button.getByText(name, { exact: true })).toBeVisible();
    await expect.element(button).toBeDisabled();
    (button.element() as HTMLButtonElement).click();
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByText("Projects").query()).toBeNull();
    await expect.element(screen.getByText("Integrations")).toBeVisible();

    await screen.rerender(header(true, false, start));
    await screen.getByRole("textbox", { name: "Before" }).click();
    await userEvent.keyboard("{Tab}");
    await expect.element(button).toHaveFocus();
    await expect.element(page.getByText(name + " (Ctrl+N)", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/Shift.*\(Ctrl\+Shift\+N\)/)).toBeVisible();
    await userEvent.click(button, { modifiers: ["Shift"] });
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shiftKey: true }));
  },
);

it("keeps navigation row edges clickable across the small-screen breakpoint", async () => {
  const coarse = matchMedia("(pointer: coarse)");
  const client = server.browser === "chromium" && !coarse.matches ? cdp() : null;
  const viewport = [window.innerWidth, window.innerHeight] as const;
  try {
    await client?.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    if (client) expect(coarse.matches).toBe(true);
    const start = vi.fn();
    await using screen = await render(header(true, false, start));
    for (const width of [639, 640]) {
      await page.viewport(width, 844);
      for (const name of ["New chat", ...tools]) {
        const button = screen.getByRole("button", { name, exact: true }).element();
        const box = button.getBoundingClientRect();
        const x = box.left + box.width / 2;
        expect(document.elementFromPoint(x, box.top + 4)?.closest("button")).toBe(button);
        const bottom = document.elementFromPoint(x, box.bottom - 4)?.closest("button");
        expect(bottom, `${width}px, bottom of ${name}`).toBe(button);
        if (coarse.matches) expect.soft(box.height).toBeGreaterThanOrEqual(44);
        bottom?.click();
      }
    }
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    await client?.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await page.viewport(...viewport);
    if (client) expect(coarse.matches).toBe(false);
  }
});
