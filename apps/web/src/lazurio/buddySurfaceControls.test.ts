import { describe, expect, it } from "vite-plus/test";

import {
  buddyThreadDetailsItems,
  buddyThreadDetailsVisibility,
  chatThreadLinkUrl,
  isBuddyWindowOrigin,
  leadsToBuddysThread,
  opensLink,
  withoutUnusedShortcuts,
} from "./buddySurfaceControls";

describe("Buddy's window on the shared server", () => {
  it("is the page whose origin the server names for it, and nothing else", () => {
    const config = { lazurioBuddyOrigin: "https://buddy.example.test" };
    expect(isBuddyWindowOrigin(config, "https://buddy.example.test")).toBe(true);
    expect(isBuddyWindowOrigin(config, "https://t3code.example.test")).toBe(false);
    expect(isBuddyWindowOrigin({}, "https://buddy.example.test")).toBe(false);
    expect(isBuddyWindowOrigin(null, "https://buddy.example.test")).toBe(false);
  });
});

describe("a link to a thread in Buddy's window", () => {
  const here = {
    pageOrigin: "https://buddy.example.test",
    chatOrigin: "https://t3code.example.test",
    environmentId: "env-1",
    buddysThreadId: "mcp:buddy",
  };
  it("opens another thread of his Environment in Chat, where this window would lead it back", () => {
    expect(chatThreadLinkUrl("/env-1/thread-2", here)).toBe(
      "https://t3code.example.test/env-1/thread-2",
    );
    expect(chatThreadLinkUrl("/threads/env-1/mcp%3Alaunch%3Aabc", here)).toBe(
      "https://t3code.example.test/env-1/mcp%3Alaunch%3Aabc",
    );
    expect(chatThreadLinkUrl("https://buddy.example.test/env-1/thread-2", here)).toBe(
      "https://t3code.example.test/env-1/thread-2",
    );
  });
  it("leaves Buddy's own thread, another Environment, a file and any other link alone", () => {
    expect(chatThreadLinkUrl("/env-1/mcp%3Abuddy", here)).toBeNull();
    expect(chatThreadLinkUrl("/env-2/thread-2", here)).toBeNull();
    expect(chatThreadLinkUrl("/home/bob/Buddy/archiv/", here)).toBeNull();
    expect(chatThreadLinkUrl("/home/bob", here)).toBeNull();
    expect(chatThreadLinkUrl("https://example.test/env-1/thread-2", here)).toBeNull();
    expect(chatThreadLinkUrl("/env-1/thread-2", { ...here, chatOrigin: undefined })).toBeNull();
  });
  it("opens on a primary or a middle click, and leaves the right click to the browser's menu", () => {
    expect(opensLink({ type: "click", button: 0 })).toBe(true);
    expect(opensLink({ type: "auxclick", button: 1 })).toBe(true);
    expect(opensLink({ type: "auxclick", button: 2 })).toBe(false);
    expect(opensLink({ type: "click", button: 2 })).toBe(false);
  });
});

describe("a thread route in Buddy's surface", () => {
  const buddyProjectIds = new Set(["buddy-project"]);
  const route = (over: Partial<Parameters<typeof leadsToBuddysThread>[0]>) =>
    leadsToBuddysThread({
      threadId: "fork",
      buddyThreadId: null,
      projectId: "buddy-project",
      missing: false,
      buddyProjectIds,
      ...over,
    });

  it("keeps a fork or subagent of Buddy's project open on a fresh load, before Buddy's thread is known", () => {
    expect(route({})).toBe(false);
    expect(route({ buddyThreadId: "root" })).toBe(false);
  });

  it("waits for the thread and Buddy's project before it leads anywhere", () => {
    expect(route({ projectId: undefined })).toBe(false);
    expect(route({ projectId: "other", buddyProjectIds: new Set() })).toBe(false);
  });

  it("leads a thread the server confirmed missing to Buddy's, also before any thread exists", () => {
    expect(route({ projectId: undefined, missing: true })).toBe(true);
    expect(route({ projectId: undefined, missing: true, buddyProjectIds: new Set() })).toBe(true);
    // Still loading is not missing: the route waits.
    expect(route({ projectId: undefined, missing: false, buddyProjectIds: new Set() })).toBe(false);
  });

  it("leads another project's thread to Buddy's", () => {
    expect(route({ projectId: "other" })).toBe(true);
    expect(route({ threadId: "buddy", buddyThreadId: "buddy", projectId: "other" })).toBe(false);
  });
});

describe("the chat's shortcuts in Buddy's surface", () => {
  const binding = (command: string) => ({ command, shortcut: { key: "k" } }) as never;
  const input = {
    keybindings: [binding("modelPicker.toggle"), binding("terminal.toggle"), binding("chat.new")],
  } as unknown as Parameters<typeof withoutUnusedShortcuts>[0];
  const commands = (result: ReturnType<typeof withoutUnusedShortcuts>) =>
    result.keybindings.map((entry) => entry.command);

  it("drops the panel shortcuts and keeps the model choice", () => {
    expect(commands(withoutUnusedShortcuts(input))).toEqual(["modelPicker.toggle", "chat.new"]);
  });
});

describe("buddyThreadDetailsVisibility", () => {
  const visible = { environment: true, openIn: true, scripts: true, branch: true, usage: false };

  it("hides Local checkout, Open in and project scripts in Buddy's window, keeps the rest", () => {
    expect(buddyThreadDetailsVisibility(visible, true)).toEqual({
      environment: false,
      openIn: false,
      scripts: false,
      branch: true,
      usage: false,
    });
  });

  it("leaves Chat's thread details as the person set them", () => {
    expect(buddyThreadDetailsVisibility(visible, false)).toBe(visible);
  });
});

describe("buddyThreadDetailsItems", () => {
  const items = [{ id: "environment" }, { id: "openIn" }, { id: "scripts" }, { id: "branch" }];

  it("offers no developer row in Buddy's window", () => {
    expect(buddyThreadDetailsItems(items, true)).toEqual([{ id: "branch" }]);
  });

  it("offers every row in Chat", () => {
    expect(buddyThreadDetailsItems(items, false)).toBe(items);
  });
});
