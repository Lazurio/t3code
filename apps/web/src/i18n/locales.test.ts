// @effect-diagnostics-next-line nodeBuiltinImport:off -- sync fixture read avoids static JSON literal type expansion
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { SUPPORTED_LOCALES, resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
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

  it("ships a complete Czech catalog matching every key in en.json", () => {
    expect(SUPPORTED_LOCALES).toContain("cs");
    const enCatalog = JSON.parse(
      NodeFS.readFileSync(new URL("./translations/en.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const csCatalog = JSON.parse(
      NodeFS.readFileSync(new URL("./translations/cs.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const enKeys = Object.keys(enCatalog).toSorted();
    const csKeys = Object.keys(csCatalog).toSorted();
    expect(csKeys).toEqual(enKeys);
    const serialized = JSON.stringify(csCatalog);
    expect(serialized).not.toContain("T3 Code");
  });
});
