import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  PreviewAutomationExecutionError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationTimeoutError,
  PreviewTabId,
  ProviderInstanceId,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  ThreadId,
  type PreviewAutomationHost,
  type PreviewAutomationHostFocus,
  type PreviewAutomationOperation,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import { PreviewStandardToolkit } from "../mcp/toolkits/preview/tools.ts";
import * as PreviewControlsHandlers from "../mcp/toolkits/previewControls/handlers.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import * as Preview from "../preview/Manager.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { agentBrowserSessionName } from "./agentBrowserSession.ts";
import * as EnvironmentBrowser from "./environmentBrowser.ts";
import { EnvironmentBrowserTabs } from "./environmentBrowserTabs.ts";
import ownBrowserVectors from "./platform-browser-contract/vectors/v1/own-browser.json" with { type: "json" };
import { ThreadLifecycle } from "./threadLifecycle.ts";
import * as ThreadTabs from "./threadTabs.ts";
import { contractCases, foreignId, foreignView, ownHost, personTab } from "./viewAddressCases.ts";
import type {
  EnvironmentBrowserConnection,
  EnvironmentBrowserTab,
  TabOperation,
} from "./environmentBrowserConnection.ts";

const environmentId = EnvironmentId.make("environment-browser-host-test");
const threadId = ThreadId.make("4a1f9c2e-7b3d-4e5f-8a6b-9c0d1e2f3a4b");
const otherThreadId = ThreadId.make("9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d");
const home = "/home/environment";
const lazurio = `${home}/.local/bin/lazurio`;
// DevTools target ids: 32 hex digits.
const threadWindow = "A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1";

