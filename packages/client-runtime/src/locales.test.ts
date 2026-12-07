import { describe, expect, it } from "vite-plus/test";

import { nativeLanguageName, resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "cs", "pt-BR", "zh"];

describe("resolveLocaleSelection", () => {
  it.each([
    [["cs-CZ", "en-US"], "cs", "cs-CZ"],
    [["pt-BR-u-nu-latn", "en-GB"], "pt-BR", "pt-BR-u-nu-latn"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-US"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, SUPPORTED, "en")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });

  it("exposes the native name for Czech", () => {
    expect(nativeLanguageName("cs")).toBe("Čeština");
  });
});
