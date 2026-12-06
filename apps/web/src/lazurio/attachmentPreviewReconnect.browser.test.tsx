import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { act, render, type Screen } from "../../test/render";

const { refresh, reconnected, assetUrlState } = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<string | null>>(),
  // A reconnect gives the hook a new refresh function for the same file.
  reconnected: {
    refresh: null as (() => Promise<string | null>) | null,
    makeRefresh: null as (() => () => Promise<string | null>) | null,
  },
  assetUrlState: vi.fn<() => import("~/assets/assetUrls").AssetUrlState>(),
}));

vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => reconnected.makeRefresh?.() ?? reconnected.refresh ?? refresh,
  useAssetUrlState: assetUrlState,
}));

import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";

describe("attachment HTML preview recovery on reconnect", () => {
  const originalUrl = "data:text/html;charset=utf-8,%3Cp%3Eoriginal%3C%2Fp%3E";
  const renewedUrl = "data:text/html;charset=utf-8,%3Cp%3Erenewed%3C%2Fp%3E";

  function setup() {
    refresh.mockReset().mockResolvedValueOnce(originalUrl).mockResolvedValue(renewedUrl);
    assetUrlState.mockReset().mockReturnValue({ status: "ready" });
    reconnected.refresh = null;
    reconnected.makeRefresh = null;
  }

  const openRemote = () =>
    render(
      <AttachmentFilePreview
        name="document.html"
        mimeType="text/html"
        sizeBytes={100}
        asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "html" }}
      />,
    );

  const alert = (screen: Screen) => screen.container.querySelector('[role="alert"]');

  it("keeps the open page and does not re-authorize the same file on a reconnect", async () => {
    setup();
    await using screen = await openRemote();
    await vi.waitFor(() =>
      expect(screen.container.querySelector("iframe")?.getAttribute("src")).toBe(originalUrl),
    );
    const frame = screen.container.querySelector("iframe");
    const next = vi.fn(async () => renewedUrl);
    reconnected.refresh = next;
    await screen.rerender(
      <AttachmentFilePreview
        name="document.html"
        mimeType="text/html"
        sizeBytes={100}
        asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "html" }}
      />,
    );
    expect(next).not.toHaveBeenCalled();
    expect(screen.container.querySelector("iframe")).toBe(frame);
    expect(frame?.getAttribute("src")).toBe(originalUrl);
    expect(alert(screen)).toBeNull();
  });

  it("authorizes once when the refresh function changes on every render", async () => {
    setup();
    let calls = 0;
    refresh.mockReset().mockImplementation(async () => {
      calls += 1;
      return originalUrl;
    });
    reconnected.makeRefresh = () => () => refresh();
    await using screen = await openRemote();
    await vi.waitFor(() =>
      expect(screen.container.querySelector("iframe")?.getAttribute("src")).toBe(originalUrl),
    );
    for (let i = 0; i < 3; i++)
      await screen.rerender(
        <AttachmentFilePreview
          name="document.html"
          mimeType="text/html"
          sizeBytes={100}
          asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "html" }}
        />,
      );
    expect(calls).toBe(1);
  });

  it("settles a failed authorization until retry, even when the refresh function changes", async () => {
    setup();
    let calls = 0;
    refresh.mockReset().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error("offline");
      return originalUrl;
    });
    reconnected.makeRefresh = () => () => refresh();
    await using screen = await openRemote();
    await vi.waitFor(() => expect(alert(screen)?.textContent).toContain("offline"));
    for (let i = 0; i < 3; i++)
      await screen.rerender(
        <AttachmentFilePreview
          name="document.html"
          mimeType="text/html"
          sizeBytes={100}
          asset={{ environmentId: EnvironmentId.make("test-environment"), attachmentId: "html" }}
        />,
      );
    expect(calls).toBe(1);
    expect(alert(screen)?.textContent).toContain("offline");
    await act(() => alert(screen)!.querySelector<HTMLButtonElement>("button")!.click());
    await vi.waitFor(() =>
      expect(screen.container.querySelector("iframe")?.getAttribute("src")).toBe(originalUrl),
    );
    expect(calls).toBe(2);
  });
});