const scopeOf = (
  thread: ThreadId,
  providerSessionId = `provider-session-${thread}`,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  thread: {
    threadId: thread,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  requestNamespace: "environment-browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
});
const gate = () => {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

interface FakePage {
  url: string | null;
  title: string | null;
  /** What the host did in the page, in order. */
  readonly log: Array<string>;
  /** Each entry holds the next operation: it starts, then waits for `release`. */
  readonly holds: Array<{
    readonly started: ReturnType<typeof gate>;
    readonly release: Promise<void>;
  }>;
}

/** The Environment browser as the host sees it through its connection. */
const makeFakeBrowser = () => {
  const pages = new Map<string, FakePage>();
  const connections: Array<{ readonly end: () => void; readonly closed: Promise<void> }> = [];
  const opened: Array<string | undefined> = [];
  const closedWindows: Array<string> = [];
  const addPage = (targetId: string, url: string | null = null) => {
    const page: FakePage = { url, title: null, log: [], holds: [] };
    pages.set(targetId, page);
    return page;
  };
  const tabOf = (page: FakePage): EnvironmentBrowserTab => ({
    state: async () => ({ url: page.url, title: page.title, loading: false }),
    navigate: async (url) => {
      page.log.push(`navigate ${url}`);
      page.url = url;
    },
    settle: async () => {
      page.log.push("settle");
    },
    act: async (operation: TabOperation, input: unknown) => {
      const hold = page.holds.shift();
      page.log.push(`${operation} started`);
      if (hold) {
        hold.started.open();
        await hold.release;
      }
      page.log.push(`${operation} done`);
      return operation === "evaluate" || operation === "select" ? input : undefined;
    },
  });
  let connectFailure: Error | undefined;
  const connect = async (): Promise<EnvironmentBrowserConnection> => {
    const failure = connectFailure;
    connectFailure = undefined;
    if (failure !== undefined) throw failure;
    let end = () => {};
    const closed = new Promise<void>((resolve) => {
      end = resolve;
    });
    connections.push({ end, closed });
    return {
      tab: async (targetId) => {
        const page = pages.get(targetId);
        return page === undefined ? undefined : tabOf(page);
      },
      pages: async () =>
        [...pages].map(([targetId, page]) => ({ targetId, url: page.url, title: page.title })),
      openWindow: async (url) => {
        opened.push(url);
        const targetId = `C${opened.length}`.padEnd(32, "C");
        addPage(targetId, url ?? null);
        return targetId;
      },
      closeWindow: async (targetId) => {
        closedWindows.push(targetId);
        pages.delete(targetId);
      },
      closed,
      disconnect: async () => end(),
    };
  };
  const failNextConnect = (error: Error) => {
    connectFailure = error;
  };
  return { pages, connections, opened, closedWindows, addPage, connect, failNextConnect };
};

type CliAnswer =
  | { readonly code: number; readonly stdout: string; readonly stderr?: string }
  | "missing";

const declared: CliAnswer = {
  code: 0,
  stdout: JSON.stringify({
    kind: "browser-link",
    session: null,
    link: "https://browser.example.test/",
  }),
};
const notDeclared: CliAnswer = {
  code: 10,
  stdout: JSON.stringify({ kind: "browser-window", available: false }),
};
const windowAnswer = (targetId: string, created: boolean): CliAnswer => ({
  code: 0,
  stdout: JSON.stringify({
    kind: "browser-window",
    session: agentBrowserSessionName(threadId),
    targetId,
    created,
    link: `https://browser.example.test/t/${targetId}`,
    command: "agent-browser --cdp 9222 --session t3-…",
  }),
});

/**
 * Starts the host against a real broker, a fake `lazurio` and a fake browser, on a Lazurio
 * Environment unless `lazurio` is false. The broker is the real one, observed: the test waits for
 * the host's registration and reads what it reports. `window` answers `lazurio browser window`;
 * `"hang"` never answers.
 */
const startHost = (cli: {
  link: CliAnswer;
  window?: (args: ReadonlyArray<string>) => CliAnswer | "hang";
  lazurio?: boolean;
  /** The real strips instead of the observed fake, for what lands in a holder file. */
  strips?: ThreadTabs.ThreadTabs["Service"];
}) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.make;
    const browser = makeFakeBrowser();
    const runs: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const linkChecked = yield* Deferred.make<void>();
    const registrations: Array<{
      readonly host: PreviewAutomationHost;
      readonly options: PreviewAutomationBroker.PreviewAutomationConnectOptions | undefined;
    }> = [];
    let registered = yield* Deferred.make<void>();
    const reported: Array<PreviewAutomationHostFocus> = [];
    // What the host tells the thread's strips (threadTabs.ts).
    const recorded: Array<{
      readonly threadId: ThreadId;
      readonly tabId: string;
      readonly reveal: boolean;
    }> = [];
    const foreignShown: Array<{
      readonly threadId: ThreadId;
      readonly tabId: string;
      readonly view: string;
      readonly reveal: boolean;
    }> = [];
    const declarations: Array<string | undefined> = [];
    const released: Array<{ readonly threadId: ThreadId; readonly tabId: string }> = [];
    const held: Array<{ readonly threadId: ThreadId; readonly tabId: string }> = [];
    // A hold the strip refuses next, for example a thread at its tab limit.
    const holdRefusal: { current: ThreadTabs.ThreadTabsErrorReason | undefined } = {
      current: undefined,
    };
    // The strips' answer for a thread: the host opens a person's page only while it is available.
    const readAnswer: { current: ThreadTabs.ThreadTabsAnswer } = {
      current: { available: true, tabs: [] } as unknown as ThreadTabs.ThreadTabsSnapshot,
    };
    const threadTabs = ThreadTabs.ThreadTabs.of({
      read: (thread) =>
        thread === threadId || thread === otherThreadId
          ? Effect.succeed(readAnswer.current)
          : Effect.fail(new ThreadTabs.ThreadTabsError({ reason: "thread-not-found" })),
      // The host reads nothing of the snapshot a hold answers with.
      hold: (thread, tabId) =>
        Effect.suspend(() => {
          const reason = holdRefusal.current;
          if (reason !== undefined) return Effect.fail(new ThreadTabs.ThreadTabsError({ reason }));
          held.push({ threadId: thread, tabId });
          return Effect.succeed({} as ThreadTabs.ThreadTabsSnapshot);
        }),
      // The host reads nothing of the snapshot a release answers with.
      release: (thread, tabId) =>
        Effect.sync(() => {
          released.push({ threadId: thread, tabId });
          return {} as ThreadTabs.ThreadTabsSnapshot;
        }),
      events: () => Stream.never,
      declare: (viewOrigin) => Effect.sync(() => declarations.push(viewOrigin)),
      record: (thread, tabId, reveal) =>
        Effect.sync(() => recorded.push({ threadId: thread, tabId, reveal })),
      foreign: (thread, tab, reveal) =>
        Effect.sync(() => foreignShown.push({ threadId: thread, ...tab, reveal })),
    });
    const delivered: Array<PreviewAutomationOperation> = [];
    const deliveryWaiters: Array<{
      readonly operation: PreviewAutomationOperation;
      readonly deferred: Deferred.Deferred<void>;
    }> = [];
    const observed = PreviewAutomationBroker.PreviewAutomationBroker.of({
      ...broker,
      connect: (host, options) =>
        broker.connect(host, options).pipe(
          Effect.map((events) =>
            events.pipe(
              Stream.tap((event) =>
                Effect.gen(function* () {
                  if (event.type === "connected") {
                    registrations.push({ host, options });
                    yield* Deferred.succeed(registered, undefined);
                    return;
                  }
                  delivered.push(event.request.operation);
                  for (const waiter of deliveryWaiters) {
                    if (waiter.operation === event.request.operation) {
                      yield* Deferred.succeed(waiter.deferred, undefined);
                    }
                  }
                }),
              ),
            ),
          ),
        ),
      focusHost: (focus) =>
        Effect.sync(() => reported.push(focus)).pipe(Effect.andThen(broker.focusHost(focus))),
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.gen(function* () {
          runs.push({ command: input.command, args: input.args });
          const answer =
            input.args[1] === "link" ? cli.link : (cli.window?.(input.args) ?? cli.link);
          if (input.args[1] === "link") yield* Deferred.succeed(linkChecked, undefined);
          if (answer === "hang") return yield* Effect.never;
          if (answer === "missing") {
            return yield* new ProcessRunner.ProcessSpawnError({
              command: input.command,
              argumentCount: input.args.length,
              cause: new Error("spawn ENOENT"),
            });
          }
          return {
            stdout: answer.stdout,
            stderr: answer.stderr ?? "",
            code: ChildProcessSpawner.ExitCode(answer.code),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    });
    const { pages, tabs: stripTabs } = yield* EnvironmentBrowser.make.pipe(
      Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, observed),
      Effect.provideService(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(
        HostProcess.Environment,
        cli.lazurio === false ? {} : { T3CODE_LAZURIO_FOLDER: `${home}/Lazurio` },
      ),
      Effect.provideService(EnvironmentBrowser.EnvironmentBrowserConnect, browser.connect),
      Effect.provideService(ThreadTabs.ThreadTabs, cli.strips ?? threadTabs),
    );
    return {
      broker,
      browser,
      pages,
      stripTabs,
      readAnswer,
      runs,
      registrations,
      reported,
      recorded,
      foreignShown,
      declarations,
      released,
      held,
      holdRefusal,
      setLink: (answer: CliAnswer) => {
        cli.link = answer;
      },
      /** Settles once the host is registered with the broker (again, after a call to `expectRegistration`). */
      registered: Effect.suspend(() => Deferred.await(registered)),
      expectRegistration: Effect.gen(function* () {
        registered = yield* Deferred.make<void>();
      }),
      linkChecked: Deferred.await(linkChecked),
      /** Settles once the host has received a request for `operation`. */
      delivered: (operation: PreviewAutomationOperation) =>
        Effect.gen(function* () {
          if (delivered.includes(operation)) return;
          const deferred = yield* Deferred.make<void>();
          deliveryWaiters.push({ operation, deferred });
          yield* Deferred.await(deferred);
        }),
    };
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const invoke = <A = unknown>(
  broker: PreviewAutomationBroker.PreviewAutomationBroker["Service"],
  operation: PreviewAutomationOperation,
  input: unknown,
  options: {
    readonly tabId?: string;
    readonly thread?: ThreadId;
    readonly timeoutMs?: number;
  } = {},
) =>
  broker.invoke<A>({
    scope: scopeOf(options.thread ?? threadId),
    operation,
    input,
    ...(options.tabId === undefined ? {} : { tabId: PreviewTabId.make(options.tabId) }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });

it.effect.each([
  { name: "exit 10", link: notDeclared },
  { name: "a missing lazurio", link: "missing" as const },
  { name: "a failing lazurio", link: { code: 1, stdout: "", stderr: "lazurio browser failed" } },
  { name: "an unexpected answer", link: { code: 0, stdout: "https://browser.example.test/" } },
])("does not register on $name, and registers once the browser is declared", ({ link }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link });
      yield* host.linkChecked;
      yield* Effect.yieldNow;

      expect(yield* invoke<void>(host.broker, "status", {}).pipe(Effect.flip)).toBeInstanceOf(
        PreviewAutomationNoAvailableHostError,
      );
      expect(host.runs).toEqual([{ command: lazurio, args: ["browser", "link", "--json"] }]);

      // A browser declared after T3 started is picked up on the next check.
      host.setLink(declared);
      yield* TestClock.adjust("60 seconds");
      yield* host.registered;
      expect(yield* invoke(host.broker, "status", {})).toEqual({
        available: true,
        visible: false,
        tabId: null,
        url: null,
        title: null,
        loading: false,
        tabs: [],
      });
      expect(host.registrations).toEqual([
        {
          host: {
            clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
            environmentId,
            supportedOperations: [...PREVIEW_AUTOMATION_SERVER_OPERATIONS],
          },
          options: { preferred: true },
        },
      ]);
      // Status without a tab never reaches for the browser.
      expect(host.browser.connections).toHaveLength(0);
    }),
  ),
);

it.effect("opens the thread's own window through lazurio and answers with its tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: declared,
        window: () => {
          // `lazurio browser window` creates the window and binds the thread's session to it.
          host.browser.addPage(threadWindow, "https://example.test/");
          return windowAnswer(threadWindow, true);
        },
      });
      yield* host.registered;

      const status = yield* invoke(host.broker, "open", {
        url: "example.test",
        reuseExistingTab: true,
      });

      expect(status).toEqual({
        available: true,
        visible: true,
        tabId: threadWindow,
        url: "https://example.test/",
        title: null,
        loading: false,
        view: `https://browser.example.test/t/${threadWindow}`,
      });
      expect(host.runs.at(-1)).toEqual({
        command: lazurio,
        args: [
          "browser",
          "window",
          "--session",
          agentBrowserSessionName(threadId),
          "--url",
          "https://example.test/",
          "--json",
        ],
      });
      // The window opened at the URL; the host only waits for it to load.
      expect(host.browser.pages.get(threadWindow)?.log).toEqual(["settle"]);
      // The thread's tab is now its current one, and the broker knows this host has it.
      yield* invoke(host.broker, "snapshot", {}, { thread: threadId });
      expect(host.browser.pages.get(threadWindow)?.log).toEqual([
        "settle",
        "snapshot started",
        "snapshot done",
      ]);
      expect(host.reported.at(-1)).toMatchObject({
        clientId: SERVER_BROWSER_AUTOMATION_CLIENT_ID,
        focused: false,
        liveTabs: [{ threadId, tabId: threadWindow }],
      });
    }),
  ),
);

