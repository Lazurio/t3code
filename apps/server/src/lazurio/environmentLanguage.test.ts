// @effect-diagnostics nodeBuiltinImport:off - Folders with preferences under a temporary home.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { languageOfFolder, languageOfPreferences } from "./environmentLanguage.ts";

/** A Folder with the given locale in its preferences, at `root`. */
const folderAt = (root: string, locale: string) => {
  NodeFS.mkdirSync(NodePath.join(root, ".lazurio"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, ".lazurio", "preferences.json"),
    JSON.stringify({ profile: { locale } }),
  );
  return root;
};

const read = (folder: string | undefined, home: string) =>
  languageOfFolder(folder).pipe(
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provide(NodeServices.layer),
  );

describe("the Environment's language", () => {
  it("is the Folder profile's locale, and nothing for one it does not know or a broken file", () => {
    assert.strictEqual(languageOfPreferences('{"profile":{"locale":"cs"}}'), "cs");
    assert.strictEqual(languageOfPreferences('{"profile":{"locale":"en"}}'), "en");
    assert.strictEqual(languageOfPreferences('{"profile":{"locale":"de"}}'), undefined);
    assert.strictEqual(languageOfPreferences('{"profile":{}}'), undefined);
    assert.strictEqual(languageOfPreferences("null"), undefined);
    assert.strictEqual(languageOfPreferences("{"), undefined);
  });

  it.live(
    "is read from the configured Folder, also outside ~/Lazurio, and from ~/Lazurio only without one",
    () =>
      Effect.gen(function* () {
        const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "environment-language-"));
        folderAt(NodePath.join(home, "Lazurio"), "en");
        const elsewhere = folderAt(NodePath.join(home, "srv", "folder"), "cs");
        // A configured Folder wins over ~/Lazurio.
        assert.strictEqual(yield* read(elsewhere, home), "cs");
        // Buddy's own T3 Code is configured with Buddy's layer of a Folder.
        const buddyLayer = NodePath.join(elsewhere, ".agents", "buddy");
        NodeFS.mkdirSync(buddyLayer, { recursive: true });
        assert.strictEqual(yield* read(buddyLayer, home), "cs");
        // A configured Folder without preferences says nothing; ~/Lazurio is another Folder's.
        const bare = NodePath.join(home, "bare");
        NodeFS.mkdirSync(bare);
        assert.strictEqual(yield* read(bare, home), undefined);
        // Nor does any other Folder read the one two levels above it.
        folderAt(NodePath.join(home, "srv"), "cs");
        const nested = NodePath.join(home, "srv", "a", "b");
        NodeFS.mkdirSync(nested, { recursive: true });
        assert.strictEqual(yield* read(nested, home), undefined);
        // Without a configured Folder: ~/Lazurio.
        assert.strictEqual(yield* read(undefined, home), "en");
      }),
  );
});
