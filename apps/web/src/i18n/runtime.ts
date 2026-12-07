import { getTranslationsSnapshot } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { initializeI18n } from "./initializeI18n";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";
import { setActiveLocale } from "./messages";

export interface I18nSnapshot {
  readonly locale: string;
  readonly formattingLocale: string | undefined;
}

const listeners = new Set<() => void>();
let snapshot: I18nSnapshot = { locale: DEFAULT_LOCALE, formattingLocale: undefined };
let requestedLocale: ReturnType<typeof resolveWebLocaleSelection> = {
  catalogLocale: DEFAULT_LOCALE,
  formattingLocale: undefined,
};

const hostLocaleListeners = new Set<() => void>();
let hostLocale: string | null = null;
let started = false;

function activateLocale(locale: string): void {
  if (requestedLocale.catalogLocale !== locale) return;
  const { formattingLocale } = requestedLocale;
  if (snapshot.locale === locale && snapshot.formattingLocale === formattingLocale) return;
  snapshot = { locale, formattingLocale };
  setActiveLocale(locale);
  for (const listener of listeners) listener();
}

function readBrowserPreferredLocales(): ReadonlyArray<string> {
  if (typeof navigator === "undefined") return [];
  const primary = navigator.language;
  const list = navigator.languages;
  if (list.length === 0) return primary ? [primary] : [];
  return primary && list[0] !== primary ? [primary, ...list] : list;
}

/**
 * Resolves the effective web locale using the single precedence order: explicit user language
 * setting first; when `"system"`, the host-frame language (if set), else desktop/browser locales.
 */
export function resolveEffectiveLocaleSelection(
  language: string = getClientSettings().language,
  effectiveHostLocale: string | null = hostLocale,
  browserPreferredLocales: ReadonlyArray<string> = readBrowserPreferredLocales(),
): ReturnType<typeof resolveWebLocaleSelection> {
  const browserLocales =
    effectiveHostLocale !== null
      ? [effectiveHostLocale, ...browserPreferredLocales]
      : browserPreferredLocales;
  const desktopLocales =
    typeof window !== "undefined" ? window.desktopBridge?.getPreferredSystemLanguages() : undefined;
  const systemLocales =
    effectiveHostLocale !== null
      ? [effectiveHostLocale, ...(desktopLocales ?? [])]
      : desktopLocales;
  return resolveWebLocaleSelection(language, browserLocales, systemLocales);
}

function applyLanguageSetting(): void {
  // Not desktopBridge.getSystemLocale(): that is the regional/time locale, not the UI language.
  requestedLocale = resolveEffectiveLocaleSelection();
  void whenLocaleReady();
}

/**
 * Sets a host-frame language preference (e.g. from the Lazurio shell) used only while the user's
 * language setting is `"system"`. Pass `null` to clear.
 */
export function setHostLocale(locale: string | null): void {
  if (hostLocale === locale) return;
  hostLocale = locale;
  for (const listener of hostLocaleListeners) listener();
  if (started) applyLanguageSetting();
}

export function subscribeHostLocale(listener: () => void): () => void {
  hostLocaleListeners.add(listener);
  return () => {
    hostLocaleListeners.delete(listener);
  };
}

export function getHostLocale(): string | null {
  return hostLocale;
}

export function startI18n(): void {
  started = true;
  initializeI18n();
  subscribeClientSettings(applyLanguageSetting);
  window.addEventListener("languagechange", applyLanguageSetting);
  applyLanguageSetting();
}

/**
 * Resolves once the requested locale's catalog is in GT's cache; immediate for English. GT's
 * provider then renders that locale without a fallback first, so the splash screen is replaced
 * by the app and the language, dates and call-time formatting switch together. A catalog that
 * fails to load still activates: GT renders English and warns.
 */
export function whenLocaleReady(): Promise<void> {
  const locale = requestedLocale.catalogLocale;
  const activate = () => activateLocale(locale);
  return getTranslationsSnapshot(locale).then(activate, activate);
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getI18nSnapshot(): I18nSnapshot {
  return snapshot;
}

export function getFormattingLocale(): string | undefined {
  return snapshot.formattingLocale;
}
