// Lazurio overlay: in Buddy's window, a link to another thread of his Environment opens that
// thread in Chat, in a new tab; the window itself shows only Buddy's thread. Buddy's own thread
// stays in the window, and a folder link still opens the file panel.
import { expect } from "e2e";

import { startBuddyStack } from "./buddy-stack.ts";
import { test, WEB } from "./t3.ts";

test(
  "a link to another thread in Buddy's window opens it in Chat, in a new tab",
  WEB,
  async ({ app, screen, browser }) => {
    const stack = await startBuddyStack({ name: "buddy-thread-link" });
    try {
      const target = await stack.state.state.thread({
        project: stack.folder,
        title: "Target thread",
        messages: ["Start"],
      });

      await app.open(await stack.pairingUrl(stack.buddyOrigin));
      await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 60_000 });
      await expect(screen.getByRole("textbox")).toBeVisible({ timeout: 60_000 });
      const buddyPath = await browser.evaluate(() => location.pathname);
      const [environmentId, buddysThread] = buddyPath.split("/").filter((part) => part !== "");

      // The person's message carries the links as Buddy writes them; it draws as his reply does.
      await screen
        .getByRole("textbox")
        .fill(
          [
            `[Target](t3-thread://v2/${environmentId}/${target.threadId})`,
            `[Buddy](t3-thread://v2/${environmentId}/${buddysThread})`,
            `[Folder](${stack.folder})`,
          ].join(" "),
        );
      await browser.keyboard.press("Enter");
      await expect(screen.getByRole("link", /Target thread/)).toBeVisible({ timeout: 30_000 });
      // The browser opens the tab; the page also notes each request, so the scenario reads where.
      await browser.evaluate(() => {
        const opened: Array<string> = [];
        (window as unknown as { opened: Array<string> }).opened = opened;
        const open = window.open.bind(window);
        window.open = ((url?: string | URL, target?: string, features?: string) => {
          opened.push(`${String(url)} ${target ?? ""} ${features ?? ""}`.trim());
          return open(url, target, features);
        }) as typeof window.open;
        return true;
      });
      const opened = () =>
        browser.evaluate(() => (window as unknown as { opened: Array<string> }).opened);

      await screen.getByRole("link", /Target thread/).tap();
      await app.screenshot("after-target-tap");
      await expect
        .poll(opened, { timeout: 10_000 })
        .toEqual([
          `${stack.chatOrigin}/${environmentId}/${encodeURIComponent(target.threadId)} _blank noopener,noreferrer`,
        ]);
      await expect(browser).toHaveURL(new RegExp(`${buddyPath}$`));

      await screen.getByRole("link", "Thread, Buddy").tap();
      await expect(browser).toHaveURL(new RegExp(`${buddyPath}$`));
      expect(await opened()).toHaveLength(1);

      // A folder link draws as a chip named after the folder.
      await screen.getByRole("link", "Lazurio").tap();
      await expect(screen.getByRole("region", "Workspace panel: Lazurio")).toBeVisible({
        timeout: 10_000,
      });

      await app.open(await stack.pairingUrl(stack.chatOrigin));
      await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 60_000 });
      await app.open(`${stack.chatOrigin}/${environmentId}/${target.threadId}`);
      await expect(screen.getByText("Target thread").first()).toBeVisible({ timeout: 30_000 });
      await app.screenshot("target-in-chat");
    } finally {
      await stack.stop();
    }
  },
);
