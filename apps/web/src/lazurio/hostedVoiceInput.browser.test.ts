import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  type EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";
import { createBrowserVoiceInputPlatform } from "../speech/browserVoiceInput";
import { LAZURIO_HOSTED_PLACEHOLDER_TOKEN } from "./hostedEnvironments";
import {
  LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
  type LazurioHostSocketCallbacks,
  type LazurioHostSocketRequest,
  type LazurioRemoteDesktopHost,
} from "./remoteDesktopBridge";

vi.mock("../connection/runtime", async () => {
  const [{ Atom }, { layerRemoteHttpClient }] = await Promise.all([
    import("effect/reactivity"),
    import("@t3tools/client-runtime/rpc"),
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
    ),
  };
});

function createHostedDesktopHost(
  openEnvironmentSocket: NonNullable<LazurioRemoteDesktopHost["openEnvironmentSocket"]>,
): LazurioRemoteDesktopHost {
  return {
    contractVersion: LAZURIO_REMOTE_DESKTOP_BRIDGE_CONTRACT,
    getAppBranding: () => ({
      baseName: "Lazurio App",
      stageLabel: "Nightly",
      displayName: "Lazurio App",
    }),
    getClientPlatform: () => "linux",
    getSystemLocale: () => "cs-CZ",
    getPreferredSystemLanguages: () => ["cs-CZ"],
    getClientSettings: async () => null,
    setClientSettings: async () => {},
    getConnectionCatalog: async () => null,
    setConnectionCatalog: async () => false,
    openExternal: async () => true,
    revealWindow: async () => {},
    setNotificationBadge: async () => {},
    onNotificationBadgeClear: () => () => {},
    getWindowFullscreenState: () => false,
    onWindowFullscreenStateChange: () => () => {},
    getWindowZoomFactor: () => 1,
    getHostedEnvironments: async () => [],
    onHostedEnvironmentsChange: () => () => {},
    openEnvironmentSocket,
  };
}

function fakeCapture() {
  let receive: ((event: { data: Float32Array | "stopped" }) => void) | undefined;
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue({
      getTracks: () => [{ stop() {}, addEventListener() {} }],
    } as unknown as MediaStream),
  );
  return {
    feed: (data: Float32Array) => receive?.({ data }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

const envId = EnvironmentId.make("00000000-0000-4000-8000-0000000e0001");
const target = new BearerConnectionTarget({
  environmentId: envId,
  label: "Hosted Voice",
  connectionId: `lazurio-host:${envId}`,
});
const prepared = {
  environmentId: envId,
  label: target.label,
  target,
  httpBaseUrl: `lazurio-app://${envId}.env/`,
  socketUrl: `lazurio-app://${envId}.env/ws`,
  httpAuthorization: { _tag: "Bearer" as const, token: LAZURIO_HOSTED_PLACEHOLDER_TOKEN },
};

const readyStatus: EnvironmentSpeechStatus = {
  supported: true,
  state: "ready",
  modelId: "native-streaming",
  model: "Native streaming",
  size: 1,
  supportsStreaming: true,
  supportsBufferedStreaming: true,
  supportsTranslation: true,
  languages: ["cs", "en"],
  supportsLanguageDetection: false,
  acceleration: "cpu",
  modelUnloadTimeout: "never",
  gpuDevices: [],
  benchmarkTier: "cpu",
};

describe("Lazurio hosted live voice streaming", () => {
  it("opens /ws/voice via window.lazurioDesktopHost.openEnvironmentSocket without requesting a media ticket", async () => {
    using microphone = fakeCapture();
    const fetchedUrls: string[] = [];
    const socketRequests: LazurioHostSocketRequest[] = [];
    const socketSent: Array<string | Uint8Array> = [];
    let socketCallbacks: LazurioHostSocketCallbacks | undefined;

    const previousHost = window.lazurioDesktopHost;
    window.lazurioDesktopHost = createHostedDesktopHost((request, callbacks) => {
      socketRequests.push(request);
      socketCallbacks = callbacks;
      return {
        send: (data) => {
          socketSent.push(data);
          if (typeof data === "string") {
            const parsed = JSON.parse(data) as { type?: string };
            if (parsed.type === "start") {
              callbacks.onMessage(JSON.stringify({ type: "ready" }));
            } else if (parsed.type === "finish") {
              callbacks.onMessage(JSON.stringify({ type: "finished", text: "dobrý den" }));
            }
          } else {
            callbacks.onMessage(
              JSON.stringify({
                type: "update",
                revision: 1,
                text: { committed: "dobrý", partial: " den" },
              }),
            );
          }
        },
        close: () => {
          callbacks.onClose({ code: 1000, reason: "", wasClean: true });
        },
      };
    });

    const originalFetch = globalThis.fetch;
    using _fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      fetchedUrls.push(request.url);
      if (request.url === `lazurio-app://${envId}.env/api/voice/status`) {
        return Response.json(readyStatus);
      }
      if (request.url.includes("/api/auth/")) {
        throw new Error(`Renderer must never call ${request.url} for hosted environments`);
      }
      return originalFetch(input, init);
    });

    try {
      const onText = vi.fn();
      const onError = vi.fn();
      const commitDraft = vi.fn();
      const platform = createBrowserVoiceInputPlatform({
        prepared,
        hasAudioConsent: () => true,
        getStreamingEnabled: () => true,
        getTranscriptionOptions: () => ({
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "cs",
        }),
        getMicrophoneId: () => "",
        onLevel() {},
        onDurationLimit() {},
        onText,
        onError,
      });
      const controller = new VoiceInputController({
        recorder: platform.recorder,
        retryFailedRecording: false,
        getTranscriber: () => platform.transcriber,
        requestPermission: async () => ({ granted: true, canAskAgain: true }),
        configureRecording: async () => {},
        releaseRecording: async () => platform.cancelRecording(),
        deleteRecording: platform.deleteRecording,
        readDraft: () => ({
          ownerKey: "draft",
          text: "",
          selection: { start: 0, end: 0 },
          revision: 0,
        }),
        commitDraft,
        onStateChange() {},
      });
      using _controller = { [Symbol.dispose]: () => controller.dispose() };

      await controller.start();
      await vi.waitFor(() => expect(socketRequests).toHaveLength(1));
      expect(socketRequests[0]).toEqual({ environmentId: envId, pathAndQuery: "/ws/voice" });
      expect(fetchedUrls.some((url) => url.includes("/api/auth/"))).toBe(false);

      socketCallbacks?.onOpen();
      microphone.feed(new Float32Array(32));
      await vi.waitFor(() =>
        expect(socketSent.some((frame) => frame instanceof Uint8Array)).toBe(true),
      );

      await controller.stop();
      expect(commitDraft).toHaveBeenCalledWith(expect.objectContaining({ text: "dobrý den" }));
      expect(onError).not.toHaveBeenCalled();
    } finally {
      if (previousHost === undefined) {
        delete window.lazurioDesktopHost;
      } else {
        window.lazurioDesktopHost = previousHost;
      }
    }
  });
});
