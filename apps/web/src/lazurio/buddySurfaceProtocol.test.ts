import { describe, expect, it } from "vite-plus/test";

import {
  buddyWindowOf,
  acceptBuddyContext,
  acceptBuddyShown,
  buddyHostElsewhere,
  buddyHostOriginOf,
  buddyLayoutRequest,
  buddyNewTabRefused,
  buddyReady,
  isBuddyPagePath,
} from "./buddySurfaceProtocol";

const host = "https://t3code.vm-01.example.lazurio.io";
const context = (overrides: Record<string, unknown> = {}) => ({
  type: "lazurio.buddy.context",
  v: 1,
  lang: "cs",
  theme: "light",
  environment: { id: "vm-01.example", kind: "work", name: "Pracovní" },
  organization: { slug: "example", name: "Example" },
  app: "chat",
  page: { path: "/thread-1" },
  guide: null,
  ...overrides,
});
const event = (data: unknown, origin = host, fromParent = true) => ({ data, origin, fromParent });

describe("the host Buddy's surface listens to", () => {
  it("is the page around the frame, by its ancestor or else its referrer", () => {
    expect(buddyHostOriginOf(host, "")).toBe(host);
    expect(buddyHostOriginOf(null, `${host}/thread-1`)).toBe(host);
    expect(buddyHostOriginOf(undefined, "https://launchpad.example-person.lazurio.io/files")).toBe(
      "https://launchpad.example-person.lazurio.io",
    );
  });

  it("is no one for another app, domain, depth or the frame's own origin", () => {
    for (const origin of [
      "https://buddy.example-person.lazurio.io",
      "https://dashboard.lazurio.io",
      "https://t3code.vm-01.example.lazurio.ai",
      "https://t3code.a.vm-01.example.lazurio.io",
      "https://t3code.vm-01.example.lazurio.io:8443",
      "http://t3code.vm-01.example.lazurio.io",
    ]) {
      expect(buddyHostOriginOf(origin, "")).toBeNull();
      expect(buddyHostOriginOf(null, `${origin}/`)).toBeNull();
    }
    expect(buddyHostOriginOf("null", "")).toBeNull();
  });

  it("is a Module's app of an Environment, by any one label but the reserved ones", () => {
    for (const origin of [
      "https://deals.vm-01.example.lazurio.io",
      "https://notes.example-person.lazurio.io",
      "https://my-notes.vm-01.example.lazurio.io",
    ]) {
      expect(buddyHostOriginOf(origin, "")).toBe(origin);
      expect(buddyHostOriginOf(null, `${origin}/deals/42`)).toBe(origin);
    }
  });

  it("is no one for Buddy's window, the Environment browser, the gateway's names or a lookalike", () => {
    for (const origin of [
      "https://buddy.vm-01.example.lazurio.io",
      "https://browser.vm-01.example.lazurio.io",
      "https://browser.example-person.lazurio.io",
      "https://oauth2.vm-01.example.lazurio.io",
      "https://api.vm-01.example.lazurio.io",
      "https://well-known.vm-01.example.lazurio.io",
      "https://deals.example.lazurio.app.evil.example",
      "https://x.deals.example.lazurio.app",
      "https://deals.example.lazurio.app:8443",
      "https://deals.a.b.c.lazurio.io",
      "https://example.lazurio.io",
      "https://Deals.vm-01.example.lazurio.io",
      "https://deals.vm-01.example.lazurio.io.evil.example",
    ]) {
      expect(buddyHostOriginOf(origin, "")).toBeNull();
    }
  });
});

describe("whether Buddy's window sits on another Environment's page", () => {
  const buddy = "https://buddy.example-person.lazurio.io";

  it("is so on a host of another Environment, whose frames refuse Buddy's pages", () => {
    expect(buddyHostElsewhere(host, buddy)).toBe(true);
    expect(buddyHostElsewhere("https://launchpad.example-other.lazurio.io", buddy)).toBe(true);
  });

  it("is not so on his own Environment's page, without a host, or off an app origin", () => {
    expect(buddyHostElsewhere("https://t3code.example-person.lazurio.io", buddy)).toBe(false);
    expect(buddyHostElsewhere("https://launchpad.example-person.lazurio.io", buddy)).toBe(false);
    expect(buddyHostElsewhere(null, buddy)).toBe(false);
    expect(buddyHostElsewhere(host, "http://127.0.0.1:5733")).toBe(false);
  });
});

