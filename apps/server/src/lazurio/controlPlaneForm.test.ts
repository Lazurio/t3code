import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CONTROL_PLANE_FORM_MAX_ITEMS,
  ControlPlaneForm,
  contentDigest,
  normalizeControlPlaneForm,
} from "./controlPlaneForm.ts";

const decode = Schema.decodeUnknownSync(ControlPlaneForm);

const message = {
  id: "zprava-tymu",
  kind: "message",
  title: "Zpráva týmu o pondělí",
  to: "Tým provozu",
  toKind: "group",
  channel: "email",
  subject: "Pondělí",
  attachments: ["plan.pdf"],
  text: "Ahoj, v pondělí začínáme v 9:00.",
} as const;

const { subject: _subject, ...messageWithoutSubject } = message;

const form = (items: ReadonlyArray<unknown>) => ({
  schema: 1,
  title: "Ranní přehled",
  revision: "r1",
  sections: [{ id: "ceka", title: "Čeká na vás", items }],
});

const decision = {
  id: "poradi",
  kind: "decision",
  title: "Nejdřív oprava, potom přejmenování?",
  options: [
    { id: "ano", label: "Ano", sentence: "Ano, nejdřív oprava." },
    { id: "pozdeji", label: "Později" },
  ],
  recommended: "ano",
} as const;

const normalize = (items: ReadonlyArray<unknown>) => normalizeControlPlaneForm(decode(form(items)));

