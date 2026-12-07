// @effect-diagnostics-next-line nodeBuiltinImport:off -- sync fixture read avoids static JSON literal type expansion
import * as NodeFS from "node:fs";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { SUPPORTED_LOCALES, resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it("defaults client language to system so fresh profiles follow host/browser locale", () => {
    expect(DEFAULT_CLIENT_SETTINGS.language).toBe("system");
    expect(resolveWebLocaleSelection(DEFAULT_CLIENT_SETTINGS.language, ["cs-CZ"])).toEqual({
      catalogLocale: "cs",
      formattingLocale: undefined,
    });
  });

  it.each([
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["system", ["cs-CZ", "en-US"], "cs", undefined],
    ["cs", ["en-US"], "cs", "cs"],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "fr",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, ["cs-CZ", "cs"])).toEqual({
      catalogLocale: "cs",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
    });
  });

  it("ships a complete Czech catalog covering every key in en.json without T3 Code branding", () => {
    expect(SUPPORTED_LOCALES).toContain("cs");
    const enCatalog = JSON.parse(
      NodeFS.readFileSync(new URL("./translations/en.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const csCatalog = JSON.parse(
      NodeFS.readFileSync(new URL("./translations/cs.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const missingKeys = Object.keys(enCatalog)
      .filter((key) => !(key in csCatalog))
      .toSorted();
    expect(missingKeys).toEqual([]);
    const serialized = JSON.stringify(csCatalog);
    expect(serialized).not.toContain("T3 Code");
  });
});
