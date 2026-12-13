import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateClientSettings } from "~/hooks/useSettings";
import { getI18nSnapshot, setHostLocale, startI18n, subscribeI18n } from "~/i18n/runtime";
import { render } from "../../test/render";
import { BuddyPanelElsewhere } from "./BuddyPanelElsewhere";
import { BuddySurfaceLayout, useCzech } from "./BuddySurface";
import type { BuddyContext } from "./buddySurfaceProtocol";
import { followAppsLanguage } from "./language";
import { NewTabButton } from "./LazurioNewTab";
import { prefersCzech } from "./threadTabs";

const frame = vi.hoisted(() => ({ context: null as BuddyContext | null }));
vi.mock(import("./useBuddyFrame"), async (original) => ({
  ...(await original()),
  useBuddyFrame: () => ({
    framed: frame.context !== null,
    context: frame.context,
    layout: "panel" as const,
    shown: null,
    mode: null,
    requestLayout: () => {},
  }),
}));

const hostPage = (lang: BuddyContext["lang"]): BuddyContext => ({
  lang,
  theme: "light",
  environment: { id: "example", kind: "personal", name: "Personal" },
  organization: null,
  app: "apps",
  page: { path: "/apps" },
  guide: null,
});

let i18nStarted = false;

async function languageEnvironment(input: {
  readonly browserLanguages: ReadonlyArray<string>;
  readonly language: string;
  readonly hostLang: BuddyContext["lang"] | null;
}) {
  if (!i18nStarted) {
    startI18n();
    i18nStarted = true;
  }
  const languagesSpy = vi
    .spyOn(navigator, "languages", "get")
    .mockReturnValue(input.browserLanguages);
  const languageSpy = vi
    .spyOn(navigator, "language", "get")
    .mockReturnValue(input.browserLanguages[0] ?? "en");
  frame.context = input.hostLang === null ? null : hostPage(input.hostLang);
  await updateClientSettings({ language: input.language });
  window.dispatchEvent(new Event("languagechange"));
  return {
    [Symbol.asyncDispose]: async () => {
      frame.context = null;
      setHostLocale(null);
      await updateClientSettings({ language: "system" });
      languagesSpy.mockRestore();
      languageSpy.mockRestore();
      window.dispatchEvent(new Event("languagechange"));
    },
  };
}

function LanguageProbe() {
  const czech = useCzech(true);
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  return (
    <output data-catalog-locale={locale} data-czech={String(czech)}>
      {locale}
    </output>
  );
}

const surface = () => (
  <BuddySurfaceLayout>
    <LanguageProbe />
  </BuddySurfaceLayout>
);

