import { useSyncExternalStore } from "react";

import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import {
  getHostLocale,
  resolveEffectiveLocaleSelection,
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
 * settings, the Buddy host-frame locale, and browser `languagechange` events so mounted controls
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
