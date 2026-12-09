import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { ControlPlaneToolkit, refusalOf } from "./controlPlaneTool.ts";

describe("control_plane_publish", () => {
  it("refuses answer buttons outright, and takes exactly one of form and html", () => {
    assert.strictEqual(
      refusalOf({ html: "<p>x</p>", answers: [{ label: "Yes", sentence: "Yes." }] }),
      "`answers` is not accepted: answers are only in `form`.",
    );
    assert.strictEqual(
      refusalOf({ form: {}, answers: [] }),
      "`answers` is not accepted: answers are only in `form`.",
    );
    assert.strictEqual(refusalOf({}), "Give exactly one of `form` and `html`.");
    assert.strictEqual(
      refusalOf({ form: {}, html: "<p>x</p>" }),
      "Give exactly one of `form` and `html`.",
    );
    assert.isNull(refusalOf({ html: "<p>x</p>" }));
    assert.isNull(refusalOf({ form: {} }));
  });
});

const { control_plane_publish: publish, control_plane_update: update } = ControlPlaneToolkit.tools;
// How the MCP server decodes a strict tool's arguments.
const strictly = { onExcessProperty: "error", errors: "all" } as const;
const decodePublish = Schema.decodeUnknownResult(Schema.toCodecJson(publish.parametersSchema));
const decodeUpdate = Schema.decodeUnknownResult(Schema.toCodecJson(update.parametersSchema));
/** Why the server refuses the arguments, or null when it takes them. */
const refusal = (decoded: Result.Result<unknown, unknown>): string | null =>
  Result.isFailure(decoded) ? String(decoded.failure) : null;

describe("the Control Plane tools", () => {
  const form = (item: Record<string, unknown>) => ({
    title: "Control Plane",
    form: {
      schema: 1,
      title: "Ranní přehled",
      revision: "r1",
      sections: [{ id: "ceka", title: "Čeká na vás", items: [item] }],
    },
  });
  const choice = {
    id: "c1",
    kind: "choice",
    title: "Které dny?",
    options: [
      { id: "po", label: "Pondělí", sentence: "V pondělí." },
      { id: "ut", label: "Úterý", sentence: "V úterý." },
    ],
  };

  it("refuses a field its item kind does not declare, by its path, instead of dropping it", () => {
    assert.isTrue(Tool.getStrictMode(publish) === true && Tool.getStrictMode(update) === true);
    assert.isNull(refusal(decodePublish(form(choice), strictly)));
    // Seen live: `recommended` and `note` on a choice vanished and the publish succeeded.
    const message =
      refusal(decodePublish(form({ ...choice, recommended: "po", note: true }), strictly)) ?? "";
    assert.include(message, "recommended");
    assert.include(message, "note");
    assert.include(
      refusal(
        decodeUpdate(
          { baseRevision: "r1", set: [{ section: "ceka", item: { ...choice, steps: [] } }] },
          strictly,
        ),
      ) ?? "",
      "steps",
    );
    // The same update without the undeclared field goes through.
    assert.isNull(
      refusal(
        decodeUpdate({ baseRevision: "r1", set: [{ section: "ceka", item: choice }] }, strictly),
      ),
    );
  });

  it("refuses an option without its sentence, which the answer would otherwise lack", () => {
    const labelOnly = {
      ...choice,
      options: [{ id: "po", label: "Pondělí" }, choice.options[1]],
    };
    assert.isNotNull(refusal(decodePublish(form(labelOnly), strictly)));
  });
});
