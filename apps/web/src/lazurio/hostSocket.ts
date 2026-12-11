import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { clearClockSkewRefusal, observeHostedSocketClose } from "./clockSkew";
import {
  parseLazurioHostedEnvironmentUrl,
  type ParsedLazurioHostedUrl,
} from "./hostedEnvironments";
import {
  getLazurioRemoteDesktopHost,
  type LazurioHostSocketCallbacks,
  type LazurioHostSocketHandle,
  type LazurioHostSocketRequest,
} from "./remoteDesktopBridge";

// WebSocket-compatible adapter over Lazurio App's main-process socket bridge for
// `lazurio-app://<envId>.env/...` URLs (RPC `/ws` and Voice `/ws/voice`), delegating all other
// URLs to `globalThis.WebSocket`. Supports both UTF-8 text and binary ArrayBuffer/Uint8Array frames.

type SocketEventType = "open" | "message" | "error" | "close";

interface SocketListenerEntry {
  readonly listener: (event: Socket.WebSocketEvent) => void;
  readonly once: boolean;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

export type OpenLazurioEnvironmentSocket = (
  request: LazurioHostSocketRequest,
  callbacks: LazurioHostSocketCallbacks,
) => LazurioHostSocketHandle;

function toOwnedUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (
    data instanceof Uint8Array &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data;
  }
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
}

export class LazurioHostWebSocket implements Socket.WebSocketLike {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;

  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;
  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  readonly bufferedAmount = 0;
  binaryType: BinaryType = "arraybuffer";
  readyState: number = CONNECTING;

  onopen: ((event: Socket.WebSocketEvent) => void) | null = null;
  onmessage: ((event: Socket.WebSocketEvent) => void) | null = null;
  onerror: ((event: Socket.WebSocketEvent) => void) | null = null;
  onclose: ((event: Socket.WebSocketEvent) => void) | null = null;

  readonly #listeners = new Map<SocketEventType, Array<SocketListenerEntry>>();
  readonly #pendingMessages: Array<string | ArrayBuffer> = [];
  readonly #environmentId: string;
  #handle: LazurioHostSocketHandle | undefined;
  #lastErrorMessage: string | undefined;
  #constructed = false;
  #failed = false;

  constructor(
    url: string,
    request: ParsedLazurioHostedUrl,
    openSocket: OpenLazurioEnvironmentSocket | undefined,
  ) {
    this.url = url;
    this.#environmentId = request.environmentId;
    if (openSocket === undefined) {
      this.#constructed = true;
      queueMicrotask(() => {
        this.#failAndClose("Lazurio host socket bridge is unavailable.");
      });
      return;
    }

    const deliver = (fn: () => void) => {
      if (this.#constructed) {
        fn();
      } else {
        queueMicrotask(fn);
      }
    };

    try {
      this.#handle = openSocket(
        {
          environmentId: request.environmentId,
          pathAndQuery: request.pathAndQuery,
        },
        {
          onOpen: () => deliver(() => this.#handleOpen()),
          onMessage: (data) => deliver(() => this.#handleMessage(data)),
          onError: (message) => deliver(() => this.#handleError(message)),
          onClose: (event) =>
            deliver(() => this.#handleClose(event.code, event.reason, event.wasClean)),
        },
      );
      this.#constructed = true;
    } catch (cause) {
      this.#constructed = true;
      const message = cause instanceof Error ? cause.message : String(cause);
      queueMicrotask(() => {
        this.#failAndClose(message);
      });
    }
  }

  addEventListener(
    type: SocketEventType,
    listener: (event: Socket.WebSocketEvent) => void,
    options?: boolean | { readonly once?: boolean },
  ): void {
    const entries = this.#listeners.get(type) ?? [];
    if (entries.some((entry) => entry.listener === listener)) {
      return;
    }
    const once = typeof options === "object" && options !== null && options.once === true;
    entries.push({ listener, once });
    this.#listeners.set(type, entries);
  }

  removeEventListener(
    type: SocketEventType,
    listener: (event: Socket.WebSocketEvent) => void,
  ): void {
    const entries = this.#listeners.get(type);
    if (entries === undefined) {
      return;
    }
    this.#listeners.set(
      type,
      entries.filter((entry) => entry.listener !== listener),
    );
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState === CONNECTING) {
      throw new Error("InvalidStateError: WebSocket is still connecting");
    }
    if (this.readyState !== OPEN || this.#handle === undefined) {
      return;
    }
    try {
      this.#handle.send(typeof data === "string" ? data : toOwnedUint8Array(data));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.#failAndClose(message);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= CLOSING) {
      return;
    }
    this.readyState = CLOSING;
    this.#pendingMessages.length = 0;
    const handle = this.#handle;
    if (handle === undefined) {
      this.#handleClose(code, reason, !this.#failed);
      return;
    }
    try {
      handle.close(code, reason);
    } catch {
      this.#handleClose(code, reason, false);
    }
  }

  #failAndClose(message: string): void {
    if (this.readyState === CLOSED) {
      return;
    }
    this.#handleError(message);
    this.#handleClose(1006, "", false);
  }

