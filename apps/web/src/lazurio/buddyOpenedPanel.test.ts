import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { useRightPanelStore } from "../rightPanelStore";
import { buddyOpenedPanelKey } from "./buddyOpenedPanel";
import { buddyWholeWindowForPanel } from "./buddySurfaceFrame";

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-buddy"));

describe("Buddy's small window and an opened file or folder", () => {
  it("asks for full screen on every open, also of the workspace root and a repeated tap", () => {
    useRightPanelStore.setState({
      byThreadKey: {},
      threadPanelVisibilityByThreadKey: {},
      userActionRevisionByThreadKey: {},
      closeRevisionByThreadKey: {},
    });
    const store = useRightPanelStore;
    const key = () => buddyOpenedPanelKey(store.getState(), ref);
    expect(key()).toBeNull();
    // The frame of a small window on an older host, which never says its size.
    const asked: string[] = [];
    let layout: "panel" | "fullscreen" = "panel";
    const frame = {
      hostOrigin: "https://launchpad.example-person.lazurio.io",
      mode: () => null,
      layout: () => layout,
      requestLayout: (to: "panel" | "fullscreen" | "closed") => {
        asked.push(to);
        if (to !== "closed") layout = to;
      },
    };
    const seen: Array<string | null> = [];
    const open = (path: string) => {
      store.getState().openFile(ref, path);
      const now = key();
      // As the hook in ChatView does: a new key asks, the same key does not.
      if (now !== null && !seen.includes(now)) {
        layout = "panel";
        buddyWholeWindowForPanel(frame);
      }
      seen.push(now);
    };
    open(".");
    open(".");
    open("Buddy/archiv");
    open("Buddy/archiv");
    expect(new Set(seen).size).toBe(4);
    expect(asked).toEqual(["fullscreen", "fullscreen", "fullscreen", "fullscreen"]);
    // A closed panel shows nothing to go to full screen for.
    store.getState().close(ref);
    expect(key()).toBeNull();
  });
});
