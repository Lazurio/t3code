import { assert, describe, it } from "@effect/vitest";

import { refusalOf } from "./controlPlaneTool.ts";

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