describe("Control Plane form v1", () => {
  it("accepts the eight kinds and gives every item a content digest and a message its digest", () => {
    const result = normalize([
      decision,
      {
        id: "vyber",
        kind: "choice",
        title: "Které dny?",
        options: [
          { id: "ut", label: "Út" },
          { id: "ct", label: "Čt" },
        ],
        max: 2,
      },
      { id: "poznamka", kind: "text", title: "Co dál?" },
      {
        id: "vratne",
        kind: "reversible",
        title: "Odložil jsem build",
        what: "build odložen",
        revertCost: "hodina",
      },
      { id: "bezi", kind: "info", title: "Běží kanár", tone: "ok" },
      {
        id: "smazat",
        kind: "irreversible",
        title: "Smazat repo",
        action: "Smazat repozitář xyz",
        category: "delete",
      },
      message,
      { id: "fronta", kind: "metric", title: "Fronta", view: "gauge", value: 9, max: 20 },
    ]);
    assert.deepStrictEqual(result.problems, []);
    const items = result.form?.sections[0]?.items ?? [];
    assert.strictEqual(items.length, 8);
    assert.isTrue(items.every((item) => /^[0-9a-f]{64}$/.test(item.contentDigest)));
    assert.match(
      items.find((item) => item.kind === "message")?.messageDigest ?? "",
      /^[0-9a-f]{64}$/,
    );
  });

  it("reports every problem a schema cannot express, and no form", () => {
    const result = normalize([
      decision,
      { ...decision, recommended: "neni" },
      {
        id: "odkaz",
        kind: "info",
        title: "Odkaz",
        links: [{ label: "x", url: "http://example.com" }],
      },
      { ...messageWithoutSubject, id: "bez-predmetu" },
      { id: "patri", kind: "text", title: "K čemu", about: "smazat-nic" },
      {
        id: "vyjimka",
        kind: "irreversible",
        title: "Smazat",
        action: "Smazat x",
        category: "delete",
        expiresAt: "2026-12-01T00:00:00Z",
      },
      { id: "graf", kind: "metric", title: "Graf", view: "line" },
    ]);
    assert.isNull(result.form);
    assert.deepStrictEqual(result.problems, [
      'the id "poradi" is used twice',
      'item "poradi": recommended "neni" is no option',
      'item "odkaz": a link must be https:',
      'item "bez-predmetu": an email needs a subject',
      'item "patri": about "smazat-nic" is no item',
      'item "vyjimka": expiresAt belongs to an exception or an access',
      'item "graf": a line needs series',
    ]);
  });

  it("takes a group of one level within one section and refuses chains, cycles and other sections", () => {
    const item = (id: string, about?: string) => ({ ...decision, id, ...(about ? { about } : {}) });
    assert.deepStrictEqual(normalize([item("a"), item("b", "a"), item("c", "a")]).problems, []);
    assert.deepStrictEqual(normalize([item("a", "b"), item("b", "a")]).problems, [
      'item "a": about names "b", which is itself under another item',
      'item "b": about names "a", which is itself under another item',
    ]);
    assert.deepStrictEqual(normalize([item("a"), item("b", "a"), item("c", "b")]).problems, [
      'item "c": about names "b", which is itself under another item',
    ]);
    const twoSections = normalizeControlPlaneForm(
      decode({
        ...form([item("a")]),
        sections: [
          { id: "s1", title: "Jedna", items: [item("a")] },
          { id: "s2", title: "Dvě", items: [item("b", "a")] },
        ],
      }),
    );
    assert.deepStrictEqual(twoSections.problems, [
      'item "b": about names an item in another section',
    ]);
  });

  it("refuses more items than the form holds", () => {
    const items = Array.from({ length: CONTROL_PLANE_FORM_MAX_ITEMS + 1 }, (_, index) => ({
      id: `i-${index}`,
      kind: "info",
      title: "x",
    }));
    assert.deepStrictEqual(normalize(items).problems, [
      `${CONTROL_PLANE_FORM_MAX_ITEMS + 1} items, at most 120`,
    ]);
  });

  it("takes a decision of one option and refuses one of none", () => {
    const one = { ...decision, options: [{ id: "ano", label: "Ano", sentence: "Oprava: ano." }] };
    assert.deepStrictEqual(normalize([one]).problems, []);
    assert.throws(() => normalize([{ ...decision, options: [] }]));
  });

  it("refuses a kind outside the eight and says what to do, but names a known kind's own field", () => {
    assert.throws(
      () => decode(form([{ id: "anketa", kind: "poll", title: "Anketa" }])),
      /kind must be one of decision, .*send it as kind "info"[\s\S]*\["items"\]\[0\]/,
    );
    assert.throws(
      () => decode(form([{ id: "poradi", kind: "decision", title: "Pořadí" }])),
      /Missing key[\s\S]*\["options"\]/,
    );
  });

  it("refuses an id outside the key's shape", () => {
    assert.throws(() => decode(form([{ ...decision, id: "Pořadí" }])));
  });

  it("changes the content digest with every answerable field, not with state or chart data", () => {
    const base = decode(form([decision])).sections[0]!.items[0]!;
    const digest = contentDigest(base);
    assert.strictEqual(contentDigest({ ...base, state: "done" }), digest);
    for (const changed of [
      { ...decision, title: "Jinak" },
      { ...decision, detail: "nový detail" },
      {
        ...decision,
        options: [decision.options[0], { id: "pozdeji", label: "Později", sentence: "Později." }],
      },
      { ...decision, steps: ["Sluč #27"] },
    ]) {
      assert.notStrictEqual(contentDigest(decode(form([changed])).sections[0]!.items[0]!), digest);
    }
    const metric = {
      id: "fronta",
      kind: "metric",
      title: "Fronta",
      view: "gauge",
      value: 9,
    } as const;
    const metricDigest = contentDigest(decode(form([metric])).sections[0]!.items[0]!);
    assert.strictEqual(
      contentDigest(
        decode(form([{ ...metric, value: 12, asOf: "2026-11-28T13:00:00Z" }])).sections[0]!
          .items[0]!,
      ),
      metricDigest,
    );
  });

  it("binds a message's approval to recipient, its kind, channel, subject, attachments and text", () => {
    const digestOf = (item: unknown) =>
      normalize([item]).form?.sections[0]?.items[0]?.messageDigest;
    const digest = digestOf(message);
    for (const changed of [
      { ...message, to: "Jiný tým" },
      { ...message, toKind: "direct" },
      { ...message, channel: "teams" },
      { ...message, subject: "Úterý" },
      { ...message, attachments: ["plan-v2.pdf"] },
      { ...message, text: "Ahoj, v pondělí začínáme v 10:00." },
    ]) {
      assert.notStrictEqual(digestOf(changed), digest);
    }
    assert.strictEqual(digestOf({ ...message, sendWhen: "po sloučení #27" }), digest);
  });
});
