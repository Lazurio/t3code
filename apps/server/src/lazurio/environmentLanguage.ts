/**
 * Lazurio overlay (plan LZD-0051, C7): the Environment's language, as the Lazurio Folder of the
 * person the server runs as keeps it (`~/Lazurio/.lazurio/preferences.json`, `profile.locale`), the
 * same one Lazurio's own pages read. The Control Plane form speaks it whatever the browser's is.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export type EnvironmentLanguage = "cs" | "en";

/** The Folder's language in its preferences, or undefined when they name none it knows. */
export function languageOfPreferences(text: string): EnvironmentLanguage | undefined {
  try {
    const locale: unknown = (JSON.parse(text) as { profile?: { locale?: unknown } } | null)?.profile
      ?.locale;
    return locale === "cs" || locale === "en" ? locale : undefined;
  } catch {
    return undefined;
  }
}

/** The Environment's language now, or undefined where no Folder says it. */
export const environmentLanguage = Effect.gen(function* () {
  const home = (yield* HostProcess.Environment).HOME;
  if (home === undefined || home === "") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs
    .readFileString(path.join(home, "Lazurio", ".lazurio", "preferences.json"))
    .pipe(Effect.orElseSucceed(() => null));
  return text === null ? undefined : languageOfPreferences(text);
});
