// Lazurio overlay: Buddy's threads are kept from archiving and deletion, but a side chat started
// from one is its person's own aside, so it deletes from its pane like any other side chat.
import { expect } from "e2e";

import { startBuddyStack } from "./buddy-stack.ts";
import { environmentId, runPromise, test, WEB } from "./t3.ts";

test(
  "a side chat of Buddy's thread deletes from its pane",
  WEB,
  async ({ app, screen, browser }) => {
    const stack = await startBuddyStack({ name: "buddy-side-chat" });
    try {
      const buddys = await stack.state.state.thread({
        project: stack.buddyFolder,
        title: "Buddy",
        messages: ["Start"],
      });
      await app.open(await stack.pairingUrl(stack.chatOrigin));
      await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 60_000 });
      const environment = await runPromise(environmentId(stack.chatOrigin));
      await app.open(`${stack.chatOrigin}/${environment}/${buddys.threadId}`);
      await expect(screen.getByRole("textbox")).toBeVisible({ timeout: 60_000 });

      await screen.getByRole("textbox").fill("/side What does this thread hold?");
      await browser.keyboard.press("Enter");
      const deleteButton = screen.getByRole("button", "Delete side chat");
      await expect(deleteButton).toBeVisible({ timeout: 60_000 });
      await app.screenshot("side-chat-open");

      await deleteButton.tap();
      await screen.getByRole("button", "Confirm").tap();
      await expect(deleteButton).toHaveCount(0, { timeout: 30_000 });
      await app.screenshot("side-chat-deleted");
      await expect(screen.getByText("Could not delete the side chat")).toHaveCount(0);
    } finally {
      await stack.stop();
    }
  },
);