it.effect(
  "shows the person the thread's tab once preview_open revealed it, never for background work",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* startHost({
          link: declared,
          window: () => windowAnswer(threadWindow, false),
        });
        host.browser.addPage(threadWindow, "https://example.test/");
        yield* host.registered;
        const visible = (
          operation: PreviewAutomationOperation,
          input: unknown,
          thread: ThreadId = threadId,
        ) =>
          invoke<{ readonly visible: boolean }>(host.broker, operation, input, { thread }).pipe(
            Effect.map((status) => status.visible),
          );

        // Background automation: open: false, or the deprecated show: false.
        expect(yield* visible("open", { open: false })).toBe(false);
        expect(yield* visible("status", {})).toBe(false);
        expect(yield* visible("open", { show: false })).toBe(false);
        expect(yield* visible("navigate", { url: "https://example.test/hidden" })).toBe(false);

        // Any other preview_open reveals the tab: the person's web T3 opens its right panel on
        // the agent's browser use. The thread's later answers about its tab say so.
        expect(yield* invoke(host.broker, "open", {})).toMatchObject({
          visible: true,
          tabId: threadWindow,
        });
        expect(yield* visible("status", {})).toBe(true);
        expect(yield* visible("navigate", { url: "https://example.test/next" })).toBe(true);
        expect(yield* visible("open", { url: "https://example.test/again" })).toBe(true);
        // open outranks the deprecated show, as in the desktop app.
        expect(yield* visible("open", { open: true, show: false })).toBe(true);
        // Another thread revealed nothing.
        expect(yield* visible("status", {}, otherThreadId)).toBe(false);

        // Background work in the same tab takes it back, until the next reveal.
        expect(yield* visible("open", { open: false })).toBe(false);
        expect(yield* visible("status", {})).toBe(false);
        expect(yield* visible("open", {})).toBe(true);
        // A tab that closed is shown to no one.
        host.browser.pages.delete(threadWindow);
        expect(yield* invoke(host.broker, "status", {})).toMatchObject({
          visible: false,
          tabId: null,
        });

        // Every preview_open recorded the tab in the thread's strip, with a reveal unless it
        // asked for background work: the strip, not the activities, opens the person's panel.
        expect(host.recorded.map((entry) => entry.reveal)).toEqual([
          false,
          false,
          true,
          true,
          true,
          false,
          true,
        ]);
        expect(new Set(host.recorded.map((entry) => `${entry.threadId}/${entry.tabId}`))).toEqual(
          new Set([`${threadId}/${threadWindow}`]),
        );
      }),
    ),
);

it.effect("navigates the thread's window when it was open already", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: declared,
        window: () => windowAnswer(threadWindow, false),
      });
      host.browser.addPage(threadWindow, "https://before.example.test/");
      yield* host.registered;

      const status = yield* invoke<{ readonly url: string }>(host.broker, "open", {
        url: "https://after.example.test/",
      });

      expect(status.url).toBe("https://after.example.test/");
      expect(host.browser.pages.get(threadWindow)?.log).toEqual([
        "navigate https://after.example.test/",
      ]);
    }),
  ),
);

it.effect("opens another window with reuseExistingTab false, and makes it the current tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;

      const status = yield* invoke<{ readonly tabId: string }>(host.broker, "open", {
        url: "localhost:5173",
        reuseExistingTab: false,
      });

      expect(host.browser.opened).toEqual(["http://localhost:5173/"]);
      expect(host.runs.filter((run) => run.args[1] === "window")).toEqual([]);
      yield* invoke(host.broker, "press", { key: "Enter" });
      expect(host.browser.pages.get(status.tabId)?.log).toEqual([
        "settle",
        "press started",
        "press done",
      ]);
    }),
  ),
);

it.effect("opens a person's page in a new window the thread holds and shows", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;

      const tabId = yield* host.pages.open(threadId, "localhost:5173");

      expect(host.browser.opened).toEqual(["http://localhost:5173/"]);
      expect(host.runs.filter((run) => run.args[1] === "window")).toEqual([]);
      expect(host.held).toEqual([{ threadId, tabId }]);
      expect(host.recorded).toEqual([{ threadId, tabId, reveal: true }]);
      const refusals = yield* Effect.forEach(
        [
          [threadId, "javascript:alert(1)"],
          [threadId, `https://browser.vm-02.acme.lazurio.io/t/${"A".repeat(32)}`],
          [threadId, `https://browser.vm-02.acme.lazurio.io./t/${"A".repeat(32)}`],
          [ThreadId.make("0e1d2c3b-4a59-4687-9a0b-1c2d3e4f5a6b"), "localhost:5173"],
        ] as const,
        ([thread, url]) =>
          host.pages.open(thread, url).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          ),
      );
      expect(refusals).toEqual([
        "invalid-request",
        "invalid-request",
        "invalid-request",
        "thread-not-found",
      ]);
      host.readAnswer.current = { available: false };
      expect((yield* Effect.flip(host.pages.open(threadId, "localhost:5173"))).reason).toBe(
        "unavailable",
      );
      expect(host.browser.opened).toHaveLength(1);
    }),
  ),
);

it.effect("closes a person's new window again when the thread's strip refuses to hold it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;
      host.holdRefusal.current = "too-many-tabs";

      const refused = yield* Effect.flip(host.pages.open(threadId, "localhost:5173"));

      expect(refused.reason).toBe("too-many-tabs");
      expect(host.browser.opened).toEqual(["http://localhost:5173/"]);
      const [window] = host.browser.closedWindows;
      expect(host.browser.closedWindows).toHaveLength(1);
      expect(host.browser.pages.has(window!)).toBe(false);
      expect(host.held).toEqual([]);
      expect(host.recorded).toEqual([]);
    }),
  ),
);