describe("why Buddy's window cannot show Nová karta", () => {
  const buddy = "https://buddy.example-person.lazurio.io";

  it("is another Environment on its pages, a Module's included", () => {
    expect(buddyNewTabRefused(host, buddy)).toBe("environment");
    expect(buddyNewTabRefused("https://deals.vm-01.example.lazurio.io", buddy)).toBe("environment");
  });

  it("is a Module's page on his own Environment, whose Nová karta it may not frame", () => {
    expect(buddyNewTabRefused("https://notes.example-person.lazurio.io", buddy)).toBe("module");
  });

  it("is nothing on his own Launchpad, T3 Code or MausBot, without a host, or off an app origin", () => {
    for (const app of ["launchpad", "t3code", "mausbot"])
      expect(buddyNewTabRefused(`https://${app}.example-person.lazurio.io`, buddy)).toBeNull();
    expect(buddyNewTabRefused(null, buddy)).toBeNull();
    expect(
      buddyNewTabRefused("https://notes.example-person.lazurio.io", "http://127.0.0.1:5733"),
    ).toBeNull();
  });
});

describe("a context from the host", () => {
  it("is taken from the parent on the host's origin about the host's own Environment", () => {
    expect(acceptBuddyContext(event(context()), host)).toEqual({
      lang: "cs",
      theme: "light",
      environment: { id: "vm-01.example", kind: "work", name: "Pracovní" },
      organization: { slug: "example", name: "Example" },
      app: "chat",
      page: { path: "/thread-1" },
      guide: null,
    });
    const personal = "https://launchpad.example-person.lazurio.io";
    expect(
      acceptBuddyContext(
        event(
          context({
            environment: { id: "example-person", kind: "personal", name: "Osobní" },
            organization: null,
            app: "apps",
            page: { path: "/" },
          }),
          personal,
        ),
        personal,
      )?.environment,
    ).toEqual({ id: "example-person", kind: "personal", name: "Osobní" });
  });

  it("is dropped from another window, origin or Environment", () => {
    expect(acceptBuddyContext(event(context(), host, false), host)).toBeNull();
    expect(
      acceptBuddyContext(event(context(), "https://launchpad.vm-01.example.lazurio.io"), host),
    ).toBeNull();
    expect(
      acceptBuddyContext(
        event(context({ environment: { id: "vm-02.example", kind: "work", name: "Jiné" } })),
        host,
      ),
    ).toBeNull();
    expect(
      acceptBuddyContext(
        event(context({ environment: { id: "vm-01.example", kind: "personal", name: "Osobní" } })),
        host,
      ),
    ).toBeNull();
    expect(acceptBuddyContext(event(context()), null)).toBeNull();
  });

  it("is dropped whole for any defect in its data", () => {
    for (const data of [
      context({ v: 2 }),
      context({ extra: true }),
      context({ environment: { id: "vm-01.example", kind: "work", name: "Pracovní", token: "x" } }),
      context({ environment: { id: "vm-01.example", kind: "work", name: "Line\nbreak" } }),
      context({ environment: { id: "vm-01.example", kind: "work", name: "N".repeat(129) } }),
      context({ page: { path: "/files?token=secret" } }),
      context({ page: { path: "/files#ticket" } }),
      context({ app: "module" }),
      context({ guide: { explainer: "files", step: 17 } }),
      context({ organization: { slug: " example", name: "Example" } }),
      context({ environment: null }),
      JSON.parse(`{"__proto__":{"admin":true},${JSON.stringify(context()).slice(1)}`),
      [context()],
      "lazurio.buddy.context",
    ])
      expect(acceptBuddyContext(event(data), host)).toBeNull();
  });
});

describe("whether the host's window shows the frame", () => {
  const shown = (value: unknown, overrides: Record<string, unknown> = {}) => ({
    type: "lazurio.buddy.shown",
    v: 1,
    shown: value,
    ...overrides,
  });

  it("is taken from the parent on the host's origin, and dropped whole for any defect", () => {
    expect(acceptBuddyShown(event(shown(false)), host)).toBe(false);
    expect(acceptBuddyShown(event(shown(true)), host)).toBe(true);
    for (const [data, origin, fromParent, hostOrigin] of [
      [shown(false), host, false, host],
      [shown(false), "https://launchpad.vm-01.example.lazurio.io", true, host],
      [shown(false), host, true, null],
      [shown("false"), host, true, host],
      [shown(false, { v: 2 }), host, true, host],
      [shown(false, { extra: true }), host, true, host],
      [context(), host, true, host],
    ] as const)
      expect(acceptBuddyShown(event(data, origin, fromParent), hostOrigin)).toBeNull();
  });
});

