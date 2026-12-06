// Lazurio overlay: on Buddy's Control Plane, a message to approve shows its whole wording, with
// no fold, and the answers come under its last line. The form is the stored record a publish
// leaves (`apps/server/src/lazurio/controlPlane.ts`), written before the window connects.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect } from "e2e";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { startBuddyStack } from "./buddy-stack.ts";
import { runPromise, test, WEB } from "./t3.ts";

const NAME = "control-plane-message";
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// Mirrors `createDeterministicAttachmentId` (apps/server/src/attachmentStore.ts), which the
// scripts project cannot import.
const deterministicId = Effect.fn("scenario.deterministicId")(function* (
  threadId: string,
  stableKey: string,
) {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80)
    .replace(/[-_]+$/g, "");
  const hex = yield* (yield* Digest.Digest).digestHex(
    Digest.sha256,
    new TextEncoder().encode(yield* encodeRecord([threadId, stableKey])),
  );
  const hash = hex.slice(0, 32);
  return `${segment}-${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
});

const sentence =
  "Posílám shrnutí dnešní schůzky a návrh dalšího postupu, abychom se mohli rozhodnout do pátku. ";
const LAST_LINE = "Děkuji a ozvi se, kdyby něco nesedělo.";
const wording = `Ahoj Martine,\n\n${sentence.repeat(19)}\n\n${LAST_LINE}`;

test(
  "a message to approve on the Control Plane shows its whole wording",
  WEB,
  async ({ app, screen, browser }) => {
    const stack = await startBuddyStack({ name: NAME });
    try {
      await app.open(await stack.pairingUrl(stack.buddyOrigin));
      await expect(browser).not.toHaveURL(/\/pair(?:[?#]|$)/, { timeout: 60_000 });
      await expect(screen.getByRole("textbox")).toBeVisible({ timeout: 60_000 });
      const buddyPath = await browser.evaluate(() => location.pathname);
      const threadId = decodeURIComponent(buddyPath.split("/").filter(Boolean).at(-1) ?? "");

      const revision = "scenario-message";
      const [recordName, formId] = await runPromise(
        Effect.all([
          deterministicId(threadId, "lazurio-control-plane"),
          deterministicId(threadId, `lazurio-control-plane:form:${revision}`),
        ]).pipe(Effect.provide(NodeCrypto.layer)),
      );
      const record = {
        threadId,
        attachmentId: `${formId}-form`,
        title: "Ranní přehled",
        revision,
        publishedAt: "2026-12-02T18:00:00.000Z",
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
                  id: "m1",
                  kind: "message",
                  title: "Odpověď Martinovi ke schůzce",
                  contentDigest: "scenario-content",
                  to: "Martin",
                  toKind: "direct",
                  channel: "email",
                  subject: "Shrnutí schůzky",
                  text: wording,
                  messageDigest: "scenario-message",
                },
              ],
            },
          ],
        },
      };
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const directory = `${T3_HOME}-${NAME}/userdata/lazurio/control-plane`;
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(`${directory}/${recordName}.json`, yield* encodeRecord(record));
        }),
      );
      // The window reads the stored form when its stream connects.
      await browser.reload();
      await screen.getByRole("button", "Control Plane").tap();
      await expect(screen.getByText("Odpověď Martinovi ke schůzce")).toBeVisible({
        timeout: 30_000,
      });
      await app.screenshot("message-on-the-card");

      const shown = await browser.evaluate(() => {
        const text = document.querySelector<HTMLElement>(
          "[data-lazurio-control-plane-form] blockquote p",
        );
        return text === null
          ? null
          : { whole: text.scrollHeight <= text.clientHeight + 1, text: text.textContent ?? "" };
      });
      expect(shown?.text).toBe(wording);
      expect(shown?.whole).toBe(true);
      await expect(screen.getByRole("button", "Whole wording")).not.toBeVisible();
    } finally {
      await stack.stop();
    }
  },
);