it.effect(
  "reuses the current tab on a later open, and returns to the thread's window once it is gone",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* startHost({
          link: declared,
          window: () => {
            host.browser.addPage(threadWindow);
            return windowAnswer(threadWindow, true);
          },
        });
        yield* host.registered;

        // A second window is the current tab now.
        const second = yield* invoke<{ readonly tabId: string }>(host.broker, "open", {
          url: "https://first.example.test/",
          reuseExistingTab: false,
        });
        // preview_open without a tab reuses it, as the tool's contract says, without the CLI.
        const reused = yield* invoke<{ readonly tabId: string }>(host.broker, "open", {
          url: "https://second.example.test/",
        });
        expect(reused.tabId).toBe(second.tabId);
        expect(host.browser.pages.get(second.tabId)?.log).toEqual([
          "settle",
          "navigate https://second.example.test/",
        ]);
        expect(host.runs.filter((run) => run.args[1] === "window")).toEqual([]);

        // Once that window is gone, the thread's own window takes its place.
        host.browser.pages.delete(second.tabId);
        const own = yield* invoke<{ readonly tabId: string }>(host.broker, "open", {});
        expect(own.tabId).toBe(threadWindow);
        expect(host.runs.filter((run) => run.args[1] === "window")).toHaveLength(1);
      }),
    ),
);

it.effect("adopts a tab handed over by its id, and refuses an id that names no tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      host.browser.addPage(personTab, "https://person.example.test/");
      yield* host.registered;

      // A person or another thread's agent passed the id of a tab in the people's view.
      const status = yield* invoke<{ readonly tabId: string }>(
        host.broker,
        "open",
        {},
        { tabId: personTab, thread: otherThreadId },
      );
      expect(status.tabId).toBe(personTab);
      yield* invoke(host.broker, "scroll", { deltaY: 100 }, { thread: otherThreadId });
      expect(host.browser.pages.get(personTab)?.log).toEqual(["scroll started", "scroll done"]);
      expect(host.runs.filter((run) => run.args[1] === "window")).toEqual([]);

      const unknown = "0123456789ABCDEF0123456789ABCDEF";
      expect(
        yield* invoke<void>(host.broker, "snapshot", {}, { tabId: unknown }).pipe(Effect.flip),
      ).toBeInstanceOf(PreviewAutomationTabNotFoundError);
      expect(
        yield* invoke<void>(host.broker, "open", {}, { tabId: unknown }).pipe(Effect.flip),
      ).toBeInstanceOf(PreviewAutomationTabNotFoundError);
    }),
  ),
);

// Another Environment's people's view of one of its tabs: an agent here works over SSH in that
// Environment, whose browser this host cannot drive.

it.effect("answers preview_open of another Environment's view without this browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;

      expect(yield* invoke(host.broker, "open", { url: foreignView })).toEqual({
        available: true,
        visible: true,
        tabId: foreignId,
        url: null,
        title: null,
        loading: false,
        view: foreignView,
        message: `Tab ${foreignId} is in the browser of another Environment (browser.vm-02.acme.lazurio.io), not of this one. The person sees it in the right panel. This Environment's preview tools cannot drive it: work in it with agent-browser on that Environment, over SSH.`,
      });
      // A person's own Environment is another one too; background work is not brought to the
      // front, and a reused or named tab does not change the answer.
      const personalId = "F".repeat(32);
      const personal = `https://browser.example-person.lazurio.io/t/${personalId}`;
      expect(
        yield* invoke(host.broker, "open", { url: personal, open: false, reuseExistingTab: false }),
      ).toMatchObject({
        tabId: personalId,
        visible: false,
        view: personal,
        message: expect.stringContaining("without coming to the front"),
      });
      expect(
        yield* invoke(host.broker, "open", { url: foreignView }, { tabId: personalId }),
      ).toMatchObject({ tabId: foreignId, visible: true });

      // Neither this Environment's browser nor its lazurio command was asked.
      expect(host.browser.connections).toHaveLength(0);
      expect(host.runs).toEqual([{ command: lazurio, args: ["browser", "link", "--json"] }]);
      // The thread's devices are told of each tab, live; no holder file records another
      // Environment's tab.
      expect(host.foreignShown).toEqual([
        { threadId, tabId: foreignId, view: foreignView, reveal: true },
        { threadId, tabId: personalId, view: personal, reveal: false },
        { threadId, tabId: foreignId, view: foreignView, reveal: true },
      ]);
      expect(host.recorded).toEqual([]);
      // The host's declaration is the strips' too.
      expect(host.declarations).toEqual(["https://browser.example.test"]);
    }),
  ),
);

it.effect("refuses to drive another Environment's tab, and preview_open comes back here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: declared,
        window: () => {
          host.browser.addPage(threadWindow, "https://example.test/");
          return windowAnswer(threadWindow, true);
        },
      });
      yield* host.registered;
      yield* invoke(host.broker, "open", { url: foreignView });

      // Named, or as the session's current tab, which the broker took from the answer.
      for (const [operation, input, tabId] of [
        ["snapshot", {}, foreignId],
        ["snapshot", {}, undefined],
        ["click", { locator: "text=Go" }, undefined],
        ["evaluate", { expression: "document.title" }, foreignId],
        ["status", {}, undefined],
        ["navigate", { url: "https://example.test/" }, foreignId],
        ["resize", { mode: "fill" }, undefined],
        ["open", {}, foreignId],
      ] as const) {
        const error = yield* invoke<void>(
          host.broker,
          operation,
          input,
          tabId === undefined ? {} : { tabId },
        ).pipe(Effect.flip);
        expect([operation, tabId, error]).toEqual([
          operation,
          tabId,
          expect.any(PreviewAutomationExecutionError),
        ]);
        expect(error.message).toBe(
          `Preview automation ${operation} failed: Tab ${foreignId} is in the browser of another Environment (browser.vm-02.acme.lazurio.io), which this Environment's preview tools cannot drive. Work in it with agent-browser on that Environment, over SSH, or call preview_open without tabId to work in this Environment's browser.`,
        );
      }
      expect(host.browser.connections).toHaveLength(0);

      // preview_open without a tab works in this Environment's browser again: the thread's window.
      expect(yield* invoke(host.broker, "open", {})).toMatchObject({ tabId: threadWindow });
      yield* invoke(host.broker, "snapshot", {});
      expect(host.browser.pages.get(threadWindow)?.log).toEqual([
        "snapshot started",
        "snapshot done",
      ]);
      // Its tab does not load another Environment's view, which would sign this browser in there.
      const navigation = yield* invoke<void>(host.broker, "navigate", { url: foreignView }).pipe(
        Effect.flip,
      );
      expect(navigation).toBeInstanceOf(PreviewAutomationExecutionError);
      expect(navigation.message).toContain(
        `${foreignView} is in another Environment's browser (browser.vm-02.acme.lazurio.io), which this Environment's browser does not load.`,
      );
      expect(host.browser.pages.get(threadWindow)?.log).toEqual([
        "snapshot started",
        "snapshot done",
      ]);
    }),
  ),
);

