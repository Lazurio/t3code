import { afterEach, describe, expect, it, vi } from "vite-plus/test";
// Preload the runtime module graph once at collection, outside the per-test timeout.
import "../lib/runtime";

import {
  clearAllClockSkewRefusals,
  getClockSkewRefusals,
  LAZURIO_CLOCK_SKEW_COPY,
  makeLazurioHostedFetch,
  observeHostedHttpResponse,
  observeHostedSocketClose,
} from "./clockSkew";
import { makeHostSocketConstructor, type LazurioHostWebSocket } from "./hostSocket";
import type { LazurioHostSocketCallbacks } from "./remoteDesktopBridge";

afterEach(() => {
  clearAllClockSkewRefusals();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Lazurio clock-skew refusal detection", { concurrent: false }, () => {
  it("records HTTP 401 clock-skew JSON from hosted environments and clears on 2xx", async () => {
    const url = "lazurio-app://env-01.env/.well-known/t3/environment";
    const hostedFetch = makeLazurioHostedFetch(async () => {
      return new Response(
        JSON.stringify({
          error: "clock-skew",
          message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
          retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    });

    const response = await hostedFetch(url);
    expect(response.status).toBe(401);
    // Caller can still read the response body because observation uses response.clone().
    expect(await response.json()).toEqual({
      error: "clock-skew",
      message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
      retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
    });
    expect(getClockSkewRefusals()).toEqual([
      {
        environmentId: "env-01",
        message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
        retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
      },
    ]);

    // A subsequent 2xx response from the same hosted environment clears the refusal.
    const okFetch = makeLazurioHostedFetch(async () => new Response("{}", { status: 200 }));
    await okFetch(url);
    expect(getClockSkewRefusals()).toEqual([]);
  });

  it("ignores non-clock-skew HTTP errors, non-401 statuses, non-JSON bodies, and non-hosted URLs", async () => {
    const hostedUrl = "lazurio-app://env-01.env/.well-known/t3/environment";
    const cases: Array<readonly [string, Response]> = [
      [hostedUrl, new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })],
      [hostedUrl, new Response(JSON.stringify({ error: "connection-failed" }), { status: 502 })],
      [hostedUrl, new Response(JSON.stringify({ error: "clock-skew" }), { status: 403 })],
      [hostedUrl, new Response(JSON.stringify({ error: "clock-skew" }), { status: 500 })],
      [hostedUrl, new Response("clock-skew", { status: 401 })],
      [
        "https://example.invalid/.well-known/t3/environment",
        new Response(JSON.stringify({ error: "clock-skew" }), { status: 401 }),
      ],
      [
        "lazurio-app://shell/index.html",
        new Response(JSON.stringify({ error: "clock-skew" }), { status: 401 }),
      ],
    ];

    for (const [url, response] of cases) {
      expect(await observeHostedHttpResponse(url, response)).toBe(false);
    }
    expect(getClockSkewRefusals()).toEqual([]);
  });

  it("records WS close 4401 with exact reason clock-skew via LazurioHostWebSocket and clears on open", () => {
    let callbacks: LazurioHostSocketCallbacks | undefined;
    const ctor = makeHostSocketConstructor(() => (_request, cb) => {
      callbacks = cb;
      return { send: () => {}, close: () => {} };
    });

    // Non-clock-skew 4401 closes and other close codes must never trigger the card.
    const first = ctor("lazurio-app://env-01.env/ws") as LazurioHostWebSocket;
    callbacks?.onError("some other error");
    callbacks?.onClose({ code: 4401, reason: "refused", wasClean: false });
    expect(first.readyState).toBe(3);
    expect(getClockSkewRefusals()).toEqual([]);
    expect(observeHostedSocketClose("env-01", 4401, "ticket-failed")).toBe(false);
    expect(observeHostedSocketClose("env-01", 4401, "signed out")).toBe(false);
    expect(observeHostedSocketClose("env-01", 1006, "clock-skew")).toBe(false);
    expect(observeHostedSocketClose("env-01", 4403, "clock-skew")).toBe(false);
    expect(getClockSkewRefusals()).toEqual([]);

    // Exact 4401 + "clock-skew" records the refusal with the relayed localized message.
    ctor("lazurio-app://env-01.env/ws");
    callbacks?.onError(LAZURIO_CLOCK_SKEW_COPY.en.message);
    callbacks?.onClose({ code: 4401, reason: "clock-skew", wasClean: false });
    expect(getClockSkewRefusals()).toEqual([
      {
        environmentId: "env-01",
        message: LAZURIO_CLOCK_SKEW_COPY.en.message,
      },
    ]);

    // A later successful socket open for the same environment clears the refusal.
    ctor("lazurio-app://env-01.env/ws");
    callbacks?.onOpen();
    expect(getClockSkewRefusals()).toEqual([]);
  });

  it("routes hosted HTTP 401 clock-skew responses through web runtime layerHttpClient into the refusal store", async () => {
    const url = "lazurio-app://env-01.env/.well-known/t3/environment";
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === url) {
        return new Response(
          JSON.stringify({
            error: "clock-skew",
            message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
            retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 204 });
    });

    vi.resetModules();
    vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "false");
    vi.stubEnv("T3CODE_OTEL_SDK_DISABLED", "true");
    vi.stubEnv("OTEL_SDK_DISABLED", "true");
    vi.stubGlobal("window", { desktopBridge: undefined, location: undefined });
    vi.stubGlobal("fetch", fetchFn);

    const [{ HttpClient }, freshRuntimeModule, freshClockSkew] = await Promise.all([
      import("effect/http"),
      import("../lib/runtime"),
      import("./clockSkew"),
    ]);

    try {
      freshClockSkew.clearAllClockSkewRefusals();
      const response = await freshRuntimeModule.runtime.runPromise(HttpClient.get(url));
      expect(response.status).toBe(401);
      expect(freshClockSkew.getClockSkewRefusals()).toEqual([
        {
          environmentId: "env-01",
          message: LAZURIO_CLOCK_SKEW_COPY.cs.message,
          retryLabel: LAZURIO_CLOCK_SKEW_COPY.cs.retryLabel,
        },
      ]);

      // A subsequent 2xx through the same runtime HttpClient clears the refusal.
      fetchFn.mockResolvedValueOnce(new Response("{}", { status: 200 }));
      const okResponse = await freshRuntimeModule.runtime.runPromise(HttpClient.get(url));
      expect(okResponse.status).toBe(200);
      expect(freshClockSkew.getClockSkewRefusals()).toEqual([]);
    } finally {
      freshClockSkew.clearAllClockSkewRefusals();
      await freshRuntimeModule.runtime.dispose();
    }
  });
});
