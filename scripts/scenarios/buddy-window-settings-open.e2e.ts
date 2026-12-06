// Lazurio overlay: Automations settings open in Buddy's window. Every /settings/* route
// renders the settings nav, whose menu buttons read the sidebar context the window lacked.
import { expect } from "e2e";

import { startBuddyStack } from "./buddy-stack.ts";
import { test, WEB } from "./t3.ts";

test("Automations settings open in Buddy's window", WEB, async ({ app, screen, browser }) => {
  const stack = await startBuddyStack({ name: "buddy-settings" });
  try {
    await app.open(await stack.pairingUrl(stack.buddyOrigin));
    await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 60_000 });
    await expect(screen.getByRole("textbox")).toBeVisible({ timeout: 60_000 });

    await app.open(`${stack.buddyOrigin}/settings/scheduled-tasks`);
    // The page settles on either the error screen or the settings.
    await expect(
      screen.getByText(/must be used within a SidebarProvider|Scheduled tasks/).first(),
    ).toBeVisible({ timeout: 60_000 });
    await app.screenshot("automations-in-buddy-window");
    await expect(screen.getByText(/must be used within a SidebarProvider/)).toHaveCount(0);
  } finally {
    await stack.stop();
  }
});