describe("what the frame sends", () => {
  it("is ready and a request for one of the three sizes", () => {
    expect(buddyReady()).toEqual({ type: "lazurio.buddy.ready", v: 1 });
    expect(buddyLayoutRequest("panel")).toEqual({
      type: "lazurio.buddy.layout",
      v: 1,
      mode: "panel",
    });
    expect(buddyLayoutRequest("fullscreen")?.mode).toBe("fullscreen");
    expect(buddyLayoutRequest("closed")?.mode).toBe("closed");
    expect(buddyLayoutRequest("maximized")).toBeNull();
  });

  it("names a page by its path only", () => {
    expect(isBuddyPagePath("/settings/general")).toBe(true);
    for (const path of ["files", "//evil.example/x", "/a b", "/a\\b", "/a?b", "/a#b", ""])
      expect(isBuddyPagePath(path)).toBe(false);
  });
});

describe("the window Buddy is asked from (plan B1, LazurioPlatform#1554)", () => {
  it("is Lazurio's own app, a Module's development version or an Application, by the origin", () => {
    expect(buddyWindowOf("https://launchpad.vm-01.acme.lazurio.io", "vm-01.acme")).toEqual({
      kind: "lazurio",
    });
    expect(buddyWindowOf("https://t3code.example-person.lazurio.io", "example-person")).toEqual({
      kind: "lazurio",
    });
    expect(buddyWindowOf("https://deals.vm-01.acme.lazurio.io", "vm-01.acme")).toEqual({
      kind: "staging",
      module: "deals",
      environment: "vm-01.acme",
    });
    expect(buddyWindowOf("https://deals.acme.lazurio.app", null)).toEqual({
      kind: "production",
      application: "deals",
      organization: "acme",
    });
  });

  it("is nothing for a Module of another Environment than the context's, or any other origin", () => {
    expect(buddyWindowOf("https://deals.vm-02.acme.lazurio.io", "vm-01.acme")).toBeNull();
    expect(buddyWindowOf("https://deals.vm-01.acme.lazurio.io", null)).toBeNull();
    for (const origin of [
      null,
      "https://buddy.vm-01.acme.lazurio.io",
      "https://browser.vm-01.acme.lazurio.io",
      "https://api.vm-01.acme.lazurio.io",
      "http://deals.vm-01.acme.lazurio.io",
      "https://deals.vm-01.acme.lazurio.io:8443",
      "https://deals.vm-01.acme.lazurio.io/path",
      "https://Deals.vm-01.acme.lazurio.io",
      "https://deals.vm-01.acme.lazurio.io.evil.example",
      "https://acme.lazurio.app",
      "https://x.deals.acme.lazurio.app",
      "http://deals.acme.lazurio.app",
      "https://deals.acme.lazurio.app.evil.example",
    ])
      expect(buddyWindowOf(origin, "vm-01.acme")).toBeNull();
  });
});

describe("an Organization's Application as a host (plan B2)", () => {
  const app = "https://deals.example.lazurio.app";
  const buddy = "https://buddy.example-person.lazurio.io";
  const context = (environment: unknown, organization: unknown) => ({
    type: "lazurio.buddy.context",
    v: 1,
    lang: "cs",
    theme: "light",
    environment,
    organization,
    app: null,
    page: { path: "/deals" },
    guide: null,
  });

  it("is a host, elsewhere for Buddy's pages, and refuses Nová karta with its own reason", () => {
    expect(buddyHostOriginOf(app, "")).toBe(app);
    expect(buddyHostElsewhere(app, buddy)).toBe(true);
    expect(buddyNewTabRefused(app, buddy)).toBe("application");
  });

  it("gives a context with no Environment and its own Organization, and nothing else", () => {
    const own = context(null, { slug: "example", name: "Example" });
    expect(acceptBuddyContext({ data: own, origin: app, fromParent: true }, app)).toMatchObject({
      environment: null,
      organization: { slug: "example" },
    });
    for (const data of [
      context(
        { id: "vm-01.example", kind: "work", name: "Pracovní" },
        { slug: "example", name: "E" },
      ),
      context(null, { slug: "other", name: "Other" }),
      context(null, null),
    ])
      expect(acceptBuddyContext({ data, origin: app, fromParent: true }, app)).toBeNull();
    expect(
      acceptBuddyContext(
        { data: own, origin: "https://x.example.lazurio.app", fromParent: true },
        app,
      ),
    ).toBeNull();
    expect(acceptBuddyContext({ data: own, origin: app, fromParent: false }, app)).toBeNull();
  });

  it("hears shown and layout from it", () => {
    const shown = { type: "lazurio.buddy.shown", v: 1, shown: true };
    expect(acceptBuddyShown({ data: shown, origin: app, fromParent: true }, app)).toBe(true);
  });
});
