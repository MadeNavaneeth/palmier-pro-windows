
/**
 * Localization foundation (upstream PR #431, extended by #432/#455 and the
 * per-language catalog PRs through #561).
 *
 * Upstream models the active language as an AppLanguage preference: follow
 * the system, or an explicitly chosen bundled locale, persisted as a
 * canonical BCP-47 identifier. Available languages are discovered from the
 * bundled catalogs rather than listed in production code; the fallback
 * chain ends at English, which is also the source language whose strings key
 * the catalogs (the English value equals its key).
 *
 * This port keeps the same contract in TypeScript: SUPPORTED_LOCALES is the
 * upstream language set at the recorded baseline (28 catalogs including
 * English), preferences narrow through canonicalizeLocale so legacy or
 * region-tagged system values resolve the way Bundle.preferredLocalizations
 * resolves them, and lookup falls back locale -> English -> the key itself,
 * mirroring Bundle.localizedString(forKey:value:nil:), which returns the
 * English key when a translation is missing.
 *
 * Placeholders are named ({current}) instead of upstream's typed %@ / %lld
 * interpolation; the catalog completeness test pins placeholder parity
 * across locales the way upstream scripts/localization/check.mjs does.
 * Pure data and rules only: reading navigator.languages and persisting the
 * preference live in the renderer, next to the other UI preferences.
 */

export const SUPPORTED_LOCALES = [
  'ar',
  'bn',
  'cs',
  'da',
  'de',
  'en',
  'es',
  'fi',
  'fr',
  'he',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'nb',
  'nl',
  'pl',
  'pt-BR',
  'pt-PT',
  'ru',
  'sv',
  'th',
  'tr',
  'uk',
  'vi',
  'zh-Hans',
  'zh-Hant',
] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** Follow the system languages, or name one supported locale explicitly. */
export type LocalePreference = 'system' | SupportedLocale;

export const DEFAULT_LOCALE: SupportedLocale = 'en';

const BY_LOWERCASE: ReadonlyMap<string, SupportedLocale> = new Map(
  SUPPORTED_LOCALES.map((locale) => [locale.toLowerCase(), locale]),
);

/**
 * Canonicalize an untrusted or system-supplied language tag to a supported
 * locale, or null when nothing supported matches.
 *
 * Exact matches are case-insensitive, so a legacy lowercase stored value
 * (pt-br, zh-hans) migrates to the canonical spelling. Otherwise the primary
 * language subtag decides: en-US resolves to en, de-DE to de. Chinese script
 * or region subtags pick between zh-Hans and zh-Hant (bare zh and zh-CN
 * default to Hans, zh-TW/HK/MO to Hant), and a bare pt defaults to pt-PT
 * unless the tag names Brazil.
 */
export function canonicalizeLocale(value: unknown): SupportedLocale | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/_/g, '-');
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(trimmed)) return null;
  const direct = BY_LOWERCASE.get(trimmed.toLowerCase());
  if (direct) return direct;
  const parts = trimmed.split('-');
  const language = parts[0].toLowerCase();
  if (language === 'zh') {
    const script = parts.find((part) => /^(hans|hant)$/i.test(part));
    if (script) return script.toLowerCase() === 'hans' ? 'zh-Hans' : 'zh-Hant';
    const region = parts[parts.length - 1].toLowerCase();
    return region === 'tw' || region === 'hk' || region === 'mo' ? 'zh-Hant' : 'zh-Hans';
  }
  if (language === 'pt') {
    return parts.some((part) => part.toLowerCase() === 'br') ? 'pt-BR' : 'pt-PT';
  }
  return (
    SUPPORTED_LOCALES.find(
      (locale) => locale.toLowerCase().split('-')[0] === language,
    ) ?? null
  );
}

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return canonicalizeLocale(value) !== null && typeof value === 'string'
    ? (SUPPORTED_LOCALES as readonly string[]).includes(value)
    : false;
}

/**
 * Narrow an untrusted stored preference. The value is user-writable and may
 * have been written by a build with a different language set, so anything
 * unrecognized degrades to following the system rather than trapping the
 * app in a locale it can no longer name. Legacy lowercase identifiers
 * canonicalize instead of degrading, matching upstream's stored-value
 * migration.
 */
export function narrowLocalePreference(value: unknown): LocalePreference {
  if (value === 'system') return 'system';
  return canonicalizeLocale(value) ?? 'system';
}

/**
 * Resolve a preference to the locale lookups should use. An explicit choice
 * always wins; following the system walks the OS language list in order and
 * takes the first supported match, falling back to English when none match,
 * as upstream's preferredIdentifier does.
 */
export function resolveLocale(
  preference: LocalePreference,
  systemLanguages: readonly string[],
): SupportedLocale {
  const narrowed = narrowLocalePreference(preference);
  if (narrowed !== 'system') return narrowed;
  for (const language of systemLanguages) {
    const canonical = canonicalizeLocale(language);
    if (canonical) return canonical;
  }
  return DEFAULT_LOCALE;
}

export type MessageParams = Readonly<Record<string, string | number>>;

/** Substitute {name} placeholders; a missing param leaves its token intact. */
export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (token, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : token,
  );
}

/** The sorted placeholder names a template needs, for catalog parity checks. */
export function messagePlaceholders(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

export type MessageCatalogs = Readonly<
  Partial<Record<SupportedLocale, Readonly<Partial<Record<string, string>>>>>
>;

/**
 * Resolve a key for a locale: the locale's own entry when present, then the
 * English source, then the key itself (the English source string), with
 * params substituted on whichever template won.
 */
export function translate(
  catalogs: MessageCatalogs,
  locale: SupportedLocale,
  key: string,
  params?: MessageParams,
): string {
  const template = catalogs[locale]?.[key] ?? catalogs.en?.[key] ?? key;
  return formatMessage(template, params);
}

/**
 * The name of a locale in its own language (Deutsch for de), for picker
 * rows, mirroring upstream's Locale.localizedString(forIdentifier:). Falls
 * back to the identifier itself when the runtime has no display-names data.
 */
export function localeDisplayName(
  locale: SupportedLocale,
  inLocale: SupportedLocale = locale,
): string {
  try {
    if (typeof Intl !== 'undefined' && 'DisplayNames' in Intl) {
      const names = new Intl.DisplayNames([inLocale], { type: 'language' });
      return names.of(locale) ?? locale;
    }
  } catch {
    // Malformed tag or missing ICU data: the identifier is still readable.
  }
  return locale;
}
