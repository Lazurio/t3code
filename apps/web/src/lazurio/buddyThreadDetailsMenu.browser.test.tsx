import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ThreadDetailsItemsMenuItems } from "~/components/chat/ThreadDetailsItemsMenu";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { render } from "../../test/render";

// The thread details' menu (right click on the card, and Settings): Buddy's window offers none of
// the developer rows it never shows; Chat offers them all and they still switch their rows.
const surface = vi.hoisted(() => ({ buddy: true }));
vi.mock(import("./BuddySurface"), async (original) => ({
  ...(await original()),
  // Buddy's own Environment is "buddy"; a thread of another one is never Buddy's.
  useBuddySurfaceMode: ((environmentId?: string) =>
    surface.buddy && (environmentId === undefined || environmentId === "buddy")) as never,
}));

async function openMenu(environmentId?: string) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS });
  const screen = await render(
    <Menu>
      <MenuTrigger>Details</MenuTrigger>
      <MenuPopup>
        <ThreadDetailsItemsMenuItems {...(environmentId ? { environmentId } : {})} />
      </MenuPopup>
    </Menu>,
  );
  await userEvent.click(page.getByRole("button", { name: "Details" }));
  await expect.element(page.getByRole("menuitemcheckbox", { name: "Side chats" })).toBeVisible();
  return screen;
}

const developerRows = ["Environment and worktree", "Open in editor", "Project scripts"];

describe("the thread details' menu", () => {
  it("offers no developer row in Buddy's window", async () => {
    surface.buddy = true;
    await using _screen = await openMenu("buddy");
    for (const name of developerRows)
      expect(page.getByRole("menuitemcheckbox", { name }).query()).toBeNull();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "Branch and pull request" }))
      .toBeChecked();
  });

  it("offers every row in Chat, and a developer row still switches", async () => {
    surface.buddy = false;
    await using _screen = await openMenu();
    for (const name of developerRows)
      await expect.element(page.getByRole("menuitemcheckbox", { name })).toBeChecked();
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Open in editor" }));
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "Open in editor" }))
      .not.toBeChecked();
  });

  it("offers every row for a thread of another Environment in Buddy's window", async () => {
    surface.buddy = true;
    await using _screen = await openMenu("other");
    for (const name of developerRows)
      await expect.element(page.getByRole("menuitemcheckbox", { name })).toBeChecked();
  });
});
