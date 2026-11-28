import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { act, render } from "../../test/render";
import { receiveControlPlaneSnapshot } from "./LazurioControlPlane";
import { LazurioControlPlaneForm } from "./LazurioControlPlaneForm";

const environmentId = EnvironmentId.make("env-control-plane-form");
const long = "nejneobhospodařovávatelnějšími ";
const unbroken = `https://example.com/${"a".repeat(300)}`;

/** The worst a description may carry: 60 items, sentences of 2 KiB, unbroken text, every kind. */
const worstForm = () => ({
  schema: 1,
  title: `Ranní přehled ${long.repeat(4)}`,
  revision: "r7",
  sections: [
    {
      id: "ceka",
      title: "Čeká na vás",
      items: Array.from({ length: 60 }, (_, index) => {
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
async function setup(width: number, height: number) {
  const threadId = `thread-buddy-${width}`;
  await page.viewport(width, height);
  await act(() =>
    receiveControlPlaneSnapshot(environmentId, {
      threadId,
      attachmentId: "buddy-0000000a-0000-4000-8000-00000000000a-form",
      title: "Control Plane",
      revision: "rev-a",
      answers: [],
      form: worstForm(),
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

      const firstOption = screen.getByRole("radio", { name: new RegExp(long.trim()) }).first();
      await userEvent.click(firstOption);
      const review = screen.getByRole("button", { name: "What will be sent" });
      await expect.element(review).toBeEnabled();
      const bar = document.querySelector<HTMLElement>("[data-lazurio-control-plane-bar]")!;
      expect(bar.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);

      await userEvent.click(review);
      // The review shows exactly the message "Confirm" sends.
      await expect.element(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
      const sent = document.querySelector("[data-lazurio-control-plane-form] pre")?.textContent;
      expect(sent).toMatch(
        /^Answers from the Control Plane \(.*, revision r7, rev-a\):\n- \[2026-11-28-a0\] Věta /,
      );
    },
  );
});
