/**
 * Lazurio overlay (plan LZD-0051, C7): the Environment's language, as the Lazurio Folder keeps it
 * (`<Folder>/.lazurio/preferences.json`, `profile.locale`), the same one Lazurio's own pages read. The Control Plane form speaks it whatever the browser's is.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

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

/**
 * The Environment's language as the Folder of this server says it, or undefined where none does.
 * The configured Folder (`T3CODE_LAZURIO_FOLDER`) is read first: its own `.lazurio`, else the
 * one two levels up, since Buddy's own T3 Code is configured with Buddy's layer
 * (`<Folder>/.agents/buddy`). Only without a configured Folder is `~/Lazurio` read.
 */
export const languageOfFolder = Effect.fn("LazurioEnvironmentLanguage.languageOfFolder")(function* (
  folder: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = (yield* HostProcess.Environment).HOME;
  const roots =
    folder !== undefined
      ? [folder, path.dirname(path.dirname(folder))]
      : home === undefined || home === ""
        ? []
        : [path.join(home, "Lazurio")];
  for (const root of roots) {
    const text = yield* fs
      .readFileString(path.join(root, ".lazurio", "preferences.json"))
      .pipe(Effect.orElseSucceed(() => null));
    if (text !== null) return languageOfPreferences(text);
  }
  return undefined;
});

/** The Environment's language now, for the Folder this server is configured with. */
export const environmentLanguage = Effect.gen(function* () {
  const { lazurioFolder } = yield* ServerConfig.ServerConfig;
  // Upstream's tests mock the config, and a mock answers a field it lacks with a function.
  return yield* languageOfFolder(typeof lazurioFolder === "string" ? lazurioFolder : undefined);
});