/** An Environment that declares its own view on a Lazurio origin. */
const declaredOnLazurio: CliAnswer = {
  code: 0,
  stdout: JSON.stringify({
    kind: "browser-link",
    session: null,
    link: "https://browser.vm-01.acme.lazurio.io/",
  }),
};

it.effect(
  "opens a view of this Environment's own browser as the tab it shows, and never loads it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ownView = `https://browser.vm-01.acme.lazurio.io/t/${personTab}`;
        const host = yield* startHost({ link: declaredOnLazurio });
        host.browser.addPage(personTab, "https://person.example.test/");
        yield* host.registered;

        const answer = yield* invoke(host.broker, "open", { url: ownView });
        expect(answer).toMatchObject({
          tabId: personTab,
          url: "https://person.example.test/",
          view: ownView,
        });
        expect(answer).not.toHaveProperty("message");
        expect(host.browser.pages.get(personTab)?.log).toEqual([]);
        expect(host.runs.filter((run) => run.args[1] === "window")).toEqual([]);

        expect(yield* host.pages.open(otherThreadId, ownView)).toBe(personTab);
        expect(host.browser.opened).toEqual([]);
        expect(host.held).toEqual([{ threadId: otherThreadId, tabId: personTab }]);

        // Navigating there is refused, as for every address on a view host (the F50 table below).
        const navigation = yield* invoke<void>(host.broker, "navigate", { url: ownView }).pipe(
          Effect.flip,
        );
        expect(navigation.message).toContain("this browser does not load inside itself");
        expect(host.browser.pages.get(personTab)?.log).toEqual([]);
        expect(host.browser.opened).toEqual([]);

        // The bare origin, with or without its `/`, is a new tab that loads nothing, even where
        // the thread has a tab open; navigating to it is still refused.
        for (const address of [
          "https://browser.vm-01.acme.lazurio.io",
          "https://browser.vm-01.acme.lazurio.io/",
        ]) {
          const opened = host.browser.opened.length;
          const answer = yield* invoke<{ readonly tabId: string; readonly view?: string }>(
            host.broker,
            "open",
            { url: address },
          );
          expect(answer.tabId).not.toBe(personTab);
          expect(answer.view).toBe(`https://browser.vm-01.acme.lazurio.io/t/${answer.tabId}`);
          const paged = yield* host.pages.open(otherThreadId, address);
          expect(paged).not.toBe(answer.tabId);
          expect(host.browser.opened.slice(opened)).toEqual([undefined, undefined]);
          expect(host.held).toContainEqual({ threadId: otherThreadId, tabId: paged });
          const refused = yield* invoke<void>(host.broker, "navigate", { url: address }).pipe(
            Effect.flip,
          );
          expect(refused.message).toContain("this browser does not load inside itself");
        }
        expect(host.browser.pages.get(personTab)?.log).toEqual([]);
      }),
    ),
);

// F50 point 2 takes a view's tab id in either case and keeps it in upper case, as Chromium writes
// it: preview_open and pages.open find the tab the view shows and hand on its upper-case id.
it.effect("takes a view's tab id in either case and hands on its upper-case form", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ownView = `https://browser.vm-01.acme.lazurio.io/t/${personTab}`;
      const host = yield* startHost({ link: declaredOnLazurio });
      host.browser.addPage(personTab, "https://person.example.test/");
      yield* host.registered;

      const mixed = (id: string) =>
        [...id].map((digit, index) => (index % 2 === 0 ? digit.toLowerCase() : digit)).join("");
      for (const id of [personTab.toLowerCase(), mixed(personTab)]) {
        const address = `https://browser.vm-01.acme.lazurio.io/t/${id}`;
        expect(yield* invoke(host.broker, "open", { url: address })).toMatchObject({
          tabId: personTab,
          url: "https://person.example.test/",
          view: ownView,
        });
        expect(yield* host.pages.open(otherThreadId, address)).toBe(personTab);
      }
      expect(host.browser.opened).toEqual([]);
      expect(host.held).toEqual([
        { threadId: otherThreadId, tabId: personTab },
        { threadId: otherThreadId, tabId: personTab },
      ]);
      expect(host.browser.pages.get(personTab)?.log).toEqual([]);

      for (const id of [foreignId.toLowerCase(), mixed(foreignId)]) {
        const address = `https://browser.vm-02.acme.lazurio.io/t/${id}`;
        expect(yield* invoke(host.broker, "open", { url: address })).toMatchObject({
          tabId: foreignId,
          view: foreignView,
        });
        // pages.open opens only this Environment's tabs.
        expect((yield* Effect.flip(host.pages.open(threadId, address))).reason).toBe(
          "invalid-request",
        );
      }
      expect(host.foreignShown).toEqual([
        { threadId, tabId: foreignId, view: foreignView, reveal: true },
        { threadId, tabId: foreignId, view: foreignView, reveal: true },
      ]);
      // The foreign tab is known by the id the answer handed on, so driving it fails as another's.
      const driven = yield* invoke<void>(host.broker, "snapshot", {}, { tabId: foreignId }).pipe(
        Effect.flip,
      );
      expect(driven.message).toContain("is in the browser of another Environment");
      expect(host.browser.opened).toEqual([]);
    }),
  ),
);

// LazurioPlatform C20: a page of the person's Lazurio account never loads in this browser; the agent
// is told to give the person the link, without the credentials an address may carry.
it.effect("refuses a page only the person's own browser opens, before touching the browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: declaredOnLazurio,
        window: () => windowAnswer(threadWindow, true),
      });
      yield* host.registered;
      const launchpad = "https://launchpad.vm-01.acme.lazurio.io/integrations/app/neon";
      for (const [given, address] of [
        [launchpad, launchpad],
        ["https://user:secret@Dashboard.lazurio.ai/x", "https://dashboard.lazurio.ai/x"],
        ["https://vm-01.acme.lazurio.io/", "https://vm-01.acme.lazurio.io/"],
        ["https://launchpad.vm-02.acme.lazurio.io/", "https://launchpad.vm-02.acme.lazurio.io/"],
      ] as const) {
        for (const [operation, input] of [
          ["open", { url: given }],
          ["navigate", { url: given }],
          ["navigate", { target: { kind: "url", url: given } }],
        ] as const) {
          const refused = yield* invoke<void>(host.broker, operation, input).pipe(Effect.flip);
          expect(refused).toMatchObject({
            reason: `${address} opens only in the person's own browser, never in this Environment's browser, which holds no Lazurio account. Give the person this link to open themselves.`,
          });
        }
        expect((yield* Effect.flip(host.pages.open(otherThreadId, given))).reason).toBe(
          "invalid-request",
        );
      }
      // A view host's own refusal (F50 point 2) names the address without its credentials too.
      for (const [given, shown] of [
        [`https://user:secret@${ownHost}/t/${personTab}?x`, `https://${ownHost}/t/${personTab}?x`],
        [
          "https://user:secret@browser.vm-02.acme.lazurio.io/",
          "https://browser.vm-02.acme.lazurio.io/",
        ],
      ] as const) {
        for (const [operation, input] of [
          ["open", { url: given }],
          ["navigate", { url: given }],
          ["navigate", { target: { kind: "url", url: given } }],
        ] as const) {
          const refused = yield* invoke<void>(host.broker, operation, input).pipe(Effect.flip);
          expect(refused).toMatchObject({ reason: expect.stringContaining(`${shown} is`) });
          expect(JSON.stringify(refused)).not.toContain("secret");
        }
      }
      expect(host.browser.connections).toHaveLength(0);
      expect(host.runs.filter((run) => run.args[1] === "window")).toEqual([]);
    }),
  ),
);

