import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { environmentCatalog } from "~/connection/catalog";

import { render } from "../../test/render";

import {
  clearAllClockSkewRefusals,
  LAZURIO_CLOCK_SKEW_COPY,
  makeLazurioHostedFetch,
} from "./clockSkew";
import { makeHostSocketConstructor } from "./hostSocket";
import { LazurioClockSkewCard, LazurioClockSkewHost } from "./LazurioClockSkewCard";
import type { LazurioHostSocketCallbacks } from "./remoteDesktopBridge";

function scopedClockSkew(): Disposable {
  clearAllClockSkewRefusals();
  return { [Symbol.dispose]: () => clearAllClockSkewRefusals() };
}

describe("LazurioClockSkewCard (browser)", () => {
  it("renders nothing initially or on non-clock-skew errors", async () => {
    using _cleanup = scopedClockSkew();
    const onRetry = vi.fn();
    await using screen = await render(
      <div data-testid="slot">
        <LazurioClockSkewCard hostLocale="cs-CZ" onRetry={onRetry} />
      </div>,
    );

    await expect.element(screen.getByTestId("slot")).toBeEmptyDOMElement();

    const hostedFetch = makeLazurioHostedFetch(
      async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    );
    await hostedFetch("lazurio-app://env-01.env/.well-known/t3/environment");
    await expect.element(screen.getByTestId("slot")).toBeEmptyDOMElement();
  });

  it("shows Czech card on HTTP 401 clock-skew and clicking Zkusit znovu reopens the connection", async () => {
    using _cleanup = scopedClockSkew();
    const onRetry = vi.fn();
    await using screen = await render(
      <LazurioClockSkewCard hostLocale="cs-CZ" onRetry={onRetry} />,
    );

    const hostedFetch = makeLazurioHostedFetch(
      async () =>
        new Response(
          JSON.stringify({
            error: "clock-skew",
            message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
            retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );
    await hostedFetch("lazurio-app://env-cz.env/.well-known/t3/environment");

    const card = screen.getByRole("alert");
    await expect.element(card).toBeVisible();
    await expect.element(screen.getByText(LAZURIO_CLOCK_SKEW_COPY.cs.message)).toBeVisible();

    const retryButton = screen.getByRole("button", { name: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel });
    await expect.element(retryButton).toBeVisible();

    // Verify clean layout without horizontal overflow at 390 px (narrow) and 1280 px (desktop).
    for (const width of [390, 1280]) {
      await page.viewport(width, 720);
      const rect = card.element().getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(width);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    }

    await retryButton.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith("env-cz");
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  });

  it("shows English card on WS 4401 clock-skew with Try again fallback and clears on socket open", async () => {
    using _cleanup = scopedClockSkew();
    let callbacks: LazurioHostSocketCallbacks | undefined;
    const ctor = makeHostSocketConstructor(() => (_request, cb) => {
      callbacks = cb;
      return { send: () => {}, close: () => {} };
    });

    const onRetry = vi.fn();
    await using screen = await render(
      <LazurioClockSkewCard hostLocale="en-US" onRetry={onRetry} />,
    );

    ctor("lazurio-app://env-en.env/ws");
    callbacks?.onError(LAZURIO_CLOCK_SKEW_COPY.en.message);
    callbacks?.onClose({ code: 4401, reason: "clock-skew", wasClean: false });

    const card = screen.getByRole("alert");
    await expect.element(card).toBeVisible();
    await expect.element(screen.getByText(LAZURIO_CLOCK_SKEW_COPY.en.message)).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: LAZURIO_CLOCK_SKEW_COPY.en.retryLabel }))
      .toBeVisible();

    // Once a subsequent socket opens cleanly, the card disappears without requiring another click.
    ctor("lazurio-app://env-en.env/ws");
    callbacks?.onOpen();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  });

  it("wires LazurioClockSkewHost Retry button directly to environmentCatalog.retryNow", async () => {
    using _cleanup = scopedClockSkew();
    const registry = AtomRegistry.make();
    const retrySpy = vi.spyOn(environmentCatalog.retryNow, "run").mockReturnValue(Effect.void);
    using _hostResources: Disposable = {
      [Symbol.dispose]() {
        retrySpy.mockRestore();
        registry.dispose();
      },
    };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LazurioClockSkewHost />
      </RegistryContext.Provider>,
    );

    const hostedFetch = makeLazurioHostedFetch(
      async () =>
        new Response(
          JSON.stringify({
            error: "clock-skew",
            message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
            retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );
    await hostedFetch("lazurio-app://env-host.env/.well-known/t3/environment");

    const retryButton = screen.getByRole("button", { name: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel });
    await expect.element(retryButton).toBeVisible();

    await retryButton.click();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(retrySpy).toHaveBeenCalledWith(registry, EnvironmentId.make("env-host"));
    });
  });
});
