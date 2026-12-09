import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// Lazurio/t3code#248: Buddy's small window (about 400 px, a phone's width to T3) shows the same
// composer however the person reaches it. On a computer it is the whole composer from the start,
// without a click into it; on a touch screen T3's phone composer stays.
const surface = vi.hoisted(() => ({ buddy: true }));

// The socket is the only fake layer, as in ChatView.browser.test.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Buddy's window: the server names this page's origin as Buddy's (isBuddyWindowOrigin).
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    primaryServerConfigAtom: Atom.make((get) => {
      const config = get(actual.primaryServerConfigAtom);
      return surface.buddy && config !== null
        ? { ...config, lazurioBuddyOrigin: window.location.origin }
        : config;
    }) as never,
  };
});

async function openThread(name: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${name}`] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${name}.`)).toBeVisible();
  // Without the focus in it, as in Buddy's window opened from the launcher, where the host
  // focuses the frame but not the composer.
  // The composer applies a blur on the next animation frame; the checks below assert what holds
  // after it, which no retrying matcher can express for Buddy's window, where nothing changes.
  await act(async () => {
    (page.getByTestId("composer-editor").element() as HTMLElement).blur();
    // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- waits for the composer's own blur frame, then asserts that Buddy's window did not collapse
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  return app;
}

const collapsed = () =>
  document
    .querySelector("[data-chat-composer-mobile-collapsed]")
    ?.getAttribute("data-chat-composer-mobile-collapsed");

/** A touch screen for one test: `(pointer: fine)` no longer matches, until disposed. */
async function touchScreen(): Promise<AsyncDisposable> {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  return {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
}

describe("Buddy's small window's composer (Lazurio/t3code#248)", () => {
  it("is the whole composer on a computer, without a click into it", async () => {
    surface.buddy = true;
    using _environment = installFakeEnvironment([threadWithHistory("thread-buddy-248", 1)]);
    await page.viewport(400, 600);
    await using _app = await openThread("thread-buddy-248");
    expect(collapsed()).toBe("false");
    await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  });

  it("stays T3's phone composer in Chat at the same width", async () => {
    surface.buddy = false;
    using _environment = installFakeEnvironment([threadWithHistory("thread-chat-248", 1)]);
    await page.viewport(400, 600);
    await using _app = await openThread("thread-chat-248");
    expect(collapsed()).toBe("true");
  });

  it("stays T3's phone composer in Buddy's window on a touch screen", async () => {
    surface.buddy = true;
    await using _touch = await touchScreen();
    using _environment = installFakeEnvironment([threadWithHistory("thread-touch-248", 1)]);
    await page.viewport(400, 600);
    await using _app = await openThread("thread-touch-248");
    expect(collapsed()).toBe("true");
  });
});