it.effect("pages.open enforces LazurioPlatform C20 across the own-browser vectors", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: {
          code: 0,
          stdout: `${JSON.stringify({
            kind: "browser-link",
            link: "https://browser.vm-01.example.lazurio.io/",
          })}\n`,
        },
      });
      yield* host.registered;
      const cases = ownBrowserVectors.cases.filter(
        (entry) => entry.call === "ownBrowserAddress" && entry.args[1] === "vm-01.example",
      );
      expect(cases.length).toBeGreaterThan(20);
      for (const entry of cases) {
        const candidate = entry.args[0];
        if (typeof candidate !== "string") continue;
        // A bare host without a scheme is normalized to https:// by normalizePreviewUrl, so
        // openPage refuses it as a C20 account host as well.
        const expectsOwnBrowser =
          entry.expect !== null || candidate === "launchpad.vm-01.example.lazurio.io";
        const isAllowedHttp =
          !expectsOwnBrowser &&
          (candidate.startsWith("http://") || candidate.startsWith("https://"));
        const openedBefore = host.browser.opened.length;
        const result = yield* host.pages.open(otherThreadId, candidate).pipe(Effect.result);
        if (isAllowedHttp) {
          expect(result._tag, entry.name).toBe("Success");
          expect(host.browser.opened.length, entry.name).toBe(openedBefore + 1);
        } else {
          expect(result, entry.name).toEqual(
            Result.fail(expect.objectContaining({ reason: "invalid-request" })),
          );
          expect(host.browser.opened.length, entry.name).toBe(openedBefore);
        }
      }
    }),
  ),
);

it.effect.each(contractCases)("takes $address as F50 point 2 does", ({ address, takes }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: declaredOnLazurio,
        window: () => {
          host.browser.addPage(threadWindow, null);
          return windowAnswer(threadWindow, true);
        },
      });
      host.browser.addPage(personTab, "https://person.example.test/");
      yield* host.registered;
      // Navigating is asked first, of a thread without a tab, which still gets the advice.
      const navigated = yield* invoke<unknown>(host.broker, "navigate", { url: address }).pipe(
        Effect.result,
      );
      const navigatedTo = yield* invoke<unknown>(host.broker, "navigate", {
        target: { kind: "url", url: address },
      }).pipe(Effect.result);
      const opened = yield* invoke<{ readonly tabId: string; readonly view?: string }>(
        host.broker,
        "open",
        { url: address },
      ).pipe(Effect.result);
      const paged = yield* host.pages.open(otherThreadId, address).pipe(Effect.result);
      const windowRuns = host.runs.filter((run) => run.args[1] === "window");

      const refusedOn = (viewHost: string) =>
        viewHost === ownHost
          ? `is this Environment's own browser view (${viewHost}), which this browser does not load inside itself`
          : `in another Environment's browser (${viewHost}), which this Environment's browser does not load`;
      const refusal = (on: string) =>
        Result.fail(expect.objectContaining({ message: expect.stringContaining(refusedOn(on)) }));
      // By `url` and by `target.url` alike.
      const expectNavigated = (expected: unknown) =>
        expect([navigated, navigatedTo]).toEqual([expected, expected]);
      const nothingTouched = () => {
        expect(host.browser.connections).toHaveLength(0);
        expect(windowRuns).toEqual([]);
        expect(paged).toEqual(Result.fail(expect.objectContaining({ reason: "invalid-request" })));
      };
      if (takes === "new tab") {
        const tabId = Result.getOrThrow(opened).tabId;
        expect(tabId).not.toBe(personTab);
        expect(Result.getOrThrow(opened).view).toBe(`https://${ownHost}/t/${tabId}`);
        expect(Result.getOrThrow(paged)).not.toBe(tabId);
        expect(host.browser.opened).toEqual([undefined, undefined]);
        expectNavigated(refusal(ownHost));
        expect(windowRuns).toEqual([]);
      } else if (takes === "own tab") {
        expect(Result.getOrThrow(opened)).toMatchObject({
          tabId: personTab,
          view: `https://${ownHost}/t/${personTab}`,
        });
        expect(paged).toEqual(Result.succeed(personTab));
        expect(host.browser.opened).toEqual([]);
        expectNavigated(refusal(ownHost));
        expect(windowRuns).toEqual([]);
      } else if (takes === "invalid") {
        expect(opened).toEqual(Result.fail(expect.any(PreviewAutomationExecutionError)));
        expectNavigated(Result.fail(expect.any(PreviewAutomationExecutionError)));
        nothingTouched();
      } else if ("foreign" in takes) {
        expect(Result.getOrThrow(opened)).toMatchObject({
          tabId: takes.foreign.slice(-32),
          view: takes.foreign,
        });
        expect(host.foreignShown).toEqual([
          { threadId, tabId: takes.foreign.slice(-32), view: takes.foreign, reveal: true },
        ]);
        expectNavigated(refusal(new URL(takes.foreign).hostname));
        nothingTouched();
      } else if ("refused" in takes) {
        expect(opened).toEqual(refusal(takes.refused));
        expectNavigated(refusal(takes.refused));
        expect(host.foreignShown).toEqual([]);
        nothingTouched();
      } else {
        expectNavigated(Result.fail(expect.any(PreviewAutomationTabNotFoundError)));
        expect(Result.getOrThrow(opened).tabId).toBe(threadWindow);
        expect(windowRuns.map((run) => run.args.slice(4, 6))).toEqual([["--url", takes.loads]]);
        yield* invoke(host.broker, "navigate", { url: address });
        expect(host.browser.pages.get(threadWindow)?.log).toEqual([
          "settle",
          `navigate ${takes.loads}`,
        ]);
        expect(paged).toEqual(Result.succeed(expect.any(String)));
        expect(host.browser.opened).toEqual([takes.loads]);
      }
      // The person's tab is never loaded or driven.
      expect(host.browser.pages.get(personTab)?.log).toEqual([]);
    }),
  ),
);

// What the MCP server sends as preview_open's structured content: the tool's success schema.
const encodeOpenResult = Schema.encodeUnknownEffect(
  PreviewStandardToolkit.tools.preview_open.successSchema,
);

it.effect("hands the agent the other Environment's view and what to do there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;

      const answer = yield* invoke(host.broker, "open", { url: foreignView });

      expect(yield* encodeOpenResult(answer)).toMatchObject({
        tabId: foreignId,
        visible: true,
        view: foreignView,
        message: expect.stringContaining("work in it with agent-browser on that Environment"),
      });
    }),
  ),
);

