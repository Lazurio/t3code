import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { ComposerSurface, composerMainSurfaceClassName } from "../components/chat/ComposerSurface";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { BuddySurfaceLayout } from "./BuddySurface";

vi.mock(import("./useBuddyFrame"), async (original) => ({
  ...(await original()),
  useBuddyFrame: () => ({
    framed: false,
    context: null,
    layout: "panel" as const,
    shown: null,
    mode: null,
    requestLayout: () => {},
  }),
}));

const DAY_PANE_KEY = "lazurio:buddy-day-pane:v1";

/** The person's day-pane choice as the test found it: none. */
function forgetChoice() {
  localStorage.removeItem(DAY_PANE_KEY);
  return { [Symbol.dispose]: () => localStorage.removeItem(DAY_PANE_KEY) };
}

const layout = () => (
  <BuddySurfaceLayout>
    <p>Conversation</p>
  </BuddySurfaceLayout>
);

const dayPane = () => document.querySelector('[data-lazurio-buddy-surface] nav[aria-label="Days"]');

describe("the day pane in Buddy's window", () => {
  it("hides and shows from the header, and keeps the person's choice", async () => {
    using _choice = forgetChoice();
    await page.viewport(1280, 800);
    {
      await using screen = await render(layout());
      expect(dayPane()).not.toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Hide days" }));
      await vi.waitFor(() => expect(dayPane()).toBeNull());
      await expect.element(screen.getByRole("button", { name: "Show days" })).toBeVisible();
    }
    {
      await using screen = await render(layout());
      expect(dayPane()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Show days" }));
      await vi.waitFor(() => expect(dayPane()).not.toBeNull());
    }
  });

  it("starts hidden in a window narrower than three columns need, and opens on a tap", async () => {
    using _choice = forgetChoice();
    await page.viewport(900, 800);
    await using screen = await render(layout());
    expect(dayPane()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show days" }));
    await vi.waitFor(() => expect(dayPane()).not.toBeNull());
  });
});

describe("T3's routes in Buddy's window", () => {
  it("renders the settings nav, whose menu buttons read the sidebar context (#311)", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(
      <BuddySurfaceLayout>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton>Automations</SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </BuddySurfaceLayout>,
    );
    await expect.element(screen.getByRole("button", { name: "Automations" })).toBeVisible();
  });
});

describe("Buddy's window appearance", () => {
  it.each([390, 1280])(
    "keeps the clean header, message cards and the composer usable at %ipx",
    async (width) => {
      await page.viewport(width, 844);
      const conversation = (multiline: boolean) => (
        <BuddySurfaceLayout>
          <div className="flex min-w-0 flex-col" data-thread-conversation>
            <div data-message-role="assistant">
              <div data-assistant-citation-source>{"dlouhá".repeat(90)}</div>
            </div>
            <ComposerSurface.Shell>
              <ComposerSurface.Host>
                <div
                  className={composerMainSurfaceClassName()}
                  data-chat-composer-main-surface="true"
                  data-composer-multiline={multiline || undefined}
                >
                  <label>
                    Message Buddy
                    <textarea defaultValue={multiline ? "A\nB" : ""} />
                  </label>
                </div>
              </ComposerSurface.Host>
            </ComposerSurface.Shell>
          </div>
        </BuddySurfaceLayout>
      );
      await using screen = await render(conversation(false));
      const header = document.querySelector("[data-buddy-window-header]")!;
      const body = document.querySelector("[data-thread-conversation]")!;
      const card = body.querySelector("[data-assistant-citation-source]")!;
      const composer = body.querySelector('[data-slot="composer-host"]')!;
      expect(header.querySelector("img")).toBeNull();
      expect(getComputedStyle(body).backgroundImage).toContain("linear-gradient");
      expect(Math.round(card.getBoundingClientRect().width)).toBeLessThanOrEqual(width);
      expect(getComputedStyle(card).overflowWrap).toBe("anywhere");
      const cardRadius = parseFloat(getComputedStyle(card).borderTopLeftRadius);
      expect(cardRadius).toBeGreaterThan(0);
      expect(cardRadius).toBeLessThanOrEqual(20);
      expect(parseFloat(getComputedStyle(composer).borderTopLeftRadius)).toBe(cardRadius);
      await screen.rerender(conversation(true));
      expect(parseFloat(getComputedStyle(composer).borderTopLeftRadius)).toBe(cardRadius);
      await expect.element(screen.getByRole("textbox", { name: "Message Buddy" })).toBeVisible();
    },
  );
});
