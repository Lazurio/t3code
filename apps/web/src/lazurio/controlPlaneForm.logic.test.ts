import { describe, expect, it } from "vite-plus/test";

import {
  type Drafts,
  awaitsBuddy,
  canDispatchBatchPart,
  confirmable,
  confirmableBatch,
  draftsAfterSend,
  draftsFor,
  EXPIRY_STEP_MS,
  expiryTimerDelay,
  formTime,
  groupedItems,
  outgoingBatch,
  outgoingMessage,
  normalizeDrafts,
  nextBoundary,
  nextPressingId,
  parseControlPlaneForm,
  pressingItems,
  urgencyOf,
  reopened,
  sentAfter,
  settledItems,
  textParts,
  unfoldedFor,
  withChange,
  withFolded,
} from "./controlPlaneForm.logic";

const form = (items: ReadonlyArray<Record<string, unknown>>) =>
  parseControlPlaneForm({
    schema: 1,
    title: "Ranní přehled",
    revision: "r7",
    sections: [{ id: "ceka", title: "Čeká na vás", items }],
  })!;

const decision = {
  id: "2026-11-28-a1",
  kind: "decision",
  title: "Nejdřív oprava?",
  contentDigest: "d1",
  note: true,
  options: [
    { id: "ano", label: "Ano", sentence: "Ano, nejdřív oprava." },
    { id: "ne", label: "Ne" },
  ],
};

