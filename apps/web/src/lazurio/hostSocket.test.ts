import { openSpeechStream } from "@t3tools/client-runtime/voice-input";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  LazurioHostWebSocket,
  makeHostSocketConstructor,
  openLazurioHostSocket,
} from "./hostSocket";
import type { LazurioHostSocketCallbacks, LazurioHostSocketRequest } from "./remoteDesktopBridge";

describe("LazurioHostWebSocket and layerHostSocketConstructor", () => {
  it("routes lazurio-app://<envId>.env/ URLs through the host bridge with text and binary frames", async () => {
    const requests: LazurioHostSocketRequest[] = [];
    const sent: Array<string | Uint8Array> = [];
    const closed: Array<{ code: number | undefined; reason: string | undefined }> = [];
    let activeCallbacks: LazurioHostSocketCallbacks | undefined;

    const ctor = makeHostSocketConstructor(() => (request, callbacks) => {
      requests.push(request);
      activeCallbacks = callbacks;
      return {
        send: (data) => sent.push(data),
        close: (code, reason) => closed.push({ code, reason }),
      };
    });

    // Bearer header from directWebSocketHeaders is ignored; only environmentId + pathAndQuery pass.
    const socket = ctor("lazurio-app://env-01.env/ws?clientSurface=desktop", {
      headers: { authorization: "Bearer lazurio-host" },
    }) as LazurioHostWebSocket;

    expect(requests).toEqual([
      { environmentId: "env-01", pathAndQuery: "/ws?clientSurface=desktop" },
    ]);
    expect(socket.readyState).toBe(LazurioHostWebSocket.CONNECTING);
    expect(() => socket.send("too-early")).toThrow(/still connecting/i);

    const events: Array<unknown> = [];
    socket.addEventListener("open", (event) => events.push(event));
    socket.addEventListener("message", (event) => events.push(event));
    socket.addEventListener("close", (event) => events.push(event));

    // A message arriving before open is buffered and delivered in order right after open.
    activeCallbacks?.onMessage('{"type":"early"}');
    activeCallbacks?.onOpen();
    expect(socket.readyState).toBe(LazurioHostWebSocket.OPEN);
    expect(events).toEqual([{ type: "open" }, { type: "message", data: '{"type":"early"}' }]);

    // Supports both UTF-8 text and binary Uint8Array / subview frames.
    socket.send('{"type":"rpc"}');
    const full = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const subview = full.subarray(2, 5);
    socket.send(subview);
    expect(sent[0]).toBe('{"type":"rpc"}');
    expect(sent[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(sent[1] as Uint8Array)).toEqual([2, 3, 4]);

    const binaryReply = new Uint8Array([9, 8, 7]).buffer;
    activeCallbacks?.onMessage(binaryReply);
    expect(events[2]).toEqual({ type: "message", data: binaryReply });

    socket.close(1000, "done");
    expect(closed).toEqual([{ code: 1000, reason: "done" }]);
    activeCallbacks?.onClose({ code: 1000, reason: "done", wasClean: true });
    expect(socket.readyState).toBe(LazurioHostWebSocket.CLOSED);
    expect(events[3]).toEqual({ type: "close", code: 1000, reason: "done", wasClean: true });
  });

  it("defers synchronous open/error callbacks from openEnvironmentSocket so listeners attached after construction observe them", async () => {
    const ctor = makeHostSocketConstructor(() => (_request, callbacks) => {
      callbacks.onOpen();
      return { send: () => {}, close: () => {} };
    });

    const socket = ctor("lazurio-app://env-01.env/ws") as LazurioHostWebSocket;
    const opened = vi.fn();
    socket.addEventListener("open", opened, { once: true });

    await Promise.resolve();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(socket.readyState).toBe(LazurioHostWebSocket.OPEN);
  });

  it("fails closed with error + close(1006) when host socket bridge is missing or throws", async () => {
    const ctor = makeHostSocketConstructor(() => undefined);
    const socket = ctor("lazurio-app://env-01.env/ws") as LazurioHostWebSocket;
    const seen: string[] = [];
    socket.addEventListener("error", () => seen.push("error"));
    socket.addEventListener("close", (event) =>
      seen.push(`close:${(event as { code?: number }).code}`),
    );

    await Promise.resolve();
    expect(seen).toEqual(["error", "close:1006"]);
    expect(socket.readyState).toBe(LazurioHostWebSocket.CLOSED);
  });

  it("delegates non-hosted URLs directly to globalThis.WebSocket", () => {
    const fakeWs = { readyState: 0 } as unknown as WebSocket;
    const wsSpy = vi.fn(function FakeWebSocket() {
      return fakeWs;
    });
    vi.stubGlobal("WebSocket", wsSpy);
    try {
      const ctor = makeHostSocketConstructor(() => {
        throw new Error("should not be called for wss://");
      });
      const result = ctor("wss://example.test/ws", ["t3"]);
      expect(result).toBe(fakeWs);
      expect(wsSpy).toHaveBeenCalledWith("wss://example.test/ws", ["t3"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drives openSpeechStream over /ws/voice with binary PCM chunks and zero media ticket requests", async () => {
    const requests: LazurioHostSocketRequest[] = [];
    const sent: Array<string | Uint8Array> = [];
    let callbacks: LazurioHostSocketCallbacks | undefined;

    const createSocket = (url: string) =>
      openLazurioHostSocket(url, () => (request, cb) => {
        requests.push(request);
        callbacks = cb;
        return {
          send: (data) => sent.push(data),
          close: () => cb.onClose({ code: 1000, reason: "", wasClean: true }),
        };
      });

    const controller = new AbortController();
    const onText = vi.fn();
    const onError = vi.fn();
    const stream = openSpeechStream({
      url: "lazurio-app://env-01.env/ws/voice",
      createSocket,
      options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      signal: controller.signal,
      canSend: () => true,
      onText,
      onError,
    });

    expect(requests).toEqual([{ environmentId: "env-01", pathAndQuery: "/ws/voice" }]);
    callbacks?.onOpen();
    expect(JSON.parse(sent[0] as string)).toMatchObject({ type: "start" });

    callbacks?.onMessage(JSON.stringify({ type: "ready" }));
    stream.feed(new Float32Array([0.25, -0.25, 0.5, -0.5]));
    expect(sent[1]).toBeInstanceOf(Uint8Array);
    expect((sent[1] as Uint8Array).byteLength).toBe(16);

    callbacks?.onMessage(
      JSON.stringify({ type: "update", revision: 1, text: { committed: "ahoj", tentative: "" } }),
    );
    expect(onText).toHaveBeenCalledWith({ committed: "ahoj", tentative: "" });

    const finalPromise = stream.finish();
    expect(JSON.parse(sent[2] as string)).toEqual({ type: "finish" });
    callbacks?.onMessage(JSON.stringify({ type: "finished", text: "ahoj světe" }));
    expect(await finalPromise).toBe("ahoj světe");
    expect(onError).not.toHaveBeenCalled();
  });
});
