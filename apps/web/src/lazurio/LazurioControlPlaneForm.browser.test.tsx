import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, fakeTimers, render } from "../../test/render";
import { receiveControlPlaneSnapshot } from "./LazurioControlPlane";
import { LazurioControlPlaneForm } from "./LazurioControlPlaneForm";

// Sending reaches no server here: a sent turn succeeds.
vi.mock("~/state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => ({ _tag: "Success" }),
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

  // Two short paths (Lazurio/t3code#290): the clock alone, then the count and "Next pressing".
  const pressingForm = async (threadId: string) => {
    const decisionDue = (id: string, deadlineAt: string) => ({
      id,
      kind: "decision",
      title: `Rozhodnutí ${id}`,
      contentDigest: id,
      deadlineAt,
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
                decisionDue("p1", "2026-11-29T08:00:00Z"),
                decisionDue("p2", "2026-11-29T15:00:00Z"),
                decisionDue("p3", "2026-12-01T08:00:00Z"),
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
    using _timers = fakeTimers({ now: Date.parse("2026-11-29T10:00:00Z") });
    await using screen = await pressingForm("thread-buddy-pressing-clock");
    await expect.element(screen.getByText(/^Overdue · /)).toBeVisible();
    await expect.element(screen.getByText(/^Today /)).toBeVisible();
    // The form stays open: at p2's due time it goes overdue, and p3 becomes due today at its day.
    await act(() => vi.advanceTimersByTime(5 * 60 * 60 * 1000 + 60 * 1000));
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Today"));
    // One step at a time to p3's day: each step's render schedules the next timer.
    const startOfP3Day = new Date(Date.parse("2026-12-01T08:00:00Z"));
    startOfP3Day.setHours(0, 0, 0, 0);
    const day = 24 * 60 * 60 * 1000;
    // From the fake clock's 15:01Z to just past p3's day start, in steps a timer can hold.
    const from = Date.parse("2026-11-29T15:01:00Z");
    const steps = Math.ceil((startOfP3Day.getTime() + 1000 - from) / day);
    const last = startOfP3Day.getTime() + 1000 - from - (steps - 1) * day;
    for (let step = 0; step < steps; step++)
      await act(() => vi.advanceTimersByTime(step === steps - 1 ? last : day));
    await expect.element(screen.getByText(/^Today /)).toBeVisible();
  });

  it("counts what presses until its answer went, and Next pressing goes item by item", async () => {
    await page.viewport(390, 844);
    using _timers = fakeTimers({ now: Date.parse("2026-11-29T10:00:00Z") });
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
    using _timers = fakeTimers({ now: Date.parse("2026-11-29T10:00:00Z") });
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

  it("says what is ready after each irreversible step goes alone, so the rest can go next", async () => {
    // Matěj's evening of 2026-12-07: two irreversible steps went one by one, then the rest. The bar
    // said only "Odesláno" while the other answers stayed filled in and ready to send.
    const threadId = "thread-buddy-held";
    const decision = (id: string) => ({
      id,
      kind: "decision",
      title: `Rozhodnutí ${id}`,
      contentDigest: id,
      options: [{ id: "a", label: "Ano" }],
    });
    const step = (id: string, title: string) => ({
      id,
      kind: "irreversible",
      title,
      contentDigest: `d${id}`,
      action: `${title}: přesná věta kroku.`,
      category: "delete",
    });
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
                step("s1", "Smazat zálohy Chatu"),
                step("s2", "Smazat staré větve"),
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
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(0));
    await userEvent.click(screen.getByRole("radio", { name: "Schválit" }).nth(1));
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Připraveno: nevratný krok a 3 odpovědi, odešlou se zvlášť");
    const sendOnce = async () => {
      await userEvent.click(screen.getByRole("button", { name: "Co se odešle" }));
      await userEvent.click(screen.getByRole("button", { name: "Potvrdit" }));
    };
    await sendOnce();
    // The first step went; the bar says it, and what is ready for the next send.
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(
        "Odesláno Buddymu. Připraveno: nevratný krok a 2 odpovědi, odešlou se zvlášť",
      );
    await sendOnce();
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Odesláno Buddymu. Připraveno: 2 odpovědi");
    // The answers left are still chosen and go with one more send, without touching them again.
    await sendOnce();
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent?.trim()).toBe("Odesláno Buddymu."),
    );
    expect(screen.container.querySelectorAll("article")).toHaveLength(0);
  });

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