describe("the Control Plane form", () => {
  it("draws a known kind it does not answer as info, and drops another kind and a link that is not https", () => {
    const view = form([
      {
        id: "x1",
        kind: "irreversible",
        title: "Smazat zálohu",
        contentDigest: "d9",
        action: "Smaže <script>alert(1)</script> zálohu.",
        links: [
          { label: "web", url: "http://example.com" },
          { label: "issue", url: "https://example.com/1" },
        ],
      },
    ]);
    const item = view.sections[0]!.items[0]!;
    expect(item.kind).toBe("info");
    expect(item.detail).toBe("Smaže <script>alert(1)</script> zálohu.");
    expect(item.links).toEqual([{ label: "issue", url: "https://example.com/1" }]);
    const unknown = form([{ id: "a1", kind: "poll", title: "Anketa", contentDigest: "d1" }]);
    expect(unknown.sections[0]!.items).toEqual([]);
  });

  it("keeps an answer in progress only under the same id and content digest", () => {
    const drafts: Drafts = {
      "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" } },
      t1: { digest: "old", value: { kind: "text", text: "starý text" } },
      gone: { digest: "g", value: { kind: "text", text: "pryč" } },
    };
    const view = form([
      decision,
      { id: "t1", kind: "text", title: "Co dál?", contentDigest: "new" },
    ]);
    expect(Object.keys(draftsFor(view, drafts))).toEqual(["2026-11-28-a1"]);
    const info = form([{ id: "i1", kind: "info", title: "Běží zálohy", contentDigest: "d4" }]);
    const ownOnly: Drafts = { i1: { digest: "d4", own: "Zálohy padají v noci." } };
    expect(draftsFor(info, ownOnly)).toEqual(ownOnly);
    const otherChosen: Drafts = { "2026-11-28-a1": { digest: "d1", other: true } };
    expect(draftsFor(form([decision]), otherChosen)).toEqual(otherChosen);
    // "Jiná odpověď" chosen without text sends nothing yet.
    expect(outgoingMessage(form([decision]), "x", otherChosen, true, 0)).toBeNull();
    // A decision's note from before every item had its own text: moved to the own text, once.
    const single = form([decision]);
    const item = single.sections[0]!.items[0]!;
    const stored = {
      "2026-11-28-a1": {
        digest: "d1",
        value: { kind: "decision", option: "ano", note: "jen dnes" },
      },
    } as unknown as Drafts;
    const migrated = normalizeDrafts(stored);
    expect(migrated).toEqual({
      "2026-11-28-a1": {
        digest: "d1",
        value: { kind: "decision", option: "ano" },
        own: "jen dnes",
      },
    });
    // Cleared, the old note does not come back.
    const cleared = withChange(migrated, item, { own: "" });
    expect(draftsFor(single, cleared)["2026-11-28-a1"]?.own).toBeUndefined();
    // Sent unchanged, it is not ready to send again.
    const sent = outgoingMessage(single, "x", draftsFor(single, migrated), true, 0)!;
    expect(draftsAfterSend(migrated, sent)).toEqual({});
    const done = form([{ ...decision, state: "done" }]);
    expect(draftsFor(done, drafts)).toEqual({});
  });

  it("writes one message: the sentence of a choice, else title and label, and own text on its own line", () => {
    const view = form([
      decision,
      {
        id: "c1",
        kind: "choice",
        title: "Kdo?",
        contentDigest: "d2",
        min: 1,
        max: 2,
        options: [
          { id: "a", label: "Anna" },
          { id: "b", label: "Bob", sentence: "Bob to vezme." },
          { id: "c", label: "Cyril" },
        ],
      },
      { id: "t1", kind: "text", title: "Co dál?", contentDigest: "d3" },
      { id: "i1", kind: "info", title: "Běží zálohy", contentDigest: "d4" },
    ]);
    const drafts: Drafts = {
      "2026-11-28-a1": {
        digest: "d1",
        value: { kind: "decision", option: "ne" },
        own: " Krok 2 prošel,\nale hlásil varování. ",
      },
      c1: { digest: "d2", value: { kind: "choice", options: ["a", "b"] } },
      t1: { digest: "d3", value: { kind: "text", text: "   " } },
      i1: { digest: "d4", own: "Zálohy padají v noci." },
    };
    expect(outgoingMessage(view, "abc123", drafts, true, 0)).toMatchObject({
      text: [
        "Odpovědi z Control Plane (Ranní přehled, revize r7, abc123):",
        "- [2026-11-28-a1] Nejdřív oprava?: Ne",
        "  Vlastní text:  Krok 2 prošel,",
        "    ale hlásil varování. ",
        "- [c1] Kdo?: Anna; Bob to vezme.",
        "- [i1] Běží zálohy: bez volby, jen vlastní text.",
        "  Vlastní text: Zálohy padají v noci.",
      ].join("\n"),
      ids: ["2026-11-28-a1", "c1", "i1"],
    });
    const tooMany: Drafts = {
      c1: { digest: "d2", value: { kind: "choice", options: ["a", "b", "c"] } },
    };
    expect(outgoingMessage(view, "abc123", tooMany, true, 0)).toBeNull();
  });

  it("draws every item exactly once, whatever its about says", () => {
    const info = (id: string, about?: string) => ({
      id,
      kind: "info",
      title: id,
      contentDigest: id,
      ...(about ? { about } : {}),
    });
    const drawn = (items: ReadonlyArray<Record<string, unknown>>) =>
      groupedItems(form(items).sections[0]!).map(
        ({ item, grouped }) => `${item.id}${grouped ? "<" : ""}`,
      );
    expect(drawn([info("a"), info("b", "a"), info("c", "b")])).toEqual(["a", "b<", "c"]);
    expect(drawn([info("a", "b"), info("b", "a")])).toEqual(["a", "b"]);
    expect(drawn([info("x", "missing"), info("y", "y")])).toEqual(["x", "y"]);
  });

  it("sends only the reviewed message, and keeps an answer changed while it was sent", () => {
    const view = form([
      decision,
      { id: "t1", kind: "text", title: "Co dál?", contentDigest: "d3" },
    ]);
    const drafts: Drafts = {
      "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" } },
      t1: { digest: "d3", value: { kind: "text", text: "zítra" } },
    };
    const reviewed = outgoingMessage(view, "x", drafts, true, 0)!;
    expect(confirmable(reviewed, outgoingMessage(view, "x", drafts, true, 0))).toBe(true);
    const edited: Drafts = {
      ...drafts,
      t1: { digest: "d3", value: { kind: "text", text: "pozítří" } },
    };
    expect(confirmable(reviewed, outgoingMessage(view, "x", edited, true, 0))).toBe(false);
    expect(confirmable(reviewed, null)).toBe(false);
    expect(draftsAfterSend(edited, reviewed)).toEqual({ t1: edited.t1 });
  });

  it("sends a decision of one option only once it is switched on", () => {
    const view = form([
      { ...decision, options: [{ id: "ano", label: "Ano", sentence: "Oprava: ano." }] },
    ]);
    expect(view.sections[0]!.items[0]!.kind).toBe("decision");
    expect(outgoingMessage(view, "x", {}, true, 0)).toBeNull();
    const on: Drafts = {
      "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" } },
    };
    expect(outgoingMessage(view, "x", on, true, 0)?.text).toContain(
      "- [2026-11-28-a1] Oprava: ano.",
    );
  });

  it("reaches a far deadline in steps a browser timeout can hold", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(expiryTimerDelay(1_000, 0)).toBe(1_050);
    expect(expiryTimerDelay(30 * day, 0)).toBe(EXPIRY_STEP_MS);
    expect(EXPIRY_STEP_MS).toBeLessThan(2 ** 31 - 1);
    expect(expiryTimerDelay(0, 5_000)).toBe(50);
  });

  it("offers no revert after the item's last moment", () => {
    const view = form([
      {
        id: "r1",
        kind: "reversible",
        title: "Zrušil jsem schůzku",
        contentDigest: "d5",
        what: "Schůzka v pátek se zruší.",
        revertibleUntil: "2026-11-28T12:00:00Z",
      },
    ]);
    const revert: Drafts = { r1: { digest: "d5", value: { kind: "reversible", keep: false } } };
    const before = Date.parse("2026-11-28T11:00:00Z");
    const after = Date.parse("2026-11-28T13:00:00Z");
    expect(outgoingMessage(view, "x", revert, true, before)?.text).toContain(
      "- [r1] Zrušil jsem schůzku: Vrátit: Schůzka v pátek se zruší.",
    );
    expect(outgoingMessage(view, "x", revert, true, after)).toBeNull();
  });

  it("shows a time in the person's zone and words, with the year only when it is another one", () => {
    const now = Date.parse("2026-11-29T00:00:00Z");
    const until = formTime("2026-12-05T12:00:00Z", "cs", now, "Europe/Prague");
    expect(until).toContain("13:00");
    expect(until).toMatch(/^so\b/);
    expect(until).not.toMatch(/2026|T12|Z/);
    expect(formTime("2027-01-05T12:00:00Z", "en", now, "Europe/Prague")).toContain("2027");
    expect(formTime("příští pátek", "cs", now)).toBe("příští pátek");
  });

  it("links https addresses in a step's text and leaves the rest, and other schemes, as text", () => {
    expect(textParts("Otevřete https://example.com/klic. Pak potvrďte.")).toEqual([
      { text: "Otevřete " },
      { url: "https://example.com/klic" },
      { text: ". Pak potvrďte." },
    ]);
    expect(textParts("(viz https://example.com/a?b=1)")).toEqual([
      { text: "(viz " },
      { url: "https://example.com/a?b=1" },
      { text: ")" },
    ]);
    // A bracket the address opened is its own; the sentence's full stop is not.
    expect(textParts("Viz https://en.wikipedia.org/wiki/Function_(mathematics).")).toEqual([
      { text: "Viz " },
      { url: "https://en.wikipedia.org/wiki/Function_(mathematics)" },
      { text: "." },
    ]);
    expect(textParts("http://example.com javascript:alert(1)")).toEqual([
      { text: "http://example.com javascript:alert(1)" },
    ]);
  });

  it("settles what went for exactly this content and what Buddy closed, and opens it again", () => {
    const view = form([
      decision,
      { id: "i1", kind: "info", title: "Běží zálohy", contentDigest: "d4" },
      { id: "x1", kind: "info", title: "Hotovo", contentDigest: "d5", state: "done" },
    ]);
    const drafts: Drafts = {
      "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" }, own: "dnes" },
    };
    const message = outgoingMessage(view, "x", drafts, true, 0)!;
    const sent = sentAfter({}, message, "2026-11-29T09:00:00Z");
    expect(sent["2026-11-28-a1"]).toMatchObject({
      digest: "d1",
      at: "2026-11-29T09:00:00Z",
      said: "- [2026-11-28-a1] Ano, nejdřív oprava.\n  Vlastní text: dnes",
    });
    const split = settledItems(view, sent);
    expect(split.open.sections[0]!.items.map((item) => item.id)).toEqual(["i1"]);
    expect(split.settled.map(({ item, sent: went }) => [item.id, went !== null])).toEqual([
      ["2026-11-28-a1", true],
      ["x1", false],
    ]);
    // Buddy changed the item: it is open again and the old answer is forgotten.
    const changed = settledItems(form([{ ...decision, contentDigest: "d1b" }]), sent);
    expect(changed.settled).toEqual([]);
    expect(changed.sent).toEqual({});
    expect(split.settled.map(({ reopenable }) => reopenable)).toEqual([true, false]);
    // Buddy closed an item that was answered: what went still shows, and it does not open again.
    const closed = settledItems(form([{ ...decision, state: "done" }]), sent);
    expect(closed.settled).toMatchObject([{ reopenable: false, sent: { digest: "d1" } }]);
    // "Odpovědět znovu": open again with the answer that went.
    const again = reopened(sent, {}, "2026-11-28-a1");
    expect(again.sent).toEqual({});
    expect(again.drafts["2026-11-28-a1"]).toEqual(drafts["2026-11-28-a1"]);
  });

  it("folds an answer that waits for Buddy marked as waiting: own text without a choice and Upravit znění", () => {
    const item = parseControlPlaneForm({
      schema: 1,
      title: "Ranní přehled",
      revision: "r7",
      sections: [{ id: "ceka", title: "Čeká na vás", items: [decision] }],
    })!.sections[0]!.items[0]!;
    const d = (draft: object) => ({ digest: "d1", ...draft });
    expect(awaitsBuddy(item, d({ own: "Proč?" }))).toBe(true);
    expect(awaitsBuddy(item, d({ value: { kind: "decision", option: null }, own: "Proč?" }))).toBe(
      true,
    );
    expect(awaitsBuddy(item, d({ value: { kind: "decision", option: "ano" }, other: true }))).toBe(
      true,
    );
    expect(awaitsBuddy(item, d({ value: { kind: "decision", option: "ano" } }))).toBe(false);
    expect(awaitsBuddy(item, d({ value: { kind: "decision", option: "ano" }, own: "dnes" }))).toBe(
      false,
    );
    const message = { ...item, kind: "message" } as unknown as typeof item;
    for (const [choice, waits] of [
      ["approve", false],
      ["reject", false],
      ["edit", true],
    ] as const)
      expect(awaitsBuddy(message, d({ value: { kind: "message", choice, text: "" } }))).toBe(waits);

    const view = parseControlPlaneForm({
      schema: 1,
      title: "Ranní přehled",
      revision: "r7",
      sections: [
        { id: "ceka", title: "Čeká na vás", items: [decision] },
        { id: "jine", title: "Jiné", items: [{ ...decision, id: "b1", contentDigest: "b1" }] },
      ],
    })!;
    const went = (id: string, digest: string, draft: object) => ({
      [id]: { digest, at: "2026-11-29T09:00:00Z", said: `- [${id}]`, draft: { digest, ...draft } },
    });
    const split = settledItems(view, {
      ...went("2026-11-28-a1", "d1", { own: "Jaké jméno klíče?" }),
      ...went("b1", "b1", { value: { kind: "decision", option: "ano" } }),
    });
    // Both went: they fold, the question marked as waiting for Buddy, and both sections go.
    expect(split.open.sections).toEqual([]);
    expect(split.settled.map(({ item: settled, waiting }) => [settled.id, waiting])).toEqual([
      ["2026-11-28-a1", true],
      ["b1", false],
    ]);
    expect(Object.keys(split.sent).toSorted()).toEqual(["2026-11-28-a1", "b1"]);
    // Buddy closing the item closes it: it no longer waits for him.
    const closed = settledItems(
      parseControlPlaneForm({
        schema: 1,
        title: "Ranní přehled",
        revision: "r8",
        sections: [{ id: "ceka", title: "Čeká na vás", items: [{ ...decision, state: "done" }] }],
      })!,
      went("2026-11-28-a1", "d1", { own: "Jaké jméno klíče?" }),
    );
    expect(closed.settled).toMatchObject([{ waiting: false, reopenable: false }]);
  });

  it("marks an item due today or past due, and counts the pressing ones still without an answer", () => {
    const now = Date.parse("2026-11-29T10:00:00Z");
    const view = form([
      {
        id: "a",
        kind: "info",
        title: "Po termínu",
        contentDigest: "a",
        deadlineAt: "2026-11-29T08:00:00Z",
      },
      {
        id: "b",
        kind: "info",
        title: "Dnes",
        contentDigest: "b",
        deadlineAt: "2026-11-29T15:00:00Z",
      },
      {
        id: "c",
        kind: "info",
        title: "Zítra",
        contentDigest: "c",
        deadlineAt: "2026-11-30T08:00:00Z",
      },
      { id: "d", kind: "info", title: "Bez termínu", contentDigest: "d" },
      {
        id: "e",
        kind: "info",
        title: "Uzavřené",
        contentDigest: "e",
        deadlineAt: "2026-11-29T08:00:00Z",
        state: "done",
      },
    ]);
    const items = view.sections[0]!.items;
    expect(items.map((item) => urgencyOf(item, now, "Europe/Prague"))).toEqual([
      "overdue",
      "today",
      null,
      null,
      null,
    ]);
    // 23:30 in Prague is already tomorrow there.
    const late = form([
      {
        id: "f",
        kind: "info",
        title: "Pozdě",
        contentDigest: "f",
        deadlineAt: "2026-11-29T23:30:00Z",
      },
    ]);
    expect(urgencyOf(late.sections[0]!.items[0]!, now, "Europe/Prague")).toBeNull();
    expect(pressingItems(view, now, "Europe/Prague")).toEqual(["a", "b"]);
    // The clock next changes the form at item b's due time; item c's day starts after that.
    expect(nextBoundary(view, now)).toBe(Date.parse("2026-11-29T15:00:00Z"));
    const dayOfC = new Date(Date.parse("2026-11-30T08:00:00Z"));
    dayOfC.setHours(0, 0, 0, 0);
    expect(nextBoundary(view, Date.parse("2026-11-29T15:00:00Z"))).toBe(dayOfC.getTime());
    // "Další spěchající" goes on from the last one, and back to the first after the last.
    expect(nextPressingId(["a", "b"], null)).toBe("a");
    expect(nextPressingId(["a", "b"], "a")).toBe("b");
    expect(nextPressingId(["a", "b"], "b")).toBe("a");
    expect(nextPressingId(["a", "b"], "gone")).toBe("a");
    expect(nextPressingId([], "a")).toBeNull();
  });

  it("draws a message whole and answers it on its digest: approve, edit with new wording, or reject", () => {
    const wording = "Ahoj týme,\nzítra začínáme v 9:00.";
    const message = {
      id: "m1",
      kind: "message",
      title: "Zpráva týmu Kompas",
      contentDigest: "dm",
      to: "Tým Kompas",
      toKind: "group",
      channel: "email",
      subject: "Zítřek",
      attachments: ["plan.pdf"],
      text: wording,
      sendWhen: "dnes v 17:00",
      messageDigest: "abc123",
    };
    const view = form([message, { ...message, id: "m2", messageDigest: undefined }]);
    const [item, broken] = view.sections[0]!.items;
    expect(item).toMatchObject({ kind: "message", to: "Tým Kompas", attachments: ["plan.pdf"] });
    // Without the server's digest it cannot be approved: it reads as info.
    expect(broken!.kind).toBe("info");
    const answer = (value: Record<string, unknown>) =>
      outgoingMessage(view, "x", { m1: { digest: "dm", value } } as unknown as Drafts, true, 0);
    const approved = answer({ kind: "message", choice: "approve", text: "" })!;
    expect(approved.text).toContain("- [m1] Zpráva týmu Kompas: Schválit znění (otisk abc123).");
    expect(approved.wordings).toEqual([
      expect.objectContaining({ id: "m1", text: wording, edited: false, subject: "Zítřek" }),
    ]);
    const edited = answer({ kind: "message", choice: "edit", text: "Ahoj,\nzačínáme v 10:00." })!;
    expect(edited.text).toContain(
      "- [m1] Zpráva týmu Kompas: Upravit znění (otisk abc123). Nové znění:\n    Ahoj,\n    začínáme v 10:00.",
    );
    expect(edited.wordings[0]).toMatchObject({ text: "Ahoj,\nzačínáme v 10:00.", edited: true });
    const rejected = answer({ kind: "message", choice: "reject", text: "" })!;
    expect(rejected.text).toContain("Zamítnout znění (otisk abc123).");
    expect(rejected.wordings).toEqual([]);
    // An edit with no wording is no answer yet.
    expect(answer({ kind: "message", choice: "edit", text: "  " })).toBeNull();
  });

  it("draws an irreversible step whole and sends it alone, approved or rejected on its digest", () => {
    const step = {
      id: "s1",
      kind: "irreversible",
      title: "Smazat zálohy Chatu",
      contentDigest: "ds",
      action: "Smaže zálohy Chatu z 27. 11.\nNejde vrátit.",
      category: "delete",
    };
    const access = {
      id: "s2",
      kind: "irreversible",
      title: "Přístup pro Alenu",
      contentDigest: "da",
      action: "Alena dostane čtení repozitáře Kompas.",
      category: "access",
      expiresAt: "2026-12-06T18:00:00Z",
    };
    const view = form([decision, step, access, { ...step, id: "s3", category: "unknown" }]);
    const [, item, timed, broken] = view.sections[0]!.items;
    expect(item).toMatchObject({ kind: "irreversible", category: "delete", action: step.action });
    expect(timed).toMatchObject({ kind: "irreversible", expiresAt: "2026-12-06T18:00:00Z" });
    // A category the server does not know cannot be approved: it reads as info.
    expect(broken!.kind).toBe("info");
    const drafts = {
      "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" } },
      s1: { digest: "ds", value: { kind: "irreversible", choice: "approve" } },
    } as unknown as Drafts;
    const approved = outgoingMessage(view, "x", drafts, true, 0)!;
    // The step goes alone with its sentence word for word and its digest; the decision waits.
    expect(approved.ids).toEqual(["s1"]);
    expect(approved.text).toContain(
      "- [s1] Smazat zálohy Chatu: Schválit nevratný krok (otisk ds). Krok:\n    Smaže zálohy Chatu z 27. 11.\n    Nejde vrátit.",
    );
    expect(approved.text).not.toContain("2026-11-28-a1");
    expect(approved.held).toBe(1);
    expect(approved.step).toMatchObject({ id: "s1", approved: true, category: "delete" });
    // After it went, the decision is what is left to send.
    const next = outgoingMessage(view, "x", draftsAfterSend(drafts, approved), true, 0)!;
    expect(next.ids).toEqual(["2026-11-28-a1"]);
    expect(next.step).toBeNull();
    expect(next.held).toBe(0);
    const rejected = outgoingMessage(
      view,
      "x",
      {
        s2: { digest: "da", value: { kind: "irreversible", choice: "reject" } },
      } as unknown as Drafts,
      true,
      0,
    )!;
    expect(rejected.text).toContain(
      "- [s2] Přístup pro Alenu: Zamítnout nevratný krok (otisk da).",
    );
    expect(rejected.step).toMatchObject({ approved: false });
    // Own text on a step is no consent: it goes with the rest and waits for Buddy.
    const asked = outgoingMessage(
      view,
      "x",
      {
        "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" } },
        s1: { digest: "ds", own: "Které zálohy přesně?" },
      } as unknown as Drafts,
      true,
      0,
    )!;
    expect(asked.ids).toEqual(["2026-11-28-a1", "s1"]);
    expect(asked.step).toBeNull();
    expect(awaitsBuddy(item!, { digest: "ds", own: "Které zálohy přesně?" })).toBe(true);

    // The step that goes alone is the first in reading order: a step about another item is drawn
    // under it, before a later top step.
    const grouped = form([
      { id: "p1", kind: "info", title: "Úklid záloh", contentDigest: "dp" },
      { ...step, id: "s9", title: "Druhý krok", contentDigest: "d9" },
      { ...step, id: "s8", title: "Krok k úklidu", contentDigest: "d8", about: "p1" },
    ]);
    const both = {
      s9: { digest: "d9", value: { kind: "irreversible", choice: "approve" } },
      s8: { digest: "d8", value: { kind: "irreversible", choice: "approve" } },
    } as unknown as Drafts;
    expect(outgoingMessage(grouped, "x", both, true, 0)!.ids).toEqual(["s8"]);

    expect(
      awaitsBuddy(item!, { digest: "ds", value: { kind: "irreversible", choice: "approve" } }),
    ).toBe(false);
  });

  it("folds open sections by id, and unfolds the one that holds the item Next pressing goes to", () => {
    const view = parseControlPlaneForm({
      schema: 1,
      title: "Ranní přehled",
      revision: "r8",
      sections: [
        { id: "noc", title: "Noc", items: [{ ...decision, id: "n1" }] },
        { id: "ceka", title: "Čeká na vás", items: [{ ...decision, id: "c1" }] },
      ],
    })!;
    expect(withFolded([], "noc", true)).toEqual(["noc"]);
    expect(withFolded(["noc"], "noc", true)).toEqual(["noc"]);
    expect(withFolded(["noc", "ceka"], "noc", false)).toEqual(["ceka"]);
    expect(unfoldedFor(["noc", "ceka"], view, "c1")).toEqual(["noc"]);
    // An item no section holds leaves every fold as it is.
    expect(unfoldedFor(["noc"], view, "gone")).toEqual(["noc"]);
  });

  it("batches every answered irreversible step as its own standalone message before regular answers", () => {
    const rawItems = [
      decision,
      {
        id: "s1",
        kind: "irreversible",
        title: "Smazat zálohy Chatu",
        contentDigest: "ds1",
        action: "Smaže zálohy Chatu z 27. 11.",
        category: "delete",
      },
      {
        id: "m1",
        kind: "message",
        title: "Zpráva týmu",
        contentDigest: "dm1",
        to: "Tým",
        toKind: "group",
        channel: "email",
        text: "Ahoj týme, zítra v 9.",
        messageDigest: "mw1",
      },
      {
        id: "s2",
        kind: "irreversible",
        title: "Vydat novou verzi",
        contentDigest: "ds2",
        action: "Zveřejní verzi pro uživatele.",
        category: "publish",
      },
      {
        id: "s3",
        kind: "irreversible",
        title: "Udělit přístup",
        contentDigest: "ds3",
        action: "Přidá účet do týmu.",
        category: "access",
      },
    ];
    const view = form(rawItems);
    const drafts = {
      "2026-11-28-a1": { digest: "d1", value: { kind: "decision", option: "ano" } },
      s1: {
        digest: "ds1",
        value: { kind: "irreversible", choice: "approve" },
        own: "Zkontrolováno",
      },
      m1: { digest: "dm1", value: { kind: "message", choice: "approve", text: "" } },
      s2: { digest: "ds2", value: { kind: "irreversible", choice: "reject" } },
      // Own text without a choice on an irreversible step is never consent.
      s3: { digest: "ds3", own: "Komu přesně?" },
    } as unknown as Drafts;

    const batchCs = outgoingBatch(view, "rev-1", drafts, true, 0)!;
    expect(batchCs.messages).toHaveLength(3);
    expect(batchCs.ids).toEqual(["s1", "s2", "2026-11-28-a1", "m1", "s3"]);
    expect(batchCs.steps).toEqual([
      expect.objectContaining({
        id: "s1",
        digest: "ds1",
        approved: true,
        own: "Zkontrolováno",
      }),
      expect.objectContaining({ id: "s2", digest: "ds2", approved: false }),
    ]);
    expect(batchCs.wordings).toEqual([expect.objectContaining({ id: "m1", edited: false })]);
    expect(batchCs.messages[0]!.ids).toEqual(["s1"]);
    expect(batchCs.messages[0]!.text).toContain(
      "- [s1] Smazat zálohy Chatu: Schválit nevratný krok (otisk ds1). Krok:\n    Smaže zálohy Chatu z 27. 11.\n  Vlastní text: Zkontrolováno",
    );
    expect(batchCs.messages[0]!.text).not.toContain("[s2]");
    expect(batchCs.messages[0]!.text).not.toContain("[m1]");
    expect(batchCs.messages[1]!.ids).toEqual(["s2"]);
    expect(batchCs.messages[1]!.text).toContain(
      "- [s2] Vydat novou verzi: Zamítnout nevratný krok (otisk ds2).",
    );
    expect(batchCs.messages[2]!.ids).toEqual(["2026-11-28-a1", "m1", "s3"]);
    expect(batchCs.messages[2]!.step).toBeNull();
    expect(batchCs.messages[2]!.text).toContain(
      "- [s3] Udělit přístup: bez volby, jen vlastní text.\n  Vlastní text: Komu přesně?",
    );

    const batchEn = outgoingBatch(view, "rev-1", drafts, false, 0)!;
    expect(batchEn.messages).toHaveLength(3);
    expect(batchEn.messages[0]!.text).toContain(
      "Answers from the Control Plane (Ranní přehled, revision r7, rev-1):",
    );
    expect(batchEn.messages[0]!.text).toContain("Approve the irreversible step (digest ds1)");
    expect(batchEn.messages[1]!.text).toContain("Reject the irreversible step (digest ds2)");
    expect(batchEn.messages[2]!.text).toContain(
      "- [s3] Udělit přístup: no option, own text only.\n  Own text: Komu přesně?",
    );

    expect(confirmableBatch(batchCs, outgoingBatch(view, "rev-1", drafts, true, 0))).toBe(true);
    expect(confirmableBatch(batchCs, outgoingBatch(view, "rev-2", drafts, true, 0))).toBe(false);
    expect(confirmableBatch(batchCs, null)).toBe(false);
  });

  it("re-validates each batch part before dispatch and blocks duplicates, revision drift, digest drift, and expired reverts", () => {
    const rawForm = (revision: string, s2Digest = "ds2", until = "2026-12-01T12:00:00Z") => ({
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
              action: "Druhý nevratný krok.",
              category: "publish",
            },
            {
              id: "r1",
              kind: "reversible",
              title: "Vratný krok",
              contentDigest: "dr1",
              what: "Přesunutý termín.",
              revertibleUntil: until,
            },
          ],
        },
      ],
    });
    const beforeExpiry = Date.parse("2026-12-01T11:00:00Z");
    const afterExpiry = Date.parse("2026-12-01T13:00:00Z");
    const live1 = { revision: "rev-1", form: rawForm("r7") };
    const view = parseControlPlaneForm(live1.form)!;
    const drafts = {
      s1: { digest: "ds1", value: { kind: "irreversible", choice: "approve" } },
      s2: { digest: "ds2", value: { kind: "irreversible", choice: "approve" } },
      r1: { digest: "dr1", value: { kind: "reversible", keep: false } },
    } as unknown as Drafts;
    const batch = outgoingBatch(view, "rev-1", drafts, true, beforeExpiry)!;
    expect(batch.messages).toHaveLength(3);

    // Part 0 is valid before send.
    expect(
      canDispatchBatchPart(
        batch.messages[0]!,
        "rev-1",
        "r7",
        live1,
        drafts,
        {},
        true,
        beforeExpiry,
      ),
    ).toBe(true);

    // After part 0 succeeds and is recorded as sent, part 0 cannot be sent again while part 1 can.
    const sent1 = sentAfter({}, batch.messages[0]!, "2026-12-01T11:01:00Z");
    const drafts1 = draftsAfterSend(drafts, batch.messages[0]!);
    expect(
      canDispatchBatchPart(
        batch.messages[0]!,
        "rev-1",
        "r7",
        live1,
        drafts,
        sent1,
        true,
        beforeExpiry,
      ),
    ).toBe(false);
    expect(
      canDispatchBatchPart(
        batch.messages[1]!,
        "rev-1",
        "r7",
        live1,
        drafts1,
        sent1,
        true,
        beforeExpiry,
      ),
    ).toBe(true);

    // A revision change mid-send blocks part 1 even if contentDigest stayed the same.
    expect(
      canDispatchBatchPart(
        batch.messages[1]!,
        "rev-1",
        "r7",
        { revision: "rev-2", form: rawForm("r7") },
        drafts1,
        sent1,
        true,
        beforeExpiry,
      ),
    ).toBe(false);

    // Changed contentDigest blocks part 1 (never transfer consent).
    expect(
      canDispatchBatchPart(
        batch.messages[1]!,
        "rev-1",
        "r7",
        { revision: "rev-1", form: rawForm("r7", "ds2-changed") },
        drafts1,
        sent1,
        true,
        beforeExpiry,
      ),
    ).toBe(false);

    // An expired revert deadline mid-send blocks the regular part.
    expect(
      canDispatchBatchPart(
        batch.messages[2]!,
        "rev-1",
        "r7",
        live1,
        drafts1,
        sent1,
        true,
        afterExpiry,
      ),
    ).toBe(false);
  });
});
