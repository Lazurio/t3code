import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EnvironmentId,
  OrchestrationV2DispatchCommandError,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, fakeTimers, render } from "../../test/render";
import { receiveControlPlaneSnapshot } from "./LazurioControlPlane";
import {
  LazurioControlPlaneForm,
  __resetControlPlaneMemoryForTests,
} from "./LazurioControlPlaneForm";

function wireDispatchError(input: {
  readonly commandId: string;
  readonly message: string;
  readonly causeName: string;
  readonly causeMessage?: string;
}) {
  const cause = new Error(input.causeMessage ?? input.message);
  cause.name = input.causeName;
  return new OrchestrationV2DispatchCommandError({
    commandId: CommandId.make(input.commandId),
    commandType: "message.dispatch",
    message: input.message,
    detail: input.message,
    cause,
  });
}

interface DispatchedTurn {
  readonly environmentId: string;
  readonly input: {
    readonly commandId?: string;
    readonly threadId: string;
    readonly dispatchMode?: string;
    readonly message: { readonly messageId?: string; readonly text: string };
  };
}

interface ProjectionReadCall {
  readonly environmentId: string;
  readonly input: { readonly threadId: string };
}

const defaultTurnHandler = async (_payload: DispatchedTurn): Promise<unknown> => ({
  _tag: "Success",
});
let turnHandler = defaultTurnHandler;
const dispatchedTurns: Array<DispatchedTurn> = [];

const defaultProjectionHandler = async (_payload: ProjectionReadCall): Promise<unknown> => ({
  _tag: "Success",
  value: { messages: [], runs: [] },
});
let projectionHandler = defaultProjectionHandler;
const projectionReads: Array<ProjectionReadCall> = [];

// Disposable per-test turn interceptor so no mock state outlives the test that created it.
function interceptTurns(
  handler: (payload: DispatchedTurn) => Promise<unknown> = defaultTurnHandler,
) {
  const previous = turnHandler;
  dispatchedTurns.length = 0;
  turnHandler = handler;
  return {
    turns: dispatchedTurns,
    [Symbol.dispose]() {
      turnHandler = previous;
      dispatchedTurns.length = 0;
    },
  };
}

function interceptProjectionReads(
  handler: (payload: ProjectionReadCall) => Promise<unknown> = defaultProjectionHandler,
) {
  const previous = projectionHandler;
  projectionReads.length = 0;
  projectionHandler = handler;
  return {
    reads: projectionReads,
    [Symbol.dispose]() {
      projectionHandler = previous;
      projectionReads.length = 0;
    },
  };
}

// The form uses the snapshots below. Advancing its clock by 30 days would also replay
// the client's discovery loop against the browser test server.
vi.mock(import("../localEnvironment"), () => ({
  isLocalEnvironmentDisabled: () => true,
}));

// Sending and live projection checks reach no real server here; tests can inspect or fail both.
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async (payload: DispatchedTurn) => {
    dispatchedTurns.push(payload);
    return turnHandler(payload);
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => async (payload: ProjectionReadCall) => {
    projectionReads.push(payload);
    return projectionHandler(payload);
  },
}));

const environmentId = EnvironmentId.make("env-control-plane-form");
const long = "nejneobhospodařovávatelnějšími ";
const unbroken = `https://example.com/${"a".repeat(300)}`;

/** The worst a description may carry: 120 items, sentences of 2 KiB, unbroken text, every kind. */
const worstForm = () => ({
  schema: 1,
  title: `Ranní přehled ${long.repeat(4)}`,
  revision: "r7",
  sections: [
    {
      id: "ceka",
      title: "Čeká na vás",
      items: Array.from({ length: 120 }, (_, index) => {
        const id = `2026-11-28-a${index}`;
        const common = {
          id,
          title: `${index}. ${long.repeat(3)}${unbroken}`,
          contentDigest: `d${index}`,
        };
        switch (index % 6) {
          case 0:
            return {
              ...common,
              kind: "decision",
              note: true,
              recommended: "a",
              options: [
                { id: "a", label: long.repeat(4), sentence: "Věta ".repeat(400) },
                { id: "b", label: unbroken },
              ],
            };
          case 1:
            return {
              ...common,
              kind: "choice",
              max: 2,
              options: Array.from({ length: 12 }, (_, option) => ({
                id: `o${option}`,
                label: `${option} ${long}`,
              })),
            };
          case 2:
            return { ...common, kind: "text", placeholder: long };
          case 3:
            return {
              ...common,
              kind: "reversible",
              what: long.repeat(10),
              revertCost: long,
              revertibleUntil: "2099-01-01T00:00:00Z",
            };
          case 4:
            return {
              ...common,
              kind: "message",
              to: "Skupina",
              toKind: "group",
              channel: "whatsapp",
              text: `<script>alert(1)</script> ${"Text zprávy ".repeat(700)}`,
              links: [{ label: unbroken, url: unbroken }],
              copy: [{ label: "Kód", value: "x".repeat(1024) }],
              tags: ["zákazník", long.slice(0, 24)],
            };
          default:
            return { ...common, kind: "info", tone: "warn", detail: long.repeat(20) };
        }
      }),
    },
  ],
});

// Each test its own thread: the answers in progress are kept per thread.
async function setup(width: number, height: number, lang?: "cs" | "en") {
  const threadId = `thread-buddy-${width}${lang ?? ""}`;
  await page.viewport(width, height);
  await act(() =>
    receiveControlPlaneSnapshot(environmentId, {
      threadId,
      attachmentId: "buddy-0000000a-0000-4000-8000-00000000000a-form",
      title: "Control Plane",
      revision: "rev-a",
      form: worstForm(),
      ...(lang === undefined ? {} : { lang }),
    }),
  );
  return render(
    <div style={{ height, width: "100%" }}>
      <LazurioControlPlaneForm threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))} />
    </div>,
    // The form's links open in a new tab; nothing navigates inside the app.
    { router: false },
  );
}