  #handleOpen(): void {
    if (this.readyState !== CONNECTING) {
      return;
    }
    this.readyState = OPEN;
    this.#lastErrorMessage = undefined;
    clearClockSkewRefusal(this.#environmentId);
    this.#dispatch("open", { type: "open" });
    if (this.#pendingMessages.length > 0 && this.readyState === OPEN) {
      const queued = this.#pendingMessages.splice(0);
      for (const data of queued) {
        if (this.readyState !== OPEN) {
          break;
        }
        this.#dispatch("message", { type: "message", data });
      }
    }
  }

  #handleMessage(data: string | ArrayBuffer): void {
    if (this.readyState === CONNECTING) {
      this.#pendingMessages.push(data);
      return;
    }
    if (this.readyState !== OPEN) {
      return;
    }
    this.#dispatch("message", { type: "message", data });
  }

  #handleError(message: string): void {
    if (this.readyState === CLOSED || this.#failed) {
      return;
    }
    this.#failed = true;
    this.#lastErrorMessage = message;
    this.#dispatch("error", { type: "error", message });
  }

  #handleClose(code: number, reason: string, wasClean: boolean): void {
    if (this.readyState === CLOSED) {
      return;
    }
    this.readyState = CLOSED;
    this.#pendingMessages.length = 0;
    this.#handle = undefined;
    observeHostedSocketClose(this.#environmentId, code, reason, this.#lastErrorMessage);
    this.#dispatch("close", { type: "close", code, reason, wasClean: wasClean && !this.#failed });
  }

  #dispatch(type: SocketEventType, event: Socket.WebSocketEvent & Record<string, unknown>): void {
    const propertyHandler =
      type === "open"
        ? this.onopen
        : type === "message"
          ? this.onmessage
          : type === "error"
            ? this.onerror
            : this.onclose;
    propertyHandler?.(event);

    const entries = this.#listeners.get(type);
    if (entries === undefined || entries.length === 0) {
      return;
    }
    if (entries.some((entry) => entry.once)) {
      this.#listeners.set(
        type,
        entries.filter((entry) => !entry.once),
      );
    }
    const snapshot = [...entries];
    for (const entry of snapshot) {
      entry.listener(event);
    }
  }
}

export function makeHostSocketConstructor(
  resolveOpenSocket: () => OpenLazurioEnvironmentSocket | undefined = () =>
    getLazurioRemoteDesktopHost()?.openEnvironmentSocket,
): Socket.WebSocketConstructor["Service"] {
  return (url, protocols) => {
    const parsed = parseLazurioHostedEnvironmentUrl(url);
    if (parsed !== null) {
      return new LazurioHostWebSocket(url, parsed, resolveOpenSocket());
    }
    if (typeof protocols === "string" || Array.isArray(protocols)) {
      return new globalThis.WebSocket(url, protocols);
    }
    if (protocols !== undefined && protocols.protocols !== undefined) {
      return new globalThis.WebSocket(url, protocols.protocols);
    }
    return new globalThis.WebSocket(url);
  };
}

export function openLazurioHostSocket(
  url: string,
  resolveOpenSocket: () => OpenLazurioEnvironmentSocket | undefined = () =>
    getLazurioRemoteDesktopHost()?.openEnvironmentSocket,
): WebSocket {
  const parsed = parseLazurioHostedEnvironmentUrl(url);
  if (parsed !== null) {
    return new LazurioHostWebSocket(url, parsed, resolveOpenSocket()) as unknown as WebSocket;
  }
  return new globalThis.WebSocket(url);
}

export const layerHostSocketConstructor: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  makeHostSocketConstructor(),
);