describe("Buddy surface language stays unified with the i18n catalog", () => {
  it("renders Czech out of the box with DEFAULT_CLIENT_SETTINGS on a Czech browser or host", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["cs-CZ", "en-US"],
      language: DEFAULT_CLIENT_SETTINGS.language,
      hostLang: null,
    });

    await using screen = await render(
      <div>
        <BuddySurfaceLayout>
          <LanguageProbe />
        </BuddySurfaceLayout>
        <NewTabButton />
      </div>,
    );
    await vi.waitFor(() => {
      expect(DEFAULT_CLIENT_SETTINGS.language).toBe("system");
      expect(getI18nSnapshot().locale).toBe("cs");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("true");
      expect(screen.container.querySelector('button[aria-label="Nová karta"]')).not.toBeNull();
    });
  });

  it("follows the host page language when setting is system (Czech host on English browser)", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["en-US"],
      language: "system",
      hostLang: "cs",
    });

    await using screen = await render(surface());
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("cs");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("true");
      expect(screen.container.querySelector('button[aria-label="Zavřít"]')).not.toBeNull();
      expect(
        screen.container.querySelector('button[aria-label="Na celou obrazovku"]'),
      ).not.toBeNull();
      expect(prefersCzech()).toBe(true);
    });
  });

  it("follows the host page language when setting is system (English host on Czech browser)", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["cs-CZ"],
      language: "system",
      hostLang: "en",
    });

    await using screen = await render(surface());
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("en");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("false");
      expect(screen.container.querySelector('button[aria-label="Close"]')).not.toBeNull();
      expect(screen.container.querySelector('button[aria-label="Full screen"]')).not.toBeNull();
      expect(prefersCzech()).toBe(false);
    });
  });

  it("keeps Buddy controls and catalog in Czech when Czech is explicitly chosen on an English host", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["en-US"],
      language: "cs",
      hostLang: "en",
    });

    await using screen = await render(surface());
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("cs");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("true");
      expect(screen.container.querySelector('button[aria-label="Zavřít"]')).not.toBeNull();
      expect(
        screen.container.querySelector('button[aria-label="Na celou obrazovku"]'),
      ).not.toBeNull();
      expect(prefersCzech()).toBe(true);
    });
  });

  it("keeps Buddy controls and catalog in English when English is explicitly chosen on a Czech host", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["cs-CZ"],
      language: "en",
      hostLang: "cs",
    });

    await using screen = await render(surface());
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("en");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("false");
      expect(screen.container.querySelector('button[aria-label="Close"]')).not.toBeNull();
      expect(screen.container.querySelector('button[aria-label="Full screen"]')).not.toBeNull();
      expect(prefersCzech()).toBe(false);
    });
  });

  it("switches live when the explicit setting changes between Czech, German and system", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["en-US"],
      language: "system",
      hostLang: "cs",
    });

    await using screen = await render(surface());
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("cs");
      expect(screen.container.querySelector('button[aria-label="Zavřít"]')).not.toBeNull();
    });

    await updateClientSettings({ language: "de" });
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("de");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("false");
      expect(screen.container.querySelector('button[aria-label="Close"]')).not.toBeNull();
    });

    await updateClientSettings({ language: "system" });
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("cs");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("true");
      expect(screen.container.querySelector('button[aria-label="Zavřít"]')).not.toBeNull();
    });
  });

  it("respects an explicit Czech choice outside a frame on an English browser", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["en-US"],
      language: "cs",
      hostLang: null,
    });

    await using screen = await render(surface());
    await vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe("cs");
      expect(screen.container.querySelector("output")?.getAttribute("data-czech")).toBe("true");
      expect(prefersCzech()).toBe(true);
    });
  });

  it("updates already-mounted overlay controls live when the language setting changes", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["en-US"],
      language: "en",
      hostLang: null,
    });

    await using screen = await render(
      <div>
        <NewTabButton />
        <BuddyPanelElsewhere />
      </div>,
    );
    await vi.waitFor(() => {
      expect(screen.container.querySelector('button[aria-label="New tab"]')).not.toBeNull();
      expect(screen.container.textContent).toContain("Open Buddy in a new tab");
    });

    await updateClientSettings({ language: "cs" });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('button[aria-label="Nová karta"]')).not.toBeNull();
      expect(screen.container.textContent).toContain("Otevřít Buddyho v nové kartě");
    });

    await updateClientSettings({ language: "en" });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('button[aria-label="New tab"]')).not.toBeNull();
      expect(screen.container.textContent).toContain("Open Buddy in a new tab");
    });
  });

  it("names a Module's page as the reason on it, and another Environment otherwise", async () => {
    await using _env = await languageEnvironment({
      browserLanguages: ["cs-CZ"],
      language: "cs",
      hostLang: null,
    });

    await using screen = await render(
      <div>
        <div data-testid="module">
          <BuddyPanelElsewhere reason="module" />
        </div>
        <div data-testid="environment">
          <BuddyPanelElsewhere reason="environment" />
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      const text = (id: string) =>
        screen.container.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";
      expect(text("module")).toContain("protože jste na stránce modulu");
      expect(text("environment")).toContain("protože jste na stránce jiného Prostředí");
      expect(text("module")).toContain("Otevřít Buddyho v nové kartě");
    });
  });
});

it("ordinary Chat follows Apps on system and keeps a choice made before the document arrives", async () => {
  await using _env = await languageEnvironment({
    browserLanguages: ["en-US"],
    language: "system",
    hostLang: null,
  });
  await using screen = await render(<NewTabButton />);
  const ready = Promise.withResolvers<(locale: unknown) => void>();
  const stop = vi.fn();
  const leave = followAppsLanguage(
    Promise.resolve({
      subscribeAppsLocale(listener) {
        listener(null);
        ready.resolve(listener);
        return stop;
      },
    }),
  );
  const notify = await ready.promise;
  const check = (locale: string, label: string) =>
    vi.waitFor(() => {
      expect(getI18nSnapshot().locale).toBe(locale);
      expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toBe(label);
    });
  try {
    await updateClientSettings({ language: "en" });
    notify("cs");
    await check("en", "New tab");
    await updateClientSettings({ language: "system" });
    await check("cs", "Nová karta");
    notify("de");
    await check("en", "New tab");
    notify("cs");
    await check("cs", "Nová karta");
  } finally {
    leave();
  }
  expect(stop).toHaveBeenCalledOnce();
  notify("cs");
  await check("en", "New tab");
});
