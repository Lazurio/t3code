import { createMemoryHistory } from "@tanstack/react-router";
import { RunId, WS_METHODS, type OrchestrationV2Command } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// Lazurio/t3code#353: in Buddy's window on an Organization's Application every message carries the
// Application's routing, a `lazurio-page` record whose window is `production`, and the server
// projects it for the provider whatever the text says. These cases once lost it: a message with
// only an attachment, `/side`, and a queued message whose edit removed the page's reference.

const APPLICATION = "https://deals.acme.lazurio.app";
const PROD_WINDOW = { kind: "production", application: "deals", organization: "acme" } as const;
const PROD_LINE = "- Okno: PROD, Aplikace „deals“ Organizace acme";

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
      return config === null ? config : { ...config, lazurioBuddyOrigin: window.location.origin };
    }) as never,
  };
});

// The page around Buddy's window is the Application, as the browser checked its origin. Its
// context never arrives, so the routing comes from the origin alone (`productionRecordOf`).
vi.mock(import("./buddySurfaceFrame"), async (original) => ({
  ...(await original()),
  buddyHostOfWindow: (() => APPLICATION) as never,
}));

// The server's own projection, run on what the browser sent. The web project cannot import the
// server's sources (its composite project lists only its own files), so the module comes through
// Vite; its message clients would pull the whole server in and play no part in a page's block.
vi.mock("../../../server/src/lazurio/messageClients.ts", () => ({
  MessageClients: {},
  messageOriginLine: () => null,
}));
type BuddyPrompt = {
  readonly buddyProviderText: (input: {
    readonly text: string;
    readonly records: ReadonlyArray<unknown>;
  }) => string;
};
const serverPrompt = import.meta.glob<BuddyPrompt>("../../../server/src/lazurio/buddyPrompt.ts");

/** What the provider gets for a message's text and context, as the server projects it. */
async function providerText(message: {
  readonly text: string;
  readonly context?: { readonly records: ReadonlyArray<unknown> } | undefined;
}): Promise<string> {
  const load = Object.values(serverPrompt)[0];
  if (load === undefined) throw new Error("apps/server/src/lazurio/buddyPrompt.ts is missing");
  const { buddyProviderText } = await load();
  return buddyProviderText({ text: message.text, records: message.context?.records ?? [] });
}

const prodRecord = expect.objectContaining({
  kind: "lazurio-page",
  payload: expect.objectContaining({ window: PROD_WINDOW }),
});

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

const editor = () => page.getByTestId("composer-editor");

async function pasteImage() {
  await userEvent.click(editor());
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor()
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
}

/** Buddy's thread in his window on the Application, its composer showing the Application's chip. */
async function openBuddysThread(name: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${name}`] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${name}.`)).toBeVisible();
  // useBuddyPage gives the Application's record: its chip names it, and it cannot be removed.
  await expect.element(page.getByText("PROD deals", { exact: true })).toBeVisible();
  return app;
}

function sentMessage(
  match: (command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>) => boolean,
) {
  const found = dispatchedCommands().find(
    (command): command is Extract<OrchestrationV2Command, { type: "message.dispatch" }> =>
      command.type === "message.dispatch" && match(command),
  );
  if (found === undefined) throw new Error("No such message.dispatch yet");
  return found;
}