it.effect(
  "hands the agent this Environment's view of every tab preview_open opens, for a person without the panel",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* startHost({
          link: declared,
          window: () => {
            host.browser.addPage(threadWindow, "https://example.test/");
            return windowAnswer(threadWindow, true);
          },
        });
        host.browser.addPage(personTab, "https://person.example.test/");
        yield* host.registered;
        const viewOf = (tabId: string) => `https://browser.example.test/t/${tabId}`;

        // The thread's own window, a tab handed over by its id, and another window.
        const own = yield* invoke<{ readonly view?: string }>(host.broker, "open", {});
        expect(own.view).toBe(viewOf(threadWindow));
        const handedOver = yield* invoke<{ readonly view?: string }>(
          host.broker,
          "open",
          {},
          { tabId: personTab },
        );
        expect(handedOver.view).toBe(viewOf(personTab));
        const another = yield* invoke<{ readonly tabId: string; readonly view?: string }>(
          host.broker,
          "open",
          { url: "https://another.example.test/", reuseExistingTab: false },
        );
        expect(another.view).toBe(viewOf(another.tabId));
        // Background work too: the person may still want the address.
        expect(
          (yield* invoke<{ readonly view?: string }>(host.broker, "open", { open: false })).view,
        ).toBe(viewOf(another.tabId));
        // The view survives preview_open's result encoding, and only open answers with it.
        expect(yield* encodeOpenResult(own)).toMatchObject({
          tabId: threadWindow,
          view: viewOf(threadWindow),
        });
        expect(yield* encodeOpenResult(own)).not.toHaveProperty("message");
        expect(yield* invoke(host.broker, "status", {})).not.toHaveProperty("view");
      }),
    ),
);

it.effect("answers preview_open without a view where the Environment names none", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({
        link: { code: 0, stdout: JSON.stringify({ kind: "browser-link", session: null }) },
        window: () => {
          host.browser.addPage(threadWindow, "https://example.test/");
          return windowAnswer(threadWindow, true);
        },
      });
      yield* host.registered;

      const status = yield* invoke(host.broker, "open", {});
      expect(status).toMatchObject({ tabId: threadWindow, visible: true });
      expect(status).not.toHaveProperty("view");
    }),
  ),
);

it.effect("asks for preview_open when the thread has no tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;

      const error = yield* invoke<void>(host.broker, "click", { x: 1, y: 1 }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationTabNotFoundError);
      expect(error.message).toContain("Call preview_open first.");
    }),
  ),
);

it.effect.each([
  { operation: "resize", alternative: "person's view" },
  { operation: "setColorScheme", alternative: "headless browser" },
  { operation: "dialog", alternative: "Ask the person to answer it" },
  { operation: "recordingStart", alternative: "preview_snapshot" },
  { operation: "recordingStop", alternative: "preview_snapshot" },
] as const)("answers $operation with what to do instead", ({ operation, alternative }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      yield* host.registered;

      const error = yield* invoke<void>(host.broker, operation, {}).pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationExecutionError);
      // The host has upstream's server browser id, so its own words reach the agent.
      expect(error).toMatchObject({ reason: expect.stringContaining(alternative) });
      expect(error.message).toContain(alternative);
    }),
  ),
);

it.effect("runs one operation at a time in a tab and lets other tabs work meanwhile", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      const busy = host.browser.addPage(threadWindow);
      const other = host.browser.addPage(personTab);
      yield* host.registered;
      const click = { started: gate(), release: gate() };
      busy.holds.push({ started: click.started, release: click.release.promise });

      const first = yield* invoke(
        host.broker,
        "click",
        { x: 1, y: 1 },
        { tabId: threadWindow },
      ).pipe(Effect.forkScoped);
      yield* Effect.promise(() => click.started.promise);
      const second = yield* invoke(
        host.broker,
        "type",
        { text: "queued" },
        { tabId: threadWindow, thread: otherThreadId },
      ).pipe(Effect.forkScoped);
      // The host has the type request before another tab's work starts and ends.
      yield* host.delivered("type");
      yield* invoke(host.broker, "press", { key: "Tab" }, { tabId: personTab });

      expect(other.log).toEqual(["press started", "press done"]);
      expect(busy.log).toEqual(["click started"]);
      click.release.open();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(busy.log).toEqual(["click started", "click done", "type started", "type done"]);
    }),
  ),
);

it.effect("connects again after the browser connection ended", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      host.browser.addPage(personTab);
      yield* host.registered;
      yield* invoke(host.broker, "evaluate", { expression: "1" }, { tabId: personTab });
      expect(host.browser.connections).toHaveLength(1);

      // The Environment browser restarted, or its DevTools connection dropped.
      const [first] = host.browser.connections;
      first!.end();
      yield* Effect.promise(() => first!.closed);

      expect(
        yield* invoke(host.broker, "evaluate", { expression: "2" }, { tabId: personTab }),
      ).toEqual({ expression: "2" });
      expect(host.browser.connections).toHaveLength(2);
    }),
  ),
);

it.effect("says why the Environment browser does not answer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      host.browser.failNextConnect(new Error("connect ECONNREFUSED 127.0.0.1:9222\nCall log: …"));
      yield* host.registered;

      const error = yield* invoke<void>(host.broker, "snapshot", {}, { tabId: personTab }).pipe(
        Effect.flip,
      );

      expect(error).toBeInstanceOf(PreviewAutomationExecutionError);
      expect(error.message).toBe(
        "Preview automation snapshot failed: The Environment browser does not answer on its DevTools port (connect ECONNREFUSED 127.0.0.1:9222). Run lazurio doctor.",
      );
      // The next operation tries again.
      host.browser.addPage(personTab);
      yield* invoke(host.broker, "snapshot", {}, { tabId: personTab });
      expect(host.browser.connections).toHaveLength(1);
    }),
  ),
);

it.effect("answers a slow operation with a timeout before the broker gives up on the host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      const page = host.browser.addPage(personTab);
      yield* host.registered;
      const stuck = { started: gate(), release: gate() };
      page.holds.push({ started: stuck.started, release: stuck.release.promise });

      const slow = yield* invoke<void>(
        host.broker,
        "waitFor",
        { text: "never" },
        { tabId: personTab, timeoutMs: 2_000 },
      ).pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => stuck.started.promise);
      yield* TestClock.adjust("1800 millis");

      const timeout = yield* Fiber.join(slow);
      expect(timeout).toBeInstanceOf(PreviewAutomationTimeoutError);
      // The host answered: a timeout of the broker's own carries no remote tag and drops the host.
      expect(timeout).toMatchObject({ remoteTag: "PreviewAutomationTimeoutError" });
      expect(yield* invoke(host.broker, "status", {})).toMatchObject({ available: true });
      stuck.release.open();
    }),
  ),
);

