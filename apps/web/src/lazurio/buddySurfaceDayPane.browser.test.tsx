import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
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
