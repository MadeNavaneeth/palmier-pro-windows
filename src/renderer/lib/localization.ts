
/**
 * Renderer binding for the shared localization catalogs (upstream PR #431).
 *
 * The pure rules live in shared/localization; this is the only renderer
 * touchpoint that reads the OS language list, the same split the appearance
 * preference uses (pure narrowing in lib/appearance, DOM reads in its hook).
 * Components call useTranslation() and render t(key) for app-owned strings;
 * model-owned labels stay as stored values and resolve here at the UI
 * boundary, matching upstream's L10n.key / L10n.string split.
 *
 * Unlike upstream, which snapshots the resolved locale at launch and asks
 * for a restart on change, the locale here is derived live from the UI
 * store: the renderer re-renders on preference changes and the catalogs are
 * bundled strings, so no bundle swap or restart is needed. Catalogs for
 * main-process strings are out of scope for this slice; the shared core is
 * importable from main when that extraction lands.
 */

import { useCallback } from 'react';
import { useUiStore } from '../store/ui';
import {
  resolveLocale,
  translate,
  type MessageParams,
  type SupportedLocale,
} from '../../shared/localization/localization';
import { MESSAGES, type MessageKey } from '../../shared/localization/messages';

/** The OS language list, most preferred first; empty where unavailable. */
export function systemLanguages(): string[] {
  try {
    if (typeof navigator === 'undefined') return [];
    if (navigator.languages && navigator.languages.length > 0) {
      return [...navigator.languages];
    }
    return navigator.language ? [navigator.language] : [];
  } catch {
    return [];
  }
}

/** The locale lookups should use right now: explicit choice, else system. */
export function useActiveLocale(): SupportedLocale {
  const preference = useUiStore((s) => s.languagePreference);
  return resolveLocale(preference, systemLanguages());
}

export type TranslateFn = (key: MessageKey, params?: MessageParams) => string;

/** A translate function bound to the active locale, for component bodies. */
export function useTranslation(): TranslateFn {
  const locale = useActiveLocale();
  return useCallback(
    (key: MessageKey, params?: MessageParams) => translate(MESSAGES, locale, key, params),
    [locale],
  );
}
