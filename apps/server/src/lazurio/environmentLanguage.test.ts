import { assert, describe, it } from "@effect/vitest";

import { languageOfPreferences } from "./environmentLanguage.ts";

describe("the Environment's language", () => {
  it("is the Folder profile's locale, and nothing for one it does not know or a broken file", () => {
    assert.strictEqual(languageOfPreferences('{"profile":{"locale":"cs"}}'), "cs");
    assert.strictEqual(languageOfPreferences('{"profile":{"locale":"en"}}'), "en");
    assert.strictEqual(languageOfPreferences('{"profile":{"locale":"de"}}'), undefined);
    assert.strictEqual(languageOfPreferences('{"profile":{}}'), undefined);
    assert.strictEqual(languageOfPreferences("null"), undefined);
    assert.strictEqual(languageOfPreferences("{"), undefined);
  });
});
