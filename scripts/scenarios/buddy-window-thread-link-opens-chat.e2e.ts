// Lazurio overlay: in Buddy's window, a link to another thread of his Environment opens that
// thread in Chat, in a new tab; the window itself shows only Buddy's thread. Buddy's own thread
// stays in the window, and a folder link still opens the file panel.
import { expect } from "e2e";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { startBuddyStack } from "./buddy-stack.ts";
import { runPromise, test, WEB } from "./t3.ts";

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

      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(`${stack.folder}/notes.md`, "# Notes\n"),
        ),
      );
      // Chat signed in first, so the tab the window opens there shows the thread.
      await app.open(await stack.pairingUrl(stack.chatOrigin));
      await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 60_000 });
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
            `[Notes](${stack.folder}/notes.md)`,
          ].join(" "),
        );
      await browser.keyboard.press("Enter");
      await expect(screen.getByRole("link", /Target thread/)).toBeVisible({ timeout: 30_000 });

      // e2e follows only the tab it opened, but routes and init scripts cover every tab: a page on
      // Chat's origin reports once it shows the target thread, and the route notes from where.
      const shown: Array<string> = [];
      await browser.route(/\/__scenario\/shown\?/, async (route) => {
        shown.push(new URL(route.request.url).searchParams.get("at") ?? "");
        await route.fulfill({ status: 204 });
      });
      // Source text: it runs in each page, not in this test's runtime.
      await browser.addInitScript(`(() => {
        if (location.origin !== ${JSON.stringify(stack.chatOrigin)}) return;
        const timer = setInterval(() => {
          if (!document.body || !document.body.innerText.includes("Target thread")) return;
          clearInterval(timer);
          void fetch("/__scenario/shown?at=" + encodeURIComponent(location.href));
        }, 200);
      })();`);

      await screen.getByRole("link", /Target thread/).tap();
      await app.screenshot("after-target-tap");
      // The tab the tap opened is Chat's, at the thread, and shows it.
      await expect
        .poll(() => shown, { timeout: 30_000 })
        .toEqual([`${stack.chatOrigin}/${environmentId}/${encodeURIComponent(target.threadId)}`]);
      // Buddy's window stays on Buddy's thread.
      await expect(browser).toHaveURL(new RegExp(`${buddyPath}$`));

      await screen.getByRole("link", "Thread, Buddy").tap();
      await expect(browser).toHaveURL(new RegExp(`${buddyPath}$`));
      expect(shown).toHaveLength(1);

      // A folder link draws as a chip named after the folder.
      await screen.getByRole("link", "Lazurio").tap();
      await expect(screen.getByRole("region", "Workspace panel: Lazurio")).toBeVisible({
        timeout: 10_000,
      });
      await app.screenshot("folder-panel");
      // A file link opens the file in the same panel.
      await screen.getByRole("link", "notes.md").tap();
      await expect(screen.getByRole("region", "Workspace panel: notes.md")).toBeVisible({
        timeout: 10_000,
      });
      await app.screenshot("file-panel");
    } finally {
      await stack.stop();
    }
  },
);
