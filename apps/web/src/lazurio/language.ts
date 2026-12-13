import { useEffect, useSyncExternalStore } from "react";

import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import {
  getHostLocale,
  resolveEffectiveLocaleSelection,
  setHostLocale,
  subscribeHostLocale,
} from "~/i18n/runtime";

function subscribeBrowserLanguage(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("languagechange", listener);
  return () => window.removeEventListener("languagechange", listener);
}

function getBrowserLanguageSnapshot(): string {
  if (typeof navigator === "undefined") return "";
  const primary = navigator.language;
  const list = navigator.languages;
  if (list.length === 0) return primary;
  return primary && list[0] !== primary ? [primary, ...list].join(",") : list.join(",");
}

/**
 * Reactive Czech/English selector for Lazurio overlay components: subscribes to client language
 * settings, the Apps or Buddy host locale, and browser `languagechange` events so mounted controls
 * update live in lockstep with the active i18n catalog.
 */
export function usePrefersCzech(hostLocaleOverride?: string | null): boolean {
  const language = useSyncExternalStore(
    subscribeClientSettings,
    () => getClientSettings().language,
  );
  const runtimeHostLocale = useSyncExternalStore(subscribeHostLocale, getHostLocale);
  const browserSnapshot = useSyncExternalStore(
    subscribeBrowserLanguage,
    getBrowserLanguageSnapshot,
  );
  const effectiveHostLocale =
    hostLocaleOverride !== undefined ? hostLocaleOverride : runtimeHostLocale;
  const browserLocales = browserSnapshot ? browserSnapshot.split(",") : [];
  return (
    resolveEffectiveLocaleSelection(language, effectiveHostLocale, browserLocales).catalogLocale ===
    "cs"
  );
}

interface ShellLanguage {
  readonly subscribeAppsLocale?: (listener: (locale: unknown) => void) => () => void;
}

// index.html owns the script. Reuse its module only once it has defined the rail.
// On a standalone server there is no shell and nothing to load or wait for at startup.
async function loadedShell(): Promise<ShellLanguage> {
  await customElements.whenDefined("lazurio-rail");
  const url = new URL("/.lazurio/shell.js", window.location.origin);
  return import(/* @vite-ignore */ url.href);
}

export function followAppsLanguage(shell: Promise<ShellLanguage>): () => void {
  let active = true;
  let stop: (() => void) | undefined;
  void shell.then(
    (api) => {
      if (!active || typeof api.subscribeAppsLocale !== "function") return;
      stop = api.subscribeAppsLocale((locale) => {
        if (active) setHostLocale(locale === "cs" || locale === "en" ? locale : null);
      });
    },
    () => {
      // The existing browser fallback stays in effect if the module is unavailable.
    },
  );
  return () => {
    active = false;
    stop?.();
    if (stop) setHostLocale(null);
  };
}

/** The ordinary web Chat only. Buddy's own layout controls its host language. */
export function AppsLanguage() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to the shell for the lifetime of the web Chat
  useEffect(() => followAppsLanguage(loadedShell()), []);
  return null;
}
