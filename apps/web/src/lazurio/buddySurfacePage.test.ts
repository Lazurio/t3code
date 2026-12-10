import { OrchestrationMessageContext } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  isProductionPageRecord,
  pageRecordOf,
  productionRecordOf,
  withPageRecord,
  withPageReference,
} from "./buddySurfacePage";
import type { BuddyContext } from "./buddySurfaceProtocol";

const context = (overrides: Partial<BuddyContext> = {}): BuddyContext => ({
  lang: "cs",
  theme: "light",
  environment: { id: "example-person", kind: "personal", name: "Example Person" },
  organization: null,
  app: "apps",
  page: { path: "/apps" },
  guide: null,
  ...overrides,
});

const encodeContext = Schema.encodeUnknownSync(OrchestrationMessageContext);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

describe("the page Buddy is asked from", () => {
  it("is one record per page, with the facts the server reads", () => {
    const record = pageRecordOf(context());
    expect(record).toMatchObject({
      version: 1,
      kind: "lazurio-page",
      label: "Apps /apps",
      payload: {
        v: 1,
        environment: { id: "example-person", kind: "personal", name: "Example Person" },
        organization: null,
        app: "apps",
        page: { path: "/apps" },
      },
    });
    expect(pageRecordOf(context())?.contextId).toBe(record?.contextId);
    expect(pageRecordOf(context({ page: { path: "/apps/chat" } }))?.contextId).not.toBe(
      record?.contextId,
    );
    expect(pageRecordOf(context({ app: null, lang: "en" }))?.label).toBe("Example Person /apps");
    expect(pageRecordOf(context({ environment: null }))).toBeNull();
  });

  it("says a Module's or an Application's window on its chip and in its payload (plan B1)", () => {
    const staging = { kind: "staging", module: "deals", environment: "example-person" } as const;
    const record = pageRecordOf(context({ app: null, page: { path: "/deals" } }), staging);
    expect(record?.label).toBe("STAGING deals /deals");
    expect(record?.payload).toMatchObject({ window: staging });
    expect(record?.contextId).not.toBe(
      pageRecordOf(context({ app: null, page: { path: "/deals" } }))?.contextId,
    );
    const production = { kind: "production", application: "deals", organization: "acme" } as const;
    expect(pageRecordOf(context({ app: null }), production)?.label).toBe("PROD deals /apps");
    // An Application's page names no Environment and still gets its record.
    const prod = pageRecordOf(
      context({ environment: null, organization: { slug: "acme", name: "Acme" }, app: null }),
      production,
    );
    expect(prod?.label).toBe("PROD deals /apps");
    expect(prod?.payload).toMatchObject({ environment: null, window: production });
    expect(pageRecordOf(context({ environment: null }))).toBeNull();
    // Without the page's context (none yet, refused or removed), the Application's window still
    // gives a record that carries its routing.
    const routing = productionRecordOf(production);
    expect(routing.label).toBe("PROD deals");
    expect(routing.payload).toMatchObject({
      environment: null,
      organization: { slug: "acme" },
      page: { path: "/" },
      window: production,
    });
    expect(productionRecordOf(production).contextId).toBe(routing.contextId);
    // Lazurio's own app keeps its chip, and the payload says the window.
    expect(pageRecordOf(context(), { kind: "lazurio" })?.label).toBe("Apps /apps");
  });

  it("travels with a message the person wrote, and is a valid message context", () => {
    const record = pageRecordOf(context());
    const text = withPageReference("Co tu vidím?", record);
    expect(text).toMatch(/^Co tu vidím\? \[Apps \/apps\]\(t3-context:\/\/v1\/lazurio-page\//);
    const sent = withPageRecord(undefined, record, text);
    expect(sent?.records).toEqual([record]);
    // The wire schema keeps it as a context record of its own kind.
    expect(decodeContext(encodeContext(sent)).records).toEqual([record]);
    // Once per message, even when asked twice.
    expect(withPageRecord(sent, record, text)).toBe(sent);
  });

  it("stays out of an empty message and of a message that does not refer to it", () => {
    const record = pageRecordOf(context());
    expect(withPageReference("  ", record)).toBe("  ");
    expect(withPageReference("Ahoj", null)).toBe("Ahoj");
    expect(withPageRecord(undefined, record, "Ahoj")).toBeUndefined();
    expect(withPageRecord(undefined, null, "Ahoj")).toBeUndefined();
    // An Application's record joins every message, also one without text (attachments only).
    const production = productionRecordOf({
      kind: "production",
      application: "deals",
      organization: "acme",
    });
    expect(isProductionPageRecord(production)).toBe(true);
    expect(isProductionPageRecord(record!)).toBe(false);
    expect(withPageRecord(undefined, production, "")?.records).toEqual([production]);
    expect(withPageRecord(undefined, production, "Ahoj")?.records).toEqual([production]);
  });
});