describe("the Control Plane form in a real browser", () => {
  it.each([
    [390, 844],
    [1280, 800],
  ] as const)(
    "shows a message of 8 KiB whole before its wording is approved or edited, at %i px",
    async (width, height) => {
      const threadId = `thread-buddy-message-${width}`;
      await page.viewport(width, height);
      const wording = `Ahoj týme Kompas,\n${"tohle je dlouhé smyšlené znění zprávy. ".repeat(210)}\nKonec zprávy.`;
      await act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-00000012-0000-4000-8000-000000000012-${width}-form`,
          title: "Control Plane",
          revision: "rev-m",
          form: {
            schema: 1,
            title: "Zprávy",
            revision: "rev-m",
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "m1",
                    kind: "message",
                    title: "Zpráva týmu Kompas",
                    contentDigest: "dm1",
                    to: "Tým Kompas",
                    toKind: "group",
                    channel: "email",
                    subject: "Zítřek",
                    attachments: ["plan.pdf"],
                    text: wording,
                    sendWhen: "dnes v 17:00",
                    messageDigest: "abc123",
                  },
                ],
              },
            ],
          },
        }),
      );
      await using screen = await render(
        <div style={{ height, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );
      expect(wording.length).toBeGreaterThan(8000);
      const form = document.querySelector<HTMLElement>("[data-lazurio-control-plane-form]")!;
      expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
      await expect.element(screen.getByText("Tým Kompas · a group · Email")).toBeVisible();
      // The card shows the wording whole, with nothing to unfold, and the answer under its end.
      const quote = document.querySelector<HTMLElement>(
        "[data-lazurio-control-plane-form] blockquote",
      )!;
      const text = quote.querySelector("p")!;
      expect(text.textContent).toBe(wording);
      expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight);
      await expect
        .element(screen.getByRole("button", { name: "Whole wording" }))
        .not.toBeInTheDocument();
      expect(
        screen.getByRole("radio", { name: "Approve the wording" }).element().getBoundingClientRect()
          .top,
      ).toBeGreaterThanOrEqual(quote.getBoundingClientRect().bottom);
      // Approve: "What will be sent" names the digest and shows the whole wording.
      await userEvent.click(screen.getByRole("radio", { name: "Approve the wording" }));
      await userEvent.click(screen.getByRole("button", { name: "What will be sent" }));
      await expect
        .element(screen.getByRole("region", { name: "Wording to approve: Zpráva týmu Kompas" }))
        .toBeVisible();
      const sent = document.querySelector("[data-lazurio-control-plane-form] pre")?.textContent;
      expect(sent).toContain("- [m1] Zpráva týmu Kompas: Approve the wording (digest abc123).");
      expect(
        screen.getByRole("region", { name: "Wording to approve: Zpráva týmu Kompas" }).element()
          .textContent,
      ).toContain("Konec zprávy.");
      const bar = document.querySelector<HTMLElement>("[data-lazurio-control-plane-bar]")!;
      expect(bar.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      // Edit: the field starts from the wording; the edited wording is what is shown and sent.
      await userEvent.click(screen.getByRole("button", { name: "Back" }));
      await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
      const field = screen.getByRole("textbox", { name: "Edited wording: Zpráva týmu Kompas" });
      await expect.element(field).toHaveValue(wording);
      await userEvent.clear(field);
      await userEvent.type(field, "Ahoj, začínáme v 10:00.");
      await userEvent.click(screen.getByRole("button", { name: "What will be sent" }));
      await expect
        .element(
          screen.getByRole("region", { name: "Edited wording to approve: Zpráva týmu Kompas" }),
        )
        .toBeVisible();
      expect(
        document.querySelector("[data-lazurio-control-plane-form] pre")?.textContent,
      ).toContain("Edit the wording (digest abc123). New wording:\n    Ahoj, začínáme v 10:00.");
    },
  );

  it("judges a revision that arrives later by when it arrived", async () => {
    const threadId = "thread-buddy-pressing-later";
    await page.viewport(390, 844);
    using _timers = fakeTimers({ now: Date.parse("2026-11-29T10:00:00Z") });
    const publish = (revision: string) =>
      act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-00000011-0000-4000-8000-000000000011-${revision}-form`,
          title: "Control Plane",
          revision,
          form: {
            schema: 1,
            title: "Ranní přehled",
            revision,
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "q1",
                    kind: "info",
                    title: "Zavolat Kompasu",
                    contentDigest: revision,
                    deadlineAt: "2026-11-29T11:00:00Z",
                  },
                ],
              },
            ],
          },
        }),
      );
    await publish("r1");
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await expect.element(screen.getByText(/^Today /)).toBeVisible();
    // The clock moves on without any of the form's timers firing; then a new revision arrives.
    vi.setSystemTime(Date.parse("2026-11-29T12:00:00Z"));
    await publish("r2");
    await expect.element(screen.getByText(/^Overdue · /)).toBeVisible();
  });

  it("speaks the Environment's language the server sends, whatever the browser's is", async () => {
    // The test browser speaks English.
    await using screen = await setup(390, 844, "cs");
    await expect.element(screen.getByRole("button", { name: "Co se odešle" })).toBeVisible();
    await expect.element(screen.getByText("Zatím nic nevyplněno")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Kopírovat" }).first()).toBeVisible();
  });

  // Keep both boundaries close: long fake-clock jumps also drive unrelated connection polling.
  const pressingNow = new Date(2026, 10, 29, 23, 59, 58).getTime();
  const pressingForm = async (threadId: string) => {
    const decisionDue = (id: string, offsetMs: number) => ({
      id,
      kind: "decision",
      title: `Rozhodnutí ${id}`,
      contentDigest: id,
      deadlineAt: new Date(pressingNow + offsetMs).toISOString(),
      options: [{ id: "a", label: "Ano" }],
    });
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000000d-0000-4000-8000-00000000000d-form",
        title: "Control Plane",
        revision: "rev-d",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-d",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                decisionDue("p1", -60_000),
                decisionDue("p2", 1_000),
                decisionDue("p3", 60_000),
              ],
            },
          ],
        },
      }),
    );
    return render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
  };

  it("marks what is overdue or due today, and moves the marks on by the clock alone", async () => {
    await page.viewport(390, 844);
    // The form reads its clock as it mounts, so the clock is fake before the render.
    using _timers = fakeTimers({ now: pressingNow });
    await using screen = await pressingForm("thread-buddy-pressing-clock");
    const due = (id: string) =>
      screen.container
        .querySelector(`[data-lazurio-control-plane-item="${id}"] time`)
        ?.textContent?.trim();
    const advanceTo = (offsetMs: number) =>
      act(() =>
        vi.advanceTimersByTime(pressingNow + offsetMs - vi.getMockedSystemTime()!.getTime()),
      );
    expect(due("p3")).not.toMatch(/^(Today |Overdue · )/);
    await expect.element(screen.getByText(/^Overdue · /)).toBeVisible();
    await expect.element(screen.getByText(/^Today /)).toBeVisible();

    // The form schedules its refresh 50 ms after each boundary.
    await advanceTo(999);
    expect(due("p2")).toMatch(/^Today /);
    await advanceTo(1_050);
    expect(due("p2")).toMatch(/^Overdue · /);
    expect(screen.container.textContent).not.toContain("Today");

    await advanceTo(1_999);
    expect(screen.container.textContent).not.toContain("Today");
    await advanceTo(2_050);
    expect(due("p3")).toMatch(/^Today /);
    await expect.element(screen.getByText(/^Today /)).toBeVisible();
  });

  it("counts what presses until its answer went, and Next pressing goes item by item", async () => {
    await page.viewport(390, 844);
    using _timers = fakeTimers({ now: pressingNow });
    await using screen = await pressingForm("thread-buddy-pressing-next");
    const next = screen.getByRole("button", { name: "Pressing: 2 · Next pressing" });
    await expect.element(next).toBeVisible();
    // Item by item and back to the first, also when nothing scrolls.
    const item = (id: string) =>
      screen.container.querySelector<HTMLElement>(`[data-lazurio-control-plane-item="${id}"]`)!;
    await userEvent.click(next);
    await expect.element(item("p1")).toHaveAttribute("aria-current", "true");
    await userEvent.click(next);
    await expect.element(item("p2")).toHaveAttribute("aria-current", "true");
    await userEvent.click(next);
    await expect.element(item("p1")).toHaveAttribute("aria-current", "true");
    // A choice not sent yet still presses: the count holds until "Potvrdit".
    await userEvent.click(screen.getByRole("button", { name: "Ano" }).first());
    await expect.element(screen.getByText(/^Ready: 1/)).toBeVisible();
    await expect.element(next).toBeVisible();
  });

  it("folds an open section, keeps the fold across a remount, and Next pressing opens it again", async () => {
    await page.viewport(390, 844);
    using _timers = fakeTimers({ now: pressingNow });
    const threadId = "thread-buddy-pressing-folded";
    const key = `lazurio:control-plane-folded:v1:${environmentId}:${threadId}`;
    using _forget = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    const section = (container: HTMLElement) =>
      container.querySelector<HTMLDetailsElement>('[data-lazurio-control-plane-section="ceka"]')!;
    {
      await using screen = await pressingForm(threadId);
      await userEvent.click(screen.getByText("Čeká na vás"));
      await expect.element(screen.getByText("Čeká na vás (3)")).toBeVisible();
      expect(section(screen.container).open).toBe(false);
      await vi.waitFor(() => expect(localStorage.getItem(key)).toBe('["ceka"]'));
    }
    await using screen = await pressingForm(threadId);
    expect(section(screen.container).open).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Pressing: 2 · Next pressing" }));
    const item = screen.container.querySelector<HTMLElement>(
      '[data-lazurio-control-plane-item="p1"]',
    )!;
    await expect.element(item).toHaveAttribute("aria-current", "true");
    await expect.element(item).toBeVisible();
    expect(section(screen.container).open).toBe(true);
    await vi.waitFor(() => expect(localStorage.getItem(key)).toBeNull());
  });

  it("folds what went into Vyřízeno at the end, and Answer again opens it with that answer", async () => {
    const threadId = "thread-buddy-settled";
    // An answer that went for exactly item 0's content, as the form stored it after a send.
    const key = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    localStorage.setItem(
      key,
      JSON.stringify({
        "2026-11-28-a0": {
          digest: "d0",
          at: "2026-11-29T09:00:00Z",
          said: "- [2026-11-28-a0] Sent answer",
          draft: { digest: "d0", value: { kind: "decision", option: "b" } },
        },
      }),
    );
    using _forget = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    // Its section was folded before: Answer again opens it, so the answer shows where it is edited.
    const foldedKey = `lazurio:control-plane-folded:v1:${environmentId}:${threadId}`;
    localStorage.setItem(foldedKey, JSON.stringify(["ceka"]));
    using _unfold = { [Symbol.dispose]: () => localStorage.removeItem(foldedKey) };
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000000c-0000-4000-8000-00000000000c-form",
        title: "Control Plane",
        revision: "rev-c",
        form: worstForm(),
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    expect(screen.container.querySelectorAll("article")).toHaveLength(119);
    const settled = screen.getByText("Settled (1)");
    await userEvent.click(settled);
    await expect.element(screen.getByText("- [2026-11-28-a0] Sent answer")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Answer again" }));
    await vi.waitFor(() => expect(screen.container.querySelectorAll("article")).toHaveLength(120));
    expect(localStorage.getItem(key)).toBeNull();
    await expect
      .element(
        screen.container.querySelector<HTMLElement>(
          '[data-lazurio-control-plane-item="2026-11-28-a0"]',
        )!,
      )
      .toBeVisible();
    expect(localStorage.getItem(foldedKey)).toBeNull();
  });

  it("opens a folded section again when Answer again brings back its only item", async () => {
    const threadId = "thread-buddy-settled-folded-gone";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const foldedKey = `lazurio:control-plane-folded:v1:${environmentId}:${threadId}`;
    localStorage.setItem(
      sentKey,
      JSON.stringify({
        n1: {
          digest: "n1",
          at: "2026-11-29T09:00:00Z",
          said: "- [n1] Ano",
          draft: { digest: "n1", value: { kind: "decision", option: "a" } },
        },
      }),
    );
    localStorage.setItem(foldedKey, JSON.stringify(["noc"]));
    using _forget = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(foldedKey);
      },
    };
    await page.viewport(390, 844);
    const decision = (id: string) => ({
      id,
      kind: "decision",
      title: `Rozhodnutí ${id}`,
      contentDigest: id,
      options: [{ id: "a", label: "Ano" }],
    });
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000000f-0000-4000-8000-00000000000f-form",
        title: "Control Plane",
        revision: "rev-f",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-f",
          sections: [
            { id: "noc", title: "Noc", items: [decision("n1")] },
            { id: "ceka", title: "Čeká na vás", items: [decision("c1")] },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    // Its only item settled, so the section left the form.
    expect(screen.container.querySelector('[data-lazurio-control-plane-section="noc"]')).toBeNull();
    await userEvent.click(screen.getByText("Settled (1)"));
    await userEvent.click(screen.getByRole("button", { name: "Answer again" }));
    const item = () =>
      screen.container.querySelector<HTMLElement>('[data-lazurio-control-plane-item="n1"]');
    await vi.waitFor(() => expect(item()).not.toBeNull());
    await expect.element(item()!).toBeVisible();
    expect(localStorage.getItem(foldedKey)).toBeNull();
  });

  it("reviews regular answers, approved message wording, and multiple irreversible steps together, then queues separate verifiable messages on one Confirm", async () => {
    using _turns = interceptTurns();
    const threadId = "thread-buddy-batch-unified";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
      },
    };
    const decision = (id: string) => ({
      id,
      kind: "decision",
      title: `Rozhodnutí ${id}`,
      contentDigest: id,
      options: [{ id: "a", label: "Ano" }],
    });
    const step = (id: string, title: string, category: "delete" | "publish" | "access") => ({
      id,
      kind: "irreversible",
      title,
      contentDigest: `d${id}`,
      action: `${title}: přesná věta kroku.`,
      category,
    });
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-00000013-0000-4000-8000-000000000013-form",
        title: "Control Plane",
        revision: "rev-h",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-h",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                step("s1", "Smazat zálohy Chatu", "delete"),
                step("s2", "Zveřejnit vydání", "publish"),
                step("s3", "Udělit přístup", "access"),
                {
                  id: "m1",
                  kind: "message",
                  title: "Zpráva týmu",
                  contentDigest: "dm1",
                  to: "Tým Kompas",
                  toKind: "group",
                  channel: "email",
                  subject: "Plán dne",
                  attachments: [],
                  text: "Ahoj týme, dnes jdeme podle plánu.",
                  messageDigest: "mw1",
                },
                decision("h1"),
                decision("h2"),
              ],
            },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      // Nothing navigates inside the app.
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: "Ano" }).nth(0));
    await userEvent.click(screen.getByRole("button", { name: "Ano" }).nth(1));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Připraveno: 2 odpovědi");
    // Approve step 1 with a note, reject step 2, leave step 3 with own text only (never consent),
    // and approve the message wording.
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("button", { name: "Přidat poznámku" }).nth(0));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Smazat zálohy Chatu" }),
      "Ověřeno v přehledu.",
    );
    await userEvent.click(screen.getByRole("radio", { name: "Zamítnout" }).nth(1));
    await userEvent.click(screen.getByRole("radio", { name: "Jiná odpověď" }).nth(2));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vaše odpověď: Udělit přístup" }),
      "Ještě upřesni komu.",
    );
    await userEvent.click(screen.getByRole("radio", { name: "Schválit znění" }));
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Připraveno: 6 odpovědí (2 nevratné kroky, 3 zprávy za sebou)");

    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    // Opening the review scrolls back to the top so the summary and first irreversible step show.
    const scroller = screen.container.querySelector<HTMLElement>(
      "[data-lazurio-control-plane-form]",
    )!.firstElementChild as HTMLElement;
    expect(scroller.scrollTop).toBe(0);
    await expect.element(screen.getByRole("heading", { name: "Co se odešle" })).toBeInViewport();
    await expect
      .element(
        screen.getByText(
          "Jedním potvrzením se zařadí 3 zprávy za sebou (6 odpovědí, z toho 2 nevratné kroky samostatně).",
        ),
      )
      .toBeVisible();
    await expect
      .element(
        screen.getByRole("region", { name: "Nevratný krok ke schválení: Smazat zálohy Chatu" }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("region", { name: "Nevratný krok k zamítnutí: Zveřejnit vydání" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("region", { name: "Znění ke schválení: Zpráva týmu" }))
      .toBeVisible();
    expect(screen.container.textContent).toContain("[s1] · otisk ds1");
    expect(screen.container.textContent).toContain("Ověřeno v přehledu.");
    expect(screen.container.textContent).toContain("[s2] · otisk ds2");
    const pres = [...screen.container.querySelectorAll("[data-lazurio-control-plane-form] pre")];
    expect(pres).toHaveLength(3);

    // One Confirm queues all 3 separate verifiable messages in order.
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe(
        "Odesláno Buddymu (3 zprávy, 6 odpovědí).",
      ),
    );
    expect(dispatchedTurns).toHaveLength(3);
    expect(dispatchedTurns.every((turn) => turn.input.dispatchMode === "queue")).toBe(true);
    expect(dispatchedTurns[0]!.input.message.text).toContain(
      "- [s1] Smazat zálohy Chatu: Schválit nevratný krok (otisk ds1). Krok:\n    Smazat zálohy Chatu: přesná věta kroku.\n  Vlastní text: Ověřeno v přehledu.",
    );
    expect(dispatchedTurns[0]!.input.message.text).not.toContain("[s2]");
    expect(dispatchedTurns[1]!.input.message.text).toContain(
      "- [s2] Zveřejnit vydání: Zamítnout nevratný krok (otisk ds2).",
    );
    expect(dispatchedTurns[1]!.input.message.text).not.toContain("[h1]");
    expect(dispatchedTurns[2]!.input.message.text).toContain(
      "- [s3] Udělit přístup: bez volby, jen vlastní text.\n  Vlastní text: Ještě upřesni komu.",
    );
    expect(dispatchedTurns[2]!.input.message.text).toContain(
      "- [m1] Zpráva týmu: Schválit znění (otisk mw1).",
    );
    expect(dispatchedTurns[2]!.input.message.text).toContain("- [h1] Rozhodnutí h1: Ano");
    expect(dispatchedTurns[2]!.input.message.text).toContain("- [h2] Rozhodnutí h2: Ano");
    expect(screen.container.querySelectorAll("article")).toHaveLength(0);
    await expect.element(screen.getByText("Vyřízeno (6)")).toBeVisible();
  });

  it("blocks duplicate dispatches on double-click while a queued turn is pending", async () => {
    const threadId = "thread-buddy-batch-double-click";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
      },
    };
    const pending: Array<() => void> = [];
    using _turns = interceptTurns(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve({ _tag: "Success" }));
        }),
    );
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-00000014-0000-4000-8000-000000000014-form",
        title: "Control Plane",
        revision: "rev-dc",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-dc",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Smazat cache",
                  contentDigest: "ds1",
                  action: "Smaže starou cache.",
                  category: "delete",
                },
                {
                  id: "d1",
                  kind: "decision",
                  title: "Pokračovat?",
                  contentDigest: "dd1",
                  options: [{ id: "a", label: "Ano" }],
                },
              ],
            },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }));
    await userEvent.click(screen.getByRole("button", { name: "Ano" }));
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    const confirm = screen.getByRole("button", { name: "Potvrdit" }).element() as HTMLButtonElement;
    // Fire two clicks synchronously in the same tick before React disables the button.
    await act(() => {
      confirm.click();
      confirm.click();
    });
    expect(dispatchedTurns).toHaveLength(1);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Odesílám zprávy (1/2)…");
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeDisabled();

    await act(async () => {
      pending.shift()?.();
    });
    await vi.waitFor(() => expect(dispatchedTurns).toHaveLength(2));
    await act(async () => {
      pending.shift()?.();
    });
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe(
        "Odesláno Buddymu (2 zprávy, 2 odpovědi).",
      ),
    );
    expect(dispatchedTurns).toHaveLength(2);
  });

  it("handles queue refusal after partial delivery, preserves unsent drafts, and retries without duplicating delivered messages", async () => {
    const threadId = "thread-buddy-batch-partial-queue";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    let attempt = 0;
    using _turns = interceptTurns(async (payload) => {
      attempt += 1;
      if (attempt === 2)
        return AsyncResult.failure(
          Cause.fail(
            wireDispatchError({
              commandId: payload.input.commandId ?? "cmd-queue-refusal",
              message: "providerInstanceId does not support app-owned queued turns",
              causeName: "OrchestratorCommandRejectedError",
            }),
          ),
        );
      return { _tag: "Success" };
    });
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-00000015-0000-4000-8000-000000000015-form",
        title: "Control Plane",
        revision: "rev-pq",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-pq",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Krok 1",
                  contentDigest: "ds1",
                  action: "První nevratný krok.",
                  category: "delete",
                },
                {
                  id: "s2",
                  kind: "irreversible",
                  title: "Krok 2",
                  contentDigest: "ds2",
                  action: "Druhý nevratný krok.",
                  category: "publish",
                },
                {
                  id: "h1",
                  kind: "decision",
                  title: "Rozhodnutí 1",
                  contentDigest: "dh1",
                  options: [{ id: "a", label: "Ano" }],
                },
                {
                  id: "h2",
                  kind: "decision",
                  title: "Rozhodnutí 2",
                  contentDigest: "dh2",
                  options: [{ id: "a", label: "Ano" }],
                },
              ],
            },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("radio", { name: "Zamítnout" }).nth(1));
    await userEvent.click(screen.getByRole("button", { name: "Ano" }).nth(0));
    await userEvent.click(screen.getByRole("button", { name: "Ano" }).nth(1));
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Odesláno 1/3 zpráv (1 odpověď). Fronta odmítla další zprávu: zbývají 3 odpovědi (2 zprávy), zůstaly vyplněné. Až se fronta uvolní, potvrďte zbytek znovu.",
      );
    // Only the 2 remaining messages stay in the review; message 1 is already settled.
    const remainingPres = [
      ...screen.container.querySelectorAll("[data-lazurio-control-plane-form] pre"),
    ];
    expect(remainingPres).toHaveLength(2);
    expect(remainingPres.map((el) => el.textContent).join("\n")).not.toContain("[s1]");
    expect(remainingPres[0]!.textContent).toContain("[s2]");
    expect(remainingPres[1]!.textContent).toContain("[h1]");

    // Retry sends only messages 2 and 3 — never duplicating message 1.
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe(
        "Odesláno Buddymu (2 zprávy, 3 odpovědi).",
      ),
    );
    // Total calls: 1 (s1 ok) + 1 (s2 refused) + 1 (s2 retry ok) + 1 (h1+h2 ok) = 4 calls, 3 distinct.
    expect(dispatchedTurns).toHaveLength(4);
    expect(dispatchedTurns.filter((turn) => turn.input.message.text.includes("[s1]"))).toHaveLength(
      1,
    );
    expect(dispatchedTurns[2]!.input.message.text).toContain("[s2]");
    // A definite server rejection clears the rejected commandId so retry allocates a fresh one.
    expect(dispatchedTurns[2]!.input.commandId).toBeTruthy();
    expect(dispatchedTurns[2]!.input.commandId).not.toBe(dispatchedTurns[1]!.input.commandId);
    expect(dispatchedTurns[3]!.input.message.text).toContain("[h1]");
    expect(localStorage.getItem(attemptsKey)).toBeNull();
    expect(screen.container.querySelectorAll("article")).toHaveLength(0);
    await expect.element(screen.getByText("Vyřízeno (4)")).toBeVisible();
  });

  it("preserves commandId and messageId after a lost confirmation so retrying after server acceptance never duplicates an irreversible step", async () => {
    const threadId = "thread-buddy-batch-lost-confirmation";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    // Simulated server command receipt store: identical commandId replays acceptance once.
    const acceptedByCommandId = new Map<
      string,
      { readonly messageId: string; readonly text: string }
    >();
    const queuedMessages: Array<{
      readonly commandId: string;
      readonly messageId: string;
      readonly text: string;
    }> = [];
    let call = 0;
    using _turns = interceptTurns(async (payload) => {
      call += 1;
      const commandId = payload.input.commandId!;
      const messageId = payload.input.message.messageId!;
      const text = payload.input.message.text;
      if (acceptedByCommandId.has(commandId)) {
        return { _tag: "Success" };
      }
      acceptedByCommandId.set(commandId, { messageId, text });
      queuedMessages.push({ commandId, messageId, text });
      if (call === 2) {
        // Server already accepted & queued s2, then the transport dropped before confirmation.
        return AsyncResult.failure(
          Cause.fail(new Error("Host did not confirm the message within 60 seconds.")),
        );
      }
      return { _tag: "Success" };
    });

    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-00000019-0000-4000-8000-000000000019-form",
        title: "Control Plane",
        revision: "rev-lc",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-lc",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Smazat zálohu",
                  contentDigest: "ds1",
                  action: "Smaže starou zálohu.",
                  category: "delete",
                },
                {
                  id: "s2",
                  kind: "irreversible",
                  title: "Zveřejnit vydání",
                  contentDigest: "ds2",
                  action: "Zveřejní verzi do produkce.",
                  category: "publish",
                },
                {
                  id: "h1",
                  kind: "decision",
                  title: "Pokračovat?",
                  contentDigest: "dh1",
                  options: [{ id: "a", label: "Ano" }],
                },
              ],
            },
          ],
        },
      }),
    );
    const mount = () =>
      render(
        <div style={{ height: 844, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );

    let firstAttemptCommandId = "";
    let firstAttemptMessageId = "";
    {
      await using screen = await mount();
      await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
      await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(1));
      await userEvent.click(screen.getByRole("button", { name: "Ano" }));
      await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
      await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));

      // Must report unknown/unconfirmed state honestly — never claim a safe failure.
      await expect
        .element(screen.getByRole("alert"))
        .toHaveTextContent(
          "Potvrzeno 1/3 zpráv (1 odpověď). U další zprávy nepřišlo potvrzení ze serveru (už může být zařazená): zbývají 2 odpovědi (2 zprávy). Potvrďte znovu pro ověření a dokončení pod stejným ID bez duplikace.",
        );
      await expect
        .element(screen.getByRole("status"))
        .toHaveTextContent("Potvrzeno 1/3 · čeká na ověření (2 odpovědi)");
      expect(dispatchedTurns).toHaveLength(2);
      firstAttemptCommandId = dispatchedTurns[1]!.input.commandId!;
      firstAttemptMessageId = dispatchedTurns[1]!.input.message.messageId!;
      expect(firstAttemptCommandId).toBeTruthy();
      expect(firstAttemptMessageId).toBeTruthy();
      expect(queuedMessages).toHaveLength(2);
      // Pending attempt identity persists in localStorage for recovery across remounts/reloads.
      expect(localStorage.getItem(attemptsKey)).toContain(firstAttemptCommandId);
      expect(localStorage.getItem(attemptsKey)).toContain(firstAttemptMessageId);
    }

    // Reopen the panel, open review (clearing transient notice), and verify warning + same ID retry.
    await using reopened = await mount();
    await vi.waitFor(() =>
      expect(reopened.getByRole("alert").element().textContent).toContain(
        "Potvrzeno 1/3 zpráv (1 odpověď). U další zprávy nepřišlo potvrzení ze serveru (už může být zařazená): zbývají 2 odpovědi (2 zprávy). Potvrďte znovu pro ověření a dokončení pod stejným ID bez duplikace.",
      ),
    );
    await userEvent.click(reopened.getByRole("button", { name: "Co se odešle" }));
    await expect
      .element(reopened.getByRole("alert"))
      .toHaveTextContent(
        "U části těchto zpráv dříve nepřišlo potvrzení ze serveru. Potvrzením se ověří pod původním ID bez duplikace.",
      );
    await userEvent.click(reopened.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(reopened.getByRole("status").element().textContent?.trim()).toBe(
        "Odesláno Buddymu (2 zprávy, 2 odpovědi).",
      ),
    );

    // Retry reused exact commandId + messageId for s2, hitting server receipt replay without duplicating.
    expect(dispatchedTurns).toHaveLength(4);
    expect(dispatchedTurns[2]!.input.message.text).toContain("[s2]");
    expect(dispatchedTurns[2]!.input.commandId).toBe(firstAttemptCommandId);
    expect(dispatchedTurns[2]!.input.message.messageId).toBe(firstAttemptMessageId);
    expect(dispatchedTurns[3]!.input.message.text).toContain("[h1]");
    expect(dispatchedTurns[3]!.input.commandId).not.toBe(firstAttemptCommandId);
    expect(queuedMessages).toHaveLength(3);
    expect(queuedMessages.filter((entry) => entry.text.includes("[s2]"))).toHaveLength(1);
    expect(localStorage.getItem(attemptsKey)).toBeNull();
    await expect.element(reopened.getByText("Vyřízeno (3)")).toBeVisible();
  });

  it("treats a post-commit OrchestrationV2DispatchCommandError wrapping OrchestratorDispatchError as unconfirmed so retrying replays acceptance without duplicating", async () => {
    const threadId = "thread-buddy-batch-post-commit-error";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    const acceptedByCommandId = new Set<string>();
    const queued: Array<{ readonly commandId: string; readonly text: string }> = [];
    let call = 0;
    using _turns = interceptTurns(async (payload) => {
      call += 1;
      const commandId = payload.input.commandId!;
      if (acceptedByCommandId.has(commandId)) return { _tag: "Success" };
      acceptedByCommandId.add(commandId);
      queued.push({ commandId, text: payload.input.message.text });
      if (call === 1) {
        // Server committed the command, then a post-commit step (e.g. offerDelegatedCompletionDeliveries)
        // failed with OrchestratorDispatchError wrapped inside OrchestrationV2DispatchCommandError.
        return AsyncResult.failure(
          Cause.fail(
            wireDispatchError({
              commandId,
              message: "Failed to dispatch orchestration V2 command",
              causeName: "OrchestratorDispatchError",
              causeMessage: "post-commit delivery offer failed",
            }),
          ),
        );
      }
      return { _tag: "Success" };
    });

    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000001b-0000-4000-8000-00000000001b-form",
        title: "Control Plane",
        revision: "rev-pc",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-pc",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Smazat zálohu",
                  contentDigest: "ds1",
                  action: "Smaže starou zálohu.",
                  category: "delete",
                },
              ],
            },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );

    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }));
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));

    // Post-commit OrchestratorDispatchError must stay unconfirmed and keep the exact commandId.
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Nepřišlo potvrzení ze serveru; zpráva už může být zařazená. Potvrzením znovu se výsledek ověří pod stejným ID bez duplikace.",
      );
    const firstCommandId = dispatchedTurns[0]!.input.commandId!;
    const firstMessageId = dispatchedTurns[0]!.input.message.messageId!;
    expect(localStorage.getItem(attemptsKey)).toContain(firstCommandId);
    expect(queued).toHaveLength(1);

    // Retry replays the exact original commandId + messageId -> server replays receipt -> 0 duplicates.
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe("Odesláno Buddymu."),
    );
    expect(dispatchedTurns).toHaveLength(2);
    expect(dispatchedTurns[1]!.input.commandId).toBe(firstCommandId);
    expect(dispatchedTurns[1]!.input.message.messageId).toBe(firstMessageId);
    expect(queued).toHaveLength(1);
    expect(localStorage.getItem(attemptsKey)).toBeNull();
    await expect.element(screen.getByText("Vyřízeno (1)")).toBeVisible();
  });

  it("verifies unconfirmed attempts read-only and keeps the block on unproven absence across late arrival, out-of-window accepted messages, and cancelled choices", async () => {
    const threadId = "thread-buddy-batch-edit-after-lost-confirm";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    const acceptedReceipts = new Set<string>();
    const queued: Array<{
      readonly commandId: string;
      readonly messageId: string;
      readonly text: string;
    }> = [];
    // Tracks which accepted messageIds are still visible inside getThreadProjection's bounded window.
    const visibleWindowMessageIds = new Set<string>();
    let pendingLateArrival: {
      readonly commandId: string;
      readonly messageId: string;
      readonly text: string;
    } | null = null;

    using _turns = interceptTurns(async (payload) => {
      const commandId = payload.input.commandId!;
      const messageId = payload.input.message.messageId!;
      const text = payload.input.message.text;
      if (acceptedReceipts.has(commandId)) return { _tag: "Success" };
      if (text.includes("[s1]")) {
        // Part A: Accepted immediately and visible in projection window; confirmation dropped.
        acceptedReceipts.add(commandId);
        queued.push({ commandId, messageId, text });
        visibleWindowMessageIds.add(messageId);
        return AsyncResult.failure(
          Cause.fail(new Error("Host did not confirm the message within 60 seconds.")),
        );
      }
      if (text.includes("[s2]")) {
        // Part B: Still in flight when client times out; will arrive LATE after first verify read.
        pendingLateArrival = { commandId, messageId, text };
        return AsyncResult.failure(
          Cause.fail(new Error("Host did not confirm the message within 60 seconds.")),
        );
      }
      if (text.includes("[s3]")) {
        // Part C: Accepted on server (receipt recorded), then pushed OUTSIDE the bounded projection
        // history window by subsequent turns before the client verifies.
        acceptedReceipts.add(commandId);
        queued.push({ commandId, messageId, text });
        return AsyncResult.failure(
          Cause.fail(new Error("Host did not confirm the message within 60 seconds.")),
        );
      }
      if (text.includes("[s4]")) {
        // Part D: Never arrives on server; user cancels choice completely.
        return AsyncResult.failure(
          Cause.fail(new Error("Host did not confirm the message within 60 seconds.")),
        );
      }
      acceptedReceipts.add(commandId);
      queued.push({ commandId, messageId, text });
      visibleWindowMessageIds.add(messageId);
      return { _tag: "Success" };
    });

    using _projection = interceptProjectionReads(async () => ({
      _tag: "Success",
      value: {
        messages: [
          ...[...visibleWindowMessageIds].map((id) => ({ id })),
          { id: "newer-turn-in-window" },
        ],
        runs: [
          ...[...visibleWindowMessageIds].map((userMessageId) => ({ userMessageId })),
          { userMessageId: "newer-turn-in-window" },
        ],
      },
    }));

    const publish = (revision: string, s4Done = false) =>
      act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-0000001c-0000-4000-8000-00000000001c-${revision}-form`,
          title: "Control Plane",
          revision,
          lang: "cs",
          form: {
            schema: 1,
            title: "Ranní přehled",
            revision,
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "s1",
                    kind: "irreversible",
                    title: "Smazat zálohu",
                    contentDigest: "ds1",
                    action: "Smaže starou zálohu.",
                    category: "delete",
                  },
                  {
                    id: "s2",
                    kind: "irreversible",
                    title: "Zveřejnit vydání",
                    contentDigest: "ds2",
                    action: "Zveřejní verzi do produkce.",
                    category: "publish",
                  },
                  {
                    id: "s3",
                    kind: "irreversible",
                    title: "Schválit platbu",
                    contentDigest: "ds3",
                    action: "Odešle platbu dodavateli.",
                    category: "payment",
                  },
                  {
                    id: "s4",
                    kind: "irreversible",
                    title: "Udělit přístup",
                    contentDigest: "ds4",
                    action: "Udělí dočasný přístup.",
                    category: "access",
                    ...(s4Done ? { state: "done" } : {}),
                  },
                ],
              },
            ],
          },
        }),
      );

    await page.viewport(390, 844);
    await publish("rev-ed-1");
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );

    // Part A: Approve s1 with Poznámka A -> accepted & in window -> user edits to Poznámka B.
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("button", { name: "Přidat poznámku" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Smazat zálohu" }),
      "Poznámka A",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    expect(dispatchedTurns).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Smazat zálohu" }),
      "Poznámka B",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Ověřit původní odeslání" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe(
        "Ověřeno na serveru: původní odeslání už bylo přijato a nic dalšího se neodeslalo.",
      ),
    );
    expect(projectionReads).toHaveLength(1);
    expect(dispatchedTurns).toHaveLength(1);
    await expect.element(screen.getByText("Vyřízeno (1)")).toBeVisible();

    // Part B (late arrival): Approve s2 with Poznámka A -> client times out while request is still
    // in flight; user edits to Zamítnout + Poznámka B and verifies BEFORE the late arrival lands.
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("button", { name: "Přidat poznámku" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Zveřejnit vydání" }),
      "Poznámka A",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    const s2OriginalCmd = dispatchedTurns[1]!.input.commandId!;
    expect(dispatchedTurns).toHaveLength(2);

    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await userEvent.click(screen.getByRole("radio", { name: "Zamítnout" }).nth(0));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Zveřejnit vydání" }),
      "Poznámka B",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeDisabled();

    // First read-only verify runs BEFORE late arrival lands -> MUST keep block & retain commandId!
    await userEvent.click(screen.getByRole("button", { name: "Ověřit původní odeslání" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("alert").element().textContent).toContain(
        "V aktuálním okně vlákna se původní odeslání nenašlo, ale nelze vyloučit pozdní přijetí ani starší zprávu mimo okno historie.",
      ),
    );
    expect(projectionReads).toHaveLength(2);
    expect(dispatchedTurns).toHaveLength(2);
    expect(localStorage.getItem(attemptsKey)).toContain(s2OriginalCmd);
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeDisabled();

    // Now the delayed original s2 request arrives LATE and commits on the server.
    expect(pendingLateArrival).not.toBeNull();
    acceptedReceipts.add(pendingLateArrival!.commandId);
    queued.push(pendingLateArrival!);
    visibleWindowMessageIds.add(pendingLateArrival!.messageId);

    // Second read-only verify now observes the late-arrived s2 message -> settles cleanly with 0 dupes.
    await userEvent.click(screen.getByRole("button", { name: "Ověřit původní odeslání" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe(
        "Ověřeno na serveru: původní odeslání už bylo přijato a nic dalšího se neodeslalo.",
      ),
    );
    expect(projectionReads).toHaveLength(3);
    expect(dispatchedTurns).toHaveLength(2);
    expect(queued.filter((entry) => entry.text.includes("[s2]"))).toHaveLength(1);
    await expect.element(screen.getByText("Vyřízeno (2)")).toBeVisible();

    // Part C (already accepted outside bounded history window): Approve s3 with Poznámka A ->
    // server accepted & recorded receipt, then s3 fell outside getThreadProjection's window.
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("button", { name: "Přidat poznámku" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Schválit platbu" }),
      "Poznámka A",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    const s3OriginalCmd = dispatchedTurns[2]!.input.commandId!;
    const s3OriginalMsg = dispatchedTurns[2]!.input.message.messageId!;
    expect(queued.filter((entry) => entry.text.includes("[s3]"))).toHaveLength(1);

    // User edits note to Poznámka B and verifies: s3 is outside the projection window, so the
    // form MUST keep the block and retain s3OriginalCmd (never allowing a duplicate send under new ID).
    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Schválit platbu" }),
      "Poznámka B",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Ověřit původní odeslání" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("alert").element().textContent).toContain(
        "V aktuálním okně vlákna se původní odeslání nenašlo, ale nelze vyloučit pozdní přijetí ani starší zprávu mimo okno historie.",
      ),
    );
    expect(localStorage.getItem(attemptsKey)).toContain(s3OriginalCmd);
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeDisabled();

    // Reverting to the exact original answer (Poznámka A) lets Confirm replay the exact original
    // s3OriginalCmd -> server's authoritative receipt store replays acceptance with 0 duplicates!
    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Vlastní odpověď nebo poznámka: Schválit platbu" }),
      "Poznámka A",
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await expect.element(screen.getByRole("button", { name: "Potvrdit" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe("Odesláno Buddymu."),
    );
    expect(dispatchedTurns[3]!.input.commandId).toBe(s3OriginalCmd);
    expect(dispatchedTurns[3]!.input.message.messageId).toBe(s3OriginalMsg);
    expect(queued.filter((entry) => entry.text.includes("[s3]"))).toHaveLength(1);
    await expect.element(screen.getByText("Vyřízeno (3)")).toBeVisible();

    // Part D (cancelled choice): Approve s4 -> never arrives -> user cancels choice completely ->
    // read-only verify keeps block without sending revoked approval; closing s4 in rev-2 prunes it.
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }));
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    expect(dispatchedTurns).toHaveLength(5);
    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }));
    await userEvent.click(screen.getByRole("button", { name: "Ověřit původní odeslání" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("alert").element().textContent).toContain(
        "V aktuálním okně vlákna se původní odeslání nenašlo, ale nelze vyloučit pozdní přijetí ani starší zprávu mimo okno historie.",
      ),
    );
    expect(dispatchedTurns).toHaveLength(5);
    expect(queued.filter((entry) => entry.text.includes("[s4]"))).toHaveLength(0);
    await publish("rev-ed-2", true);
    await vi.waitFor(() => expect(localStorage.getItem(attemptsKey)).toBeNull());
  });

  it("refuses to dispatch when saving the attempt identity to localStorage fails, and recovers cleanly across reload", async () => {
    const threadId = "thread-buddy-batch-attempt-storage-fail";
    const fullThread = `${environmentId}:${threadId}`;
    const sentKey = `lazurio:control-plane-sent:v1:${fullThread}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${fullThread}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${fullThread}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    const queued: Array<{ readonly commandId: string; readonly text: string }> = [];
    using _turns = interceptTurns(async (payload) => {
      queued.push({ commandId: payload.input.commandId!, text: payload.input.message.text });
      return { _tag: "Success" };
    });

    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000001e-0000-4000-8000-00000000001e-form",
        title: "Control Plane",
        revision: "rev-af",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-af",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Smazat zálohu",
                  contentDigest: "ds1",
                  action: "Smaže starou zálohu.",
                  category: "delete",
                },
                {
                  id: "s2",
                  kind: "irreversible",
                  title: "Zveřejnit vydání",
                  contentDigest: "ds2",
                  action: "Zveřejní verzi do produkce.",
                  category: "publish",
                },
              ],
            },
          ],
        },
      }),
    );
    const mount = () =>
      render(
        <div style={{ height: 844, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );

    {
      await using screen = await mount();
      await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
      await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(1));
      // Drafts are already stored in localStorage before Confirm.
      expect(localStorage.getItem(draftsKey)).toContain("ds1");
      expect(localStorage.getItem(draftsKey)).toContain("ds2");
      await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));

      // Case 1: Writing attemptsKey throws before message 1 -> MUST refuse to dispatch anything.
      const originalSetItem = Storage.prototype.setItem;
      const failAllAttempts = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === attemptsKey) {
          throw new DOMException("Storage quota exceeded", "QuotaExceededError");
        }
        return originalSetItem.call(this, key, value);
      });
      try {
        await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
        await expect
          .element(screen.getByRole("alert"))
          .toHaveTextContent(
            "Nepodařilo se uložit bezpečné ID odeslání do prohlížeče; zpráva se neodeslala, aby se po obnovení nemohla odeslat dvakrát. Uvolněte místo v úložišti prohlížeče a zkuste to znovu.",
          );
      } finally {
        failAllAttempts.mockRestore();
      }
      expect(dispatchedTurns).toHaveLength(0);
      expect(queued).toHaveLength(0);

      // Case 2: Message 1 persists attempt + succeeds + persists sent, then writing attemptsKey
      // fails on message 2 -> message 2 MUST NOT dispatch.
      let attemptWrites = 0;
      const failSecondAttempt = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === attemptsKey) {
          attemptWrites += 1;
          if (attemptWrites === 2) {
            throw new DOMException("Storage quota exceeded", "QuotaExceededError");
          }
        }
        return originalSetItem.call(this, key, value);
      });
      try {
        await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
        await expect
          .element(screen.getByRole("alert"))
          .toHaveTextContent(
            "Odesláno 1/2 zpráv (1 odpověď). Nepodařilo se uložit bezpečné ID další zprávy do prohlížeče; zbývá 1 odpověď (1 zpráva) se neodeslalo, aby se po obnovení nemohlo odeslat dvakrát. Uvolněte místo v úložišti prohlížeče a zkuste to znovu.",
          );
      } finally {
        failSecondAttempt.mockRestore();
      }
      expect(dispatchedTurns).toHaveLength(1);
      expect(queued).toHaveLength(1);
      expect(queued[0]!.text).toContain("[s1]");
      expect(localStorage.getItem(sentKey)).toContain("ds1");
    }

    // Full page reload after message 1 accepted and message 2 blocked on storage: s1 is settled,
    // only s2 stays open and sends once storage works again -> 0 duplicates.
    __resetControlPlaneMemoryForTests(fullThread);
    await using reloaded = await mount();
    await expect.element(reloaded.getByText("Vyřízeno (1)")).toBeVisible();
    await userEvent.click(reloaded.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(reloaded.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(reloaded.getByRole("status").element().textContent?.trim()).toBe("Odesláno Buddymu."),
    );
    expect(dispatchedTurns).toHaveLength(2);
    expect(queued).toHaveLength(2);
    expect(queued.filter((entry) => entry.text.includes("[s1]"))).toHaveLength(1);
    expect(queued.filter((entry) => entry.text.includes("[s2]"))).toHaveLength(1);
    await expect.element(reloaded.getByText("Vyřízeno (2)")).toBeVisible();
  });

  it("retains the attempt identity across a sent-storage write failure and page reload so retrying never duplicates an accepted step", async () => {
    const threadId = "thread-buddy-batch-storage-failure-reload";
    const fullThread = `${environmentId}:${threadId}`;
    const sentKey = `lazurio:control-plane-sent:v1:${fullThread}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${fullThread}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${fullThread}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    const acceptedByCommandId = new Set<string>();
    const queued: Array<{ readonly commandId: string; readonly text: string }> = [];
    using _turns = interceptTurns(async (payload) => {
      const commandId = payload.input.commandId!;
      if (acceptedByCommandId.has(commandId)) return { _tag: "Success" };
      acceptedByCommandId.add(commandId);
      queued.push({ commandId, text: payload.input.message.text });
      return { _tag: "Success" };
    });

    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000001d-0000-4000-8000-00000000001d-form",
        title: "Control Plane",
        revision: "rev-sf",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-sf",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Smazat zálohu",
                  contentDigest: "ds1",
                  action: "Smaže starou zálohu.",
                  category: "delete",
                },
              ],
            },
          ],
        },
      }),
    );
    const mount = () =>
      render(
        <div style={{ height: 844, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );

    let firstCommandId = "";
    let firstMessageId = "";
    {
      await using screen = await mount();
      await userEvent.click(screen.getByRole("radio", { name: "Schválit" }));
      await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));

      // Fail only writing `sentKey` while the server accepts the command.
      const originalSetItem = Storage.prototype.setItem;
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === sentKey) {
          throw new DOMException("Storage quota exceeded", "QuotaExceededError");
        }
        return originalSetItem.call(this, key, value);
      });
      try {
        await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
        await vi.waitFor(() =>
          expect(screen.getByRole("status").element().textContent?.trim()).toBe(
            "Odesláno Buddymu.",
          ),
        );
      } finally {
        setItemSpy.mockRestore();
      }
      firstCommandId = dispatchedTurns[0]!.input.commandId!;
      firstMessageId = dispatchedTurns[0]!.input.message.messageId!;
      expect(queued).toHaveLength(1);
      // Because `sent` failed to persist, localStorage MUST retain the original attempt identity
      // and draft (never cleared before `sent` is durable, nor pruned by effects).
      expect(localStorage.getItem(sentKey)).toBeNull();
      expect(localStorage.getItem(attemptsKey)).toContain(firstCommandId);
      expect(localStorage.getItem(attemptsKey)).toContain(firstMessageId);
      expect(localStorage.getItem(draftsKey)).toContain("ds1");
    }

    // Simulate a full browser page reload (clear all in-memory caches; keep only localStorage).
    __resetControlPlaneMemoryForTests(fullThread);
    await using reloaded = await mount();
    await vi.waitFor(() =>
      expect(reloaded.getByRole("alert").element().textContent).toContain(
        "U části těchto zpráv dříve nepřišlo potvrzení ze serveru. Potvrzením se ověří pod původním ID bez duplikace.",
      ),
    );
    await userEvent.click(reloaded.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(reloaded.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(reloaded.getByRole("status").element().textContent?.trim()).toBe("Odesláno Buddymu."),
    );

    // Confirming after reload reused exact original commandId + messageId -> 0 duplicates, now durable.
    expect(dispatchedTurns).toHaveLength(2);
    expect(dispatchedTurns[1]!.input.commandId).toBe(firstCommandId);
    expect(dispatchedTurns[1]!.input.message.messageId).toBe(firstMessageId);
    expect(queued).toHaveLength(1);
    expect(localStorage.getItem(sentKey)).toContain("ds1");
    expect(localStorage.getItem(attemptsKey)).toBeNull();
    await expect.element(reloaded.getByText("Vyřízeno (1)")).toBeVisible();
  });

  it("keeps an unconfirmed irreversible step's commandId across an intermediate revision update when its digest is unchanged", async () => {
    const threadId = "thread-buddy-batch-lost-confirmation-rev-bump";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    const acceptedByCommandId = new Set<string>();
    const queued: Array<{ readonly commandId: string; readonly text: string }> = [];
    let calls = 0;
    using _turns = interceptTurns(async (payload) => {
      calls += 1;
      const commandId = payload.input.commandId!;
      if (acceptedByCommandId.has(commandId)) return { _tag: "Success" };
      acceptedByCommandId.add(commandId);
      queued.push({ commandId, text: payload.input.message.text });
      if (calls === 2) {
        return AsyncResult.failure(
          Cause.fail(new Error("Host did not confirm the message within 60 seconds.")),
        );
      }
      return { _tag: "Success" };
    });

    const publish = (revision: string, s1Done: boolean, s2Digest = "ds2") =>
      act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-0000001a-0000-4000-8000-00000000001a-${revision}-form`,
          title: "Control Plane",
          revision,
          lang: "cs",
          form: {
            schema: 1,
            title: "Ranní přehled",
            revision,
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "s1",
                    kind: "irreversible",
                    title: "Krok 1",
                    contentDigest: "ds1",
                    action: "První krok.",
                    category: "delete",
                    ...(s1Done ? { state: "done" } : {}),
                  },
                  {
                    id: "s2",
                    kind: "irreversible",
                    title: "Krok 2",
                    contentDigest: s2Digest,
                    action: "Druhý krok.",
                    category: "publish",
                  },
                ],
              },
            ],
          },
        }),
      );

    await page.viewport(390, 844);
    await publish("rev-1", false);
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(1));
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Potvrzeno 1/2 zpráv (1 odpověď). U další zprávy nepřišlo potvrzení ze serveru (už může být zařazená): zbývá 1 odpověď (1 zpráva). Potvrďte znovu pro ověření a dokončení pod stejným ID bez duplikace.",
      );
    const originalCommandId = dispatchedTurns[1]!.input.commandId!;
    const originalMessageId = dispatchedTurns[1]!.input.message.messageId!;

    // Buddy processes s1 and publishes rev-2 while s2 stays open with unchanged digest ds2.
    await publish("rev-2", true, "ds2");
    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("alert").element().textContent).toContain(
        "U části těchto zpráv dříve nepřišlo potvrzení ze serveru. Potvrzením se ověří pod původním ID bez duplikace.",
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe("Odesláno Buddymu."),
    );

    // Even under rev-2, retrying s2 sent the exact original commandId + messageId -> 0 duplicates.
    expect(dispatchedTurns).toHaveLength(3);
    expect(dispatchedTurns[2]!.input.commandId).toBe(originalCommandId);
    expect(dispatchedTurns[2]!.input.message.messageId).toBe(originalMessageId);
    expect(queued).toHaveLength(2);
    expect(localStorage.getItem(attemptsKey)).toBeNull();
  });

  it("survives closing and reopening the panel both mid-send and after partial failure", async () => {
    const threadId = "thread-buddy-batch-remount";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    const attemptsKey = `lazurio:control-plane-attempts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
        localStorage.removeItem(attemptsKey);
      },
    };
    let resolveFirst!: (value: unknown) => void;
    let call = 0;
    using _turns = interceptTurns((payload) => {
      call += 1;
      if (call === 1)
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      if (call === 2)
        return Promise.resolve(
          AsyncResult.failure(
            Cause.fail(
              wireDispatchError({
                commandId: payload.input.commandId ?? "cmd-reject",
                message: "Server rejected command",
                causeName: "OrchestratorCommandRejectedError",
              }),
            ),
          ),
        );
      return Promise.resolve({ _tag: "Success" });
    });
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-00000016-0000-4000-8000-000000000016-form",
        title: "Control Plane",
        revision: "rev-rm",
        lang: "cs",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "rev-rm",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "s1",
                  kind: "irreversible",
                  title: "Krok 1",
                  contentDigest: "ds1",
                  action: "První krok.",
                  category: "delete",
                },
                {
                  id: "s2",
                  kind: "irreversible",
                  title: "Krok 2",
                  contentDigest: "ds2",
                  action: "Druhý krok.",
                  category: "server",
                },
                {
                  id: "h1",
                  kind: "decision",
                  title: "Rozhodnutí 1",
                  contentDigest: "dh1",
                  options: [{ id: "a", label: "Ano" }],
                },
              ],
            },
          ],
        },
      }),
    );
    const mount = () =>
      render(
        <div style={{ height: 844, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );

    // Start the batch, then close (unmount) the panel while message 1 is in flight.
    {
      await using firstMount = await mount();
      await userEvent.click(firstMount.getByRole("radio", { name: "Schválit" }).nth(0));
      await userEvent.click(firstMount.getByRole("radio", { name: "Schválit" }).nth(1));
      await userEvent.click(firstMount.getByRole("button", { name: "Ano" }));
      await userEvent.click(firstMount.getByRole("button", { name: "Co se odešle" }));
      await userEvent.click(firstMount.getByRole("button", { name: "Potvrdit" }));
      expect(dispatchedTurns).toHaveLength(1);
    }

    // Reopen mid-send: lock and progress are preserved, and sending finishes with failure on #2.
    {
      await using midSendMount = await mount();
      await expect
        .element(midSendMount.getByRole("status"))
        .toHaveTextContent("Odesílám zprávy (1/3)…");
      await expect
        .element(midSendMount.getByRole("button", { name: "Co se odešle" }))
        .toBeDisabled();
      await act(async () => {
        resolveFirst({ _tag: "Success" });
      });
      await vi.waitFor(() =>
        expect(midSendMount.getByRole("alert").element().textContent).toContain(
          "Odesláno 1/3 zpráv (1 odpověď). Další zprávu se nepovedlo odeslat: zbývají 2 odpovědi (2 zprávy)",
        ),
      );
    }

    // Close and reopen again after partial failure: s1 is settled, s2 & h1 drafts stay filled,
    // alert persists, and confirming sends only the remaining 2 messages.
    await using afterFailureMount = await mount();
    await expect
      .element(afterFailureMount.getByRole("alert"))
      .toHaveTextContent(
        "Odesláno 1/3 zpráv (1 odpověď). Další zprávu se nepovedlo odeslat: zbývají 2 odpovědi (2 zprávy), zůstaly vyplněné. Zkuste potvrdit zbytek znovu.",
      );
    await expect.element(afterFailureMount.getByText("Vyřízeno (1)")).toBeVisible();
    expect(afterFailureMount.container.querySelectorAll("article")).toHaveLength(2);
    await userEvent.click(afterFailureMount.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(afterFailureMount.getByRole("button", { name: "Potvrdit" }));
    await vi.waitFor(() =>
      expect(afterFailureMount.getByRole("status").element().textContent?.trim()).toBe(
        "Odesláno Buddymu (2 zprávy, 2 odpovědi).",
      ),
    );
    expect(dispatchedTurns.filter((turn) => turn.input.message.text.includes("[s1]"))).toHaveLength(
      1,
    );
    await expect.element(afterFailureMount.getByText("Vyřízeno (3)")).toBeVisible();
  });

  it("stops mid-send on a revision change and never transfers consent to changed content", async () => {
    const threadId = "thread-buddy-batch-rev-drift";
    const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
    using _cleanup = {
      [Symbol.dispose]: () => {
        localStorage.removeItem(sentKey);
        localStorage.removeItem(draftsKey);
      },
    };
    const publish = (revision: string, s2Digest: string, s2Action: string) =>
      act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-00000017-0000-4000-8000-000000000017-${revision}-form`,
          title: "Control Plane",
          revision,
          lang: "cs",
          form: {
            schema: 1,
            title: "Ranní přehled",
            revision,
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "s1",
                    kind: "irreversible",
                    title: "Krok 1",
                    contentDigest: "ds1",
                    action: "První nevratný krok.",
                    category: "delete",
                  },
                  {
                    id: "s2",
                    kind: "irreversible",
                    title: "Krok 2",
                    contentDigest: s2Digest,
                    action: s2Action,
                    category: "payment",
                  },
                  {
                    id: "h1",
                    kind: "decision",
                    title: "Rozhodnutí 1",
                    contentDigest: "dh1",
                    options: [{ id: "a", label: "Ano" }],
                  },
                ],
              },
            ],
          },
        }),
      );

    // After message 1 succeeds, Buddy publishes rev-2 changing s2's contentDigest.
    using _turns = interceptTurns(async () => {
      if (dispatchedTurns.length === 1) {
        await publish("rev-2", "ds2-updated", "Upravená částka platby.");
      }
      return { _tag: "Success" };
    });
    await page.viewport(390, 844);
    await publish("rev-1", "ds2-original", "Původní částka platby.");
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(1));
    await userEvent.click(screen.getByRole("button", { name: "Ano" }));
    await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
    await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Odesláno 1/3 zpráv (1 odpověď). Control Plane se mezitím změnil: zbývá 1 odpověď (1 zpráva), nic dalšího se neodeslalo. Zkontrolujte nový přehled a potvrďte znovu.",
      );
    // Only s1 was sent; s2 was never sent because rev-2 arrived and changed its digest.
    expect(dispatchedTurns).toHaveLength(1);
    expect(dispatchedTurns[0]!.input.message.text).toContain("[s1]");
    const pres = [...screen.container.querySelectorAll("[data-lazurio-control-plane-form] pre")];
    expect(pres).toHaveLength(1);
    expect(pres[0]!.textContent).toContain("revize rev-2, rev-2");
    expect(pres[0]!.textContent).toContain("[h1]");
    expect(pres[0]!.textContent).not.toContain("[s2]");

    // Back to form: s2 is open with NO pre-selected approval (consent never transferred).
    await userEvent.click(screen.getByRole("button", { name: "Zpět" }));
    await expect.element(screen.getByText("Upravená částka platby.")).toBeVisible();
    await expect
      .element(screen.getByRole("radio", { name: "Schválit" }))
      .toHaveAttribute("aria-checked", "false");
  });

  it.each([
    [390, 844, "cs"],
    [1280, 800, "en"],
  ] as const)(
    "keeps a multi-message review with worst-case data inside %i px (%s) with the bar on screen",
    async (width, height, lang) => {
      const threadId = `thread-buddy-batch-worst-${width}-${lang}`;
      const sentKey = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
      const draftsKey = `lazurio:control-plane-drafts:v1:${environmentId}:${threadId}`;
      using _cleanup = {
        [Symbol.dispose]: () => {
          localStorage.removeItem(sentKey);
          localStorage.removeItem(draftsKey);
        },
      };
      await page.viewport(width, height);
      await act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-00000018-0000-4000-8000-000000000018-${width}-${lang}-form`,
          title: "Control Plane",
          revision: "rev-w",
          lang,
          form: {
            schema: 1,
            title: `Přehled ${long.repeat(2)}`,
            revision: "rev-w",
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "s1",
                    kind: "irreversible",
                    title: `Smazání ${long}${unbroken}`,
                    contentDigest: "d".repeat(64),
                    action: `Smaže archiv ${long.repeat(6)} ${unbroken}`,
                    category: "delete",
                    expiresAt: "2099-01-01T12:00:00Z",
                  },
                  {
                    id: "s2",
                    kind: "irreversible",
                    title: `Zveřejnění ${long}${unbroken}`,
                    contentDigest: "e".repeat(64),
                    action: `Zveřejní dokument ${long.repeat(6)}`,
                    category: "publish",
                  },
                  {
                    id: "m1",
                    kind: "message",
                    title: `Zpráva ${long}`,
                    contentDigest: "dm1",
                    to: `Skupina ${unbroken}`,
                    toKind: "group",
                    channel: "email",
                    subject: long.repeat(3),
                    attachments: [`${unbroken}.pdf`],
                    text: `${"Dlouhý text zprávy. ".repeat(420)}Konec.`,
                    messageDigest: "f".repeat(64),
                  },
                ],
              },
            ],
          },
        }),
      );
      await using screen = await render(
        <div style={{ height, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );
      const approveLabel = lang === "cs" ? "Schválit" : "Approve";
      const rejectLabel = lang === "cs" ? "Zamítnout" : "Reject";
      const approveWordingLabel = lang === "cs" ? "Schválit znění" : "Approve the wording";
      const reviewLabel = lang === "cs" ? "Co se odešle" : "What will be sent";
      await userEvent.click(screen.getByRole("radio", { name: approveLabel, exact: true }).nth(0));
      await userEvent.click(screen.getByRole("radio", { name: rejectLabel, exact: true }).nth(1));
      await userEvent.click(screen.getByRole("radio", { name: approveWordingLabel, exact: true }));
      await userEvent.click(screen.getByRole("button", { name: reviewLabel }));

      const form = document.querySelector<HTMLElement>("[data-lazurio-control-plane-form]")!;
      expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      const bar = document.querySelector<HTMLElement>("[data-lazurio-control-plane-bar]")!;
      expect(bar.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      expect(
        screen.container.querySelectorAll("[data-lazurio-control-plane-form] pre"),
      ).toHaveLength(3);
      expect(screen.container.textContent).toContain(
        lang === "cs"
          ? "Jedním potvrzením se zařadí 3 zprávy za sebou (3 odpovědi, z toho 2 nevratné kroky samostatně)."
          : "One confirmation queues 3 messages in order (3 answers, including 2 irreversible steps separately).",
      );
    },
  );

  it("forgets an answer once its item changed, also when the old content comes back", async () => {
    const threadId = "thread-buddy-settled-change";
    const key = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const sentAnswer = {
      k1: {
        digest: "k1-a",
        at: "2026-11-29T09:00:00Z",
        said: "- [k1] Sent answer",
        draft: { digest: "k1-a", value: { kind: "decision", option: "a" } },
      },
    };
    localStorage.setItem(key, JSON.stringify(sentAnswer));
    using _forget = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    await page.viewport(390, 844);
    const publish = (revision: string, digest: string, done: boolean) =>
      act(() =>
        receiveControlPlaneSnapshot(environmentId, {
          threadId,
          attachmentId: `buddy-0000000e-0000-4000-8000-00000000000e-${revision}-form`,
          title: "Control Plane",
          revision,
          form: {
            schema: 1,
            title: "Ranní přehled",
            revision,
            sections: [
              {
                id: "ceka",
                title: "Čeká na vás",
                items: [
                  {
                    id: "k1",
                    kind: "decision",
                    title: "Přejmenovat?",
                    contentDigest: digest,
                    options: [{ id: "a", label: "Ano" }],
                    ...(done ? { state: "done" } : {}),
                  },
                ],
              },
            ],
          },
        }),
      );
    await publish("r1", "k1-a", false);
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await expect.element(screen.getByText("Settled (1)")).toBeInTheDocument();
    // Buddy changed the item: it is open, and the answer is forgotten in storage too.
    await publish("r2", "k1-b", false);
    await vi.waitFor(() => expect(screen.container.querySelectorAll("article")).toHaveLength(1));
    await vi.waitFor(() => expect(localStorage.getItem(key)).toBeNull());
    // The old content is back: it stays open.
    await publish("r3", "k1-a", false);
    await vi.waitFor(() => expect(screen.container.querySelectorAll("article")).toHaveLength(1));
    expect(screen.container.textContent).not.toContain("Settled (");
  });

  it("shows what went for an item Buddy closed after the answer, without Answer again", async () => {
    const threadId = "thread-buddy-settled-closed";
    const key = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    localStorage.setItem(
      key,
      JSON.stringify({
        k1: {
          digest: "k1-a",
          at: "2026-11-29T09:00:00Z",
          said: "- [k1] Sent answer",
          draft: { digest: "k1-a", value: { kind: "decision", option: "a" } },
        },
      }),
    );
    using _forget = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-0000000f-0000-4000-8000-00000000000f-form",
        title: "Control Plane",
        revision: "r1",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "r1",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "k1",
                  kind: "decision",
                  title: "Přejmenovat?",
                  contentDigest: "k1-a",
                  options: [{ id: "a", label: "Ano" }],
                  state: "done",
                },
              ],
            },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    await userEvent.click(screen.getByText("Settled (1)"));
    await expect.element(screen.getByText("- [k1] Sent answer")).toBeVisible();
    expect(screen.container.textContent).toContain("Closed by Buddy");
    expect(screen.container.textContent).not.toContain("Answer again");
  });

  it("folds every answer that went, also a question and Edit wording that wait for Buddy", async () => {
    // Matěj, 2026-12-07: some answered cards folded after the send and some stayed, so he could not
    // tell whether they went. A question or an edited wording went as well: it folds and says so.
    const threadId = "thread-buddy-waiting";
    const key = `lazurio:control-plane-sent:v1:${environmentId}:${threadId}`;
    const went = (id: string, draft: object) => ({
      digest: `${id}-a`,
      at: "2026-11-29T09:00:00Z",
      said: `- [${id}] Sent`,
      draft: { digest: `${id}-a`, ...draft },
    });
    localStorage.setItem(
      key,
      JSON.stringify({
        q1: went("q1", { own: "Which key name should I use?" }),
        q2: went("q2", { value: { kind: "decision", option: "a" } }),
        m1: went("m1", { value: { kind: "message", choice: "edit", text: "Shorter, please." } }),
      }),
    );
    using _forget = { [Symbol.dispose]: () => localStorage.removeItem(key) };
    await page.viewport(390, 844);
    await act(() =>
      receiveControlPlaneSnapshot(environmentId, {
        threadId,
        attachmentId: "buddy-00000010-0000-4000-8000-000000000010-form",
        title: "Control Plane",
        revision: "r1",
        form: {
          schema: 1,
          title: "Ranní přehled",
          revision: "r1",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "q1",
                  kind: "decision",
                  title: "Klíč Kompasu",
                  contentDigest: "q1-a",
                  deadlineAt: "2026-11-29T08:00:00Z",
                  options: [{ id: "a", label: "Ano" }],
                },
                {
                  id: "m1",
                  kind: "message",
                  title: "Zpráva Aleně",
                  contentDigest: "m1-a",
                  to: "Alena",
                  toKind: "direct",
                  channel: "whatsapp",
                  text: "Ahoj Aleno, posílám přehled.",
                  attachments: [],
                  messageDigest: "m1-w",
                },
                {
                  id: "q3",
                  kind: "decision",
                  title: "Název zálohy",
                  contentDigest: "q3-a",
                  options: [{ id: "a", label: "Ano" }],
                },
              ],
            },
            {
              id: "hotove",
              title: "Rozhodnuto dnes",
              items: [
                {
                  id: "q2",
                  kind: "decision",
                  title: "Přejmenovat?",
                  contentDigest: "q2-a",
                  options: [{ id: "a", label: "Ano" }],
                },
              ],
            },
          ],
        },
      }),
    );
    await using screen = await render(
      <div style={{ height: 844, width: "100%" }}>
        <LazurioControlPlaneForm
          threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
        />
      </div>,
      { router: false },
    );
    // Only the item nothing went for is open; the overdue question that went presses no more.
    await vi.waitFor(() =>
      expect(
        [...screen.container.querySelectorAll("article")].map((card) =>
          card.getAttribute("aria-label"),
        ),
      ).toEqual(["Název zálohy"]),
    );
    expect(screen.container.textContent).not.toContain("Pressing:");
    expect(screen.container.querySelector('section[aria-label="Rozhodnuto dnes"]')).toBeNull();
    // A question sent now folds at once, like a choice.
    await userEvent.click(screen.getByRole("button", { name: "Other answer" }));
    await userEvent.fill(screen.getByRole("textbox", { name: /^Your answer/ }), "Jaký název?");
    await userEvent.click(screen.getByRole("button", { name: "What will be sent" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe("Sent to Buddy."),
    );
    expect(screen.container.querySelectorAll("article")).toHaveLength(0);
    await userEvent.click(screen.getByText("Settled (4)"));
    const rows = [...screen.container.querySelectorAll("[data-lazurio-control-plane-settled] li")];
    expect(
      rows
        .filter((row) => row.textContent?.includes("Waiting for Buddy"))
        .map((row) => row.querySelector("span")?.textContent),
    ).toEqual(["Klíč Kompasu", "Zpráva Aleně", "Název zálohy"]);
    // Answer again opens a waiting item with what went.
    expect(screen.getByRole("button", { name: "Answer again" }).elements()).toHaveLength(4);
  });

  it.each([
    ["a minute after the form opened", "2026-11-28T12:01:00Z", 0, 1, 61_000],
    // Over a browser timeout's 2^31 - 1 ms: the form reaches it in steps of a day.
    ["30 days after the form opened", "2026-12-28T12:01:00Z", 0, 31, 24 * 60 * 60 * 1000],
    // A revision with the deadline arrives an hour after the form opened: measured from then.
    ["a minute after a later revision", "2026-11-28T13:01:00Z", 60 * 60 * 1000, 1, 61_000],
  ] as const)(
    "explains a chosen Revert whose time runs out %s, and sends nothing for it",
    async (_label, deadline, arrivesAfter, steps, stepMs) => {
      await page.viewport(390, 844);
      // The form reads its clock as it mounts, so the clock is fake before the render.
      using _timers = fakeTimers({ now: Date.parse("2026-11-28T12:00:00Z") });
      // Each case its own thread: the answers in progress are kept per thread.
      const threadId = `thread-buddy-expiry-${steps}-${arrivesAfter}`;
      const publish = (revision: string, revertibleUntil: string | undefined) =>
        act(() =>
          receiveControlPlaneSnapshot(environmentId, {
            threadId,
            attachmentId: `buddy-0000000b-0000-4000-8000-00000000000b-${revision}-form`,
            title: "Control Plane",
            revision,
            form: {
              schema: 1,
              title: "Ranní přehled",
              revision,
              sections: [
                {
                  id: "ceka",
                  title: "Čeká na vás",
                  items: [
                    {
                      id: "r1",
                      kind: "reversible",
                      title: "Zrušil jsem schůzku",
                      contentDigest: revision,
                      what: "Schůzka v pátek se zruší.",
                      ...(revertibleUntil ? { revertibleUntil } : {}),
                    },
                  ],
                },
              ],
            },
          }),
        );
      await publish("r1", arrivesAfter === 0 ? deadline : undefined);
      await using screen = await render(
        <div style={{ height: 844, width: "100%" }}>
          <LazurioControlPlaneForm
            threadRef={scopeThreadRef(environmentId, ThreadId.make(threadId))}
          />
        </div>,
        { router: false },
      );
      if (arrivesAfter > 0) {
        await act(() => vi.advanceTimersByTime(arrivesAfter));
        await publish("r2", deadline);
      }
      const review = () =>
        [...screen.container.querySelectorAll("button")].find(
          (button) => button.textContent === "What will be sent",
        )!;
      await act(() =>
        [...screen.container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
          .find((button) => button.textContent === "Revert")!
          .click(),
      );
      expect(review().disabled).toBe(false);

      // One step at a time: each step's render schedules the next timer.
      for (let step = 0; step < steps; step++) await act(() => vi.advanceTimersByTime(stepMs));
      expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
        "time ran out",
      );
      expect(review().disabled).toBe(true);
    },
  );

  it.each([
    [390, 844],
    [1280, 800],
  ] as const)(
    "keeps the worst description inside %i px and the send bar on screen",
    async (width, height) => {
      await using screen = await setup(width, height);
      const form = document.querySelector<HTMLElement>("[data-lazurio-control-plane-form]")!;
      // No horizontal page scroll, whatever the description carries.
      expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      // Text with markup is text: nothing of the description runs.
      expect(form.querySelector("script")).toBeNull();
      expect(form.textContent).toContain("<script>alert(1)</script>");

      // A long detail starts folded and opens whole on a tap.
      const showAll = screen.getByRole("button", { name: "Show all" }).first();
      await expect.element(showAll).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(showAll);
      await expect
        .element(screen.getByRole("button", { name: "Show less" }).first())
        .toHaveAttribute("aria-expanded", "true");

      const firstOption = screen.getByRole("radio", { name: new RegExp(long.trim()) }).first();
      await userEvent.click(firstOption);
      // A note to the chosen option rests as one line and opens on a tap; on a phone its text is
      // 16 px, so the browser does not zoom into it.
      await userEvent.click(screen.getByRole("button", { name: "Add a note" }).first());
      const note = screen.getByRole("textbox", { name: /^Your own answer or note: 0\. / });
      await expect.element(note).toHaveFocus();
      await userEvent.fill(note, "Step 2 passed with a warning.");
      if (width < 640) expect(getComputedStyle(note.element()).fontSize).toBe("16px");
      // "Other answer" is the last option of an item with options: none of them, the text instead.
      const reversibleOther = screen.getByRole("radio", { name: "Other answer" }).nth(1);
      await userEvent.click(reversibleOther);
      await expect.element(reversibleOther).toHaveAttribute("aria-checked", "true");
      const other = screen.getByRole("textbox", { name: /^Your answer: 3\. / });
      await expect.element(other).toHaveFocus();
      await userEvent.fill(other, "I have not tried it yet.");
      const review = screen.getByRole("button", { name: "What will be sent" });
      await expect.element(review).toBeEnabled();
      const bar = document.querySelector<HTMLElement>("[data-lazurio-control-plane-bar]")!;
      expect(bar.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      // The list scrolls under the bar: at its end the last item and the bar are both on screen.
      const list = form.firstElementChild as HTMLElement;
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
      list.scrollTop = list.scrollHeight;
      const last = screen.getByRole("article", { name: /^119\. / });
      await expect.element(last).toBeInViewport();
      expect(bar.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      list.scrollTop = 0;

      await userEvent.click(review);
      // The review shows exactly the message "Confirm" sends.
      await expect.element(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
      const sent = document.querySelector("[data-lazurio-control-plane-form] pre")?.textContent;
      expect(sent).toMatch(
        /^Answers from the Control Plane \(.*, revision r7, rev-a\):\n- \[2026-11-28-a0\] Věta /,
      );
      expect(sent).toContain("\n  Own text: Step 2 passed with a warning.\n");
      expect(sent).toMatch(
        /\n- \[2026-11-28-a3\] [^\n]*: no option, own text only\.\n {2}Own text: I have not tried it yet\.$/,
      );
    },
  );
});