it.effect("answers preview_open within 60 s, though the broker would wait 660 s for it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // `lazurio browser window` never finishes.
      const host = yield* startHost({ link: declared, window: () => "hang" });
      yield* host.registered;

      const opening = yield* invoke<void>(host.broker, "open", {}).pipe(
        Effect.flip,
        Effect.forkScoped,
      );
      yield* host.delivered("open");
      yield* TestClock.adjust("60 seconds");

      const timeout = yield* Fiber.join(opening);
      expect(timeout).toBeInstanceOf(PreviewAutomationTimeoutError);
      // The host answered, inside the broker's own budget for a preferred host's open, so the
      // broker keeps the host.
      expect(timeout).toMatchObject({
        remoteTag: "PreviewAutomationTimeoutError",
        timeoutMs: 660_000,
      });
      expect(yield* invoke(host.broker, "status", {})).toMatchObject({ available: true });
    }),
  ),
);

it.effect("hovers, selects, drags and uploads in a tab, through the page engine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      const page = host.browser.addPage(personTab);
      yield* host.registered;
      const options = { tabId: personTab };

      yield* invoke(host.broker, "hover", { locator: "text=Menu" }, options);
      const select = { locator: "role=combobox", values: ["second"] };
      expect(yield* invoke(host.broker, "select", select, options)).toEqual(select);
      yield* invoke(host.broker, "drag", { source: "#card", target: "#lane" }, options);
      yield* invoke(
        host.broker,
        "upload",
        { locator: "input[type=file]", paths: [`${home}/report.pdf`] },
        options,
      );

      expect(page.log).toEqual([
        "hover started",
        "hover done",
        "select started",
        "select done",
        "drag started",
        "drag done",
        "upload started",
        "upload done",
      ]);
    }),
  ),
);

it.effect("lets go of a tab for the thread on close, and leaves the tab open", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared });
      host.browser.addPage(personTab);
      yield* host.registered;
      yield* invoke(host.broker, "open", {}, { tabId: personTab });

      expect(yield* invoke(host.broker, "close", {}, { tabId: personTab })).toEqual({});

      // As the person's ×: the thread's strip lets go of it, and the tab stays for others.
      expect(host.released).toEqual([{ threadId, tabId: personTab }]);
      expect(host.browser.pages.has(personTab)).toBe(true);
      expect(host.reported.at(-1)).toMatchObject({ liveTabs: [] });
    }),
  ),
);

/** The real strips on a runtime directory of their own, where only `threadId` lives. */
const realStrips = (runtime: string) =>
  Effect.map(
    Layer.build(
      ThreadTabs.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ThreadLifecycle,
            ThreadLifecycle.of({
              ready: Effect.void,
              events: Stream.never,
              liveThread: (thread) =>
                Effect.succeed(
                  thread === threadId ? Option.some({ id: threadId, title: "Web" }) : Option.none(),
                ),
              liveThreads: Effect.succeed([{ id: threadId, title: "Web" }]),
            }),
          ),
        ),
        Layer.provide(Layer.succeed(HostProcess.Environment, { XDG_RUNTIME_DIR: runtime })),
        Layer.provide(
          Layer.succeed(ThreadTabs.ThreadTabsSeams, {
            epoch: "epoch-1",
            bootClock: async () => ({ boot: "6f2c1d0e-1a2b-4c3d-8e4f-5a6b7c8d9e0f", at: 100 }),
            watch: () => ({ retry: () => undefined, stop: () => undefined }),
          }),
        ),
      ),
    ),
    (context) => Context.get(context, ThreadTabs.ThreadTabs),
  );

// Lazurio/t3code#200: the thread's tabs live in its strip, which upstream's preview list never saw.
it.effect(
  "t3_preview_list and t3_preview_close work on the thread's strip and its holder file",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runtime = yield* fs.makeTempDirectoryScoped({ prefix: "t3-environment-browser-" });
        const holderFile = `${runtime}/lazurio-browser/holders/${agentBrowserSessionName(threadId)}.json`;
        const host = yield* startHost({ link: declared, strips: yield* realStrips(runtime) });
        yield* host.registered;
        const opened: Array<string> = [];
        for (const page of ["a", "b", "c"]) {
          const status = yield* invoke<{ readonly tabId: string }>(host.broker, "open", {
            url: `http://localhost:3000/${page}`,
            reuseExistingTab: false,
            open: false,
          });
          host.browser.pages.get(status.tabId)!.title = `Page ${page}`;
          opened.push(status.tabId);
        }

        const manager = yield* Preview.make.pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-environment-browser-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        const dependencies = Layer.mergeAll(
          Layer.succeed(PreviewAutomationBroker.PreviewAutomationBroker, host.broker),
          Layer.succeed(Preview.PreviewManager, manager),
          Layer.succeed(McpInvocationContext.McpInvocationContext, scopeOf(threadId)),
          Layer.succeed(EnvironmentBrowserTabs, host.stripTabs),
          McpToolAccessTestkit.liveThreadsLayer,
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              enableAgentBrowserAccess: true,
            }),
          }),
        );
        const toolkit = yield* PreviewControlsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const call = (name: "t3_preview_list" | "t3_preview_close", input: object) =>
          toolkit.handle(name, input as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((results) => results.at(-1)?.result as Record<string, unknown>),
            Effect.provide(dependencies),
          );
        const listed = (tabIds: ReadonlyArray<string>) => ({
          sessions: tabIds.map((tabId) => ({
            threadId,
            tabId,
            navStatus: {
              _tag: "Success",
              url: `http://localhost:3000/${"abc"[opened.indexOf(tabId)]}`,
              title: `Page ${"abc"[opened.indexOf(tabId)]}`,
            },
            runtime: "server",
            view: `https://browser.example.test/t/${tabId}`,
          })),
          nextCursor: null,
        });
        const holderTabs = Effect.map(
          fs.readFileString(holderFile),
          (text) => (JSON.parse(text) as { readonly tabs: ReadonlyArray<string> }).tabs,
        );

        expect(yield* call("t3_preview_list", {})).toMatchObject(listed(opened));
        expect(yield* holderTabs).toEqual(opened);

        expect(yield* call("t3_preview_close", { tabId: opened[1] })).toEqual({});
        const kept = [opened[0]!, opened[2]!];
        expect(yield* call("t3_preview_list", {})).toMatchObject(listed(kept));
        expect(yield* holderTabs).toEqual(kept);
        // preview_status lists the same strip; the window stays for whoever else views it.
        expect(yield* invoke(host.broker, "status", {})).toMatchObject({
          tabs: kept.map((tabId) => ({ tabId })),
        });
        expect(host.browser.pages.has(opened[1]!)).toBe(true);

        // A tab the thread does not hold is an error, not a quiet {}.
        expect(yield* call("t3_preview_close", { tabId: opened[1] })).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
        });
        expect(yield* holderTabs).toEqual(kept);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("never registers off a Lazurio Environment, even where a browser is declared", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* startHost({ link: declared, lazurio: false });
      yield* Effect.yieldNow;
      yield* TestClock.adjust("60 seconds");

      expect(yield* invoke<void>(host.broker, "status", {}).pipe(Effect.flip)).toBeInstanceOf(
        PreviewAutomationNoAvailableHostError,
      );
      // Upstream's server browser serves T3's tools there: lazurio is never asked, and the
      // threads' strips stay off.
      expect(host.runs).toEqual([]);
      expect(host.registrations).toEqual([]);
      expect(host.declarations).toEqual([undefined]);
    }),
  ),
);