describe("Buddy's window on an Application: every message carries its routing (Lazurio/t3code#353)", () => {
  it("a message with only an image", async () => {
    using _environment = installFakeEnvironment([threadWithHistory("buddy-attachment", 1)], {
      acceptCommands: true,
    });
    await page.viewport(1400, 900);
    await using _app = await openBuddysThread("buddy-attachment");
    using _uploads = acceptAttachmentUploads();

    await pasteImage();
    expect(editor().element().textContent).toBe("");
    await userEvent.keyboard("{Enter}");

    const message = await vi.waitFor(() =>
      sentMessage((command) => command.threadId === "buddy-attachment"),
    );
    expect(message.attachments).toEqual([expect.objectContaining({ type: "image" })]);
    expect(message.context?.records ?? []).toContainEqual(prodRecord);
    expect(await providerText(message)).toContain(PROD_LINE);
  });

  it("a question to a side chat with /side", async () => {
    using _environment = installFakeEnvironment([threadWithHistory("buddy-side", 1)], {
      acceptCommands: true,
    });
    await page.viewport(1400, 900);
    await using _app = await openBuddysThread("buddy-side");

    await userEvent.click(editor());
    await insertText("/side Co je na této stránce?");
    await userEvent.keyboard("{Enter}");

    // `/side` forks Buddy's thread and sends the question to the fork.
    const fork = await vi.waitFor(() => {
      const found = dispatchedCommands().find(
        (command): command is Extract<OrchestrationV2Command, { type: "thread.fork" }> =>
          command.type === "thread.fork" && command.sideChat === true,
      );
      if (found === undefined) throw new Error("No side chat yet");
      return found;
    });
    expect(fork.sourceThreadId).toBe("buddy-side");
    const message = await vi.waitFor(() =>
      sentMessage((command) => command.threadId === fork.targetThreadId),
    );
    expect(message.text).toBe("Co je na této stránce?");
    expect(message.context?.records ?? []).toContainEqual(prodRecord);
    expect(await providerText(message)).toContain(PROD_LINE);
  });

  it("a queued message whose edit removed the page's reference", async () => {
    const thread = threadWithHistory("buddy-queued", 1);
    const [answered] = thread.runs;
    // Buddy still works on the first question, so the next one waits in the queue.
    const busy = { ...thread, runs: [{ ...answered!, status: "running" as const }] };
    using _environment = installFakeEnvironment([busy], { acceptCommands: true });
    await page.viewport(1400, 900);
    await using _app = await openBuddysThread("buddy-queued");

    await userEvent.click(editor());
    await insertText("Kdo je zákazník?");
    await userEvent.keyboard("{Enter}");
    const sent = await vi.waitFor(() => sentMessage((command) => command.threadId === thread.id));
    // The text refers to the page, as every message with text from Buddy's window does.
    expect(sent.text).toContain("lazurio-page");
    expect(sent.context?.records ?? []).toContainEqual(prodRecord);

    // The server queues the message as it was sent.
    const queuedRun = {
      ...answered!,
      id: RunId.make("buddy-queued-run-1"),
      ordinal: 2,
      userMessageId: sent.messageId,
      status: "queued" as const,
      activeAttemptId: null,
      startedAt: null,
      completedAt: null,
    };
    await act(async () => {
      await emitThreadEvent(thread.id, { type: "run.created", payload: queuedRun });
      await emitThreadEvent(thread.id, {
        type: "message.updated",
        payload: {
          id: sent.messageId,
          threadId: thread.id,
          runId: queuedRun.id,
          nodeId: null,
          role: "user",
          text: sent.text,
          ...(sent.context === undefined ? {} : { context: sent.context }),
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: queuedRun.requestedAt,
          updatedAt: queuedRun.requestedAt,
        },
      });
    });

    // The person edits the queued message and writes it anew, without the page's reference.
    await page.getByRole("button", { name: "Edit queued message" }).click();
    // The reference shows as the page's chip in the text.
    await expect.element(editor()).toHaveTextContent("Kdo je zákazník? PROD deals");
    await userEvent.click(editor());
    await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
    await insertText("Kdo je teď zákazník?");
    await userEvent.keyboard("{Enter}");

    const edit = await vi.waitFor(() => {
      const found = dispatchedCommands().find(
        (command): command is Extract<OrchestrationV2Command, { type: "queued-run.edit" }> =>
          command.type === "queued-run.edit",
      );
      if (found === undefined) throw new Error("No saved edit yet");
      return found;
    });
    expect(edit.runId).toBe(queuedRun.id);
    // Nothing in the saved text refers to the page any more.
    expect(edit.text).toBe("Kdo je teď zákazník?");
    expect(edit.context?.records ?? []).toContainEqual(prodRecord);
    expect(await providerText(edit)).toContain(PROD_LINE);
  });
});
