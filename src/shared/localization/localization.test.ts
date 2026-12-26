
/**
 * Localization foundation tests (upstream PR #431).
 *
 * The first blocks pin the pure rules upstream owns in AppLanguage /
 * AppLocalization: canonical BCP-47 storage with legacy migration, system
 * detection with an English fallback, and bundle-style lookup fallback
 * (locale -> English -> the key). The catalog block is the analogue of
 * upstream scripts/localization/check.mjs for the migrated keys: the
 * English source is complete, imported keys exist in every locale, and
 * placeholders agree wherever a translation exists.
 */

import { describe, expect, it } from 'vitest';
import {
  SUPPORTED_LOCALES,
  canonicalizeLocale,
  formatMessage,
  isSupportedLocale,
  localeDisplayName,
  messagePlaceholders,
  narrowLocalePreference,
  resolveLocale,
  resolveMessageLocale,
  translate,
} from './localization';
import { MESSAGES, MESSAGE_KEYS, type MessageKey } from './messages';

describe('canonicalizeLocale', () => {
  it('accepts exact tags case-insensitively, migrating legacy spellings', () => {
    expect(canonicalizeLocale('fr')).toBe('fr');
    expect(canonicalizeLocale('FR')).toBe('fr');
    expect(canonicalizeLocale('pt-br')).toBe('pt-BR');
    expect(canonicalizeLocale('PT-BR')).toBe('pt-BR');
    expect(canonicalizeLocale('zh-hans')).toBe('zh-Hans');
    expect(canonicalizeLocale('zh-Hant')).toBe('zh-Hant');
    expect(canonicalizeLocale('en_US')).toBe('en');
  });

  it('resolves region-tagged system tags by primary language', () => {
    expect(canonicalizeLocale('en-US')).toBe('en');
    expect(canonicalizeLocale('de-DE')).toBe('de');
    expect(canonicalizeLocale('fr-CA')).toBe('fr');
    expect(canonicalizeLocale('nb-NO')).toBe('nb');
    expect(canonicalizeLocale('es-419')).toBe('es');
  });

  it('picks a Chinese script from script or region subtags', () => {
    expect(canonicalizeLocale('zh-CN')).toBe('zh-Hans');
    expect(canonicalizeLocale('zh-SG')).toBe('zh-Hans');
    expect(canonicalizeLocale('zh')).toBe('zh-Hans');
    expect(canonicalizeLocale('zh-TW')).toBe('zh-Hant');
    expect(canonicalizeLocale('zh-HK')).toBe('zh-Hant');
    expect(canonicalizeLocale('zh-Hant-HK')).toBe('zh-Hant');
    expect(canonicalizeLocale('zh-TW-fonipa')).toBe('zh-Hant');
    expect(canonicalizeLocale('zh-Hans-fonipa')).toBe('zh-Hans');
  });

  it('reads script and region before extension and private-use sequences', () => {
    expect(canonicalizeLocale('zh-TW-x-hans')).toBe('zh-Hant');
    expect(canonicalizeLocale('zh-CN-x-hant')).toBe('zh-Hans');
    expect(canonicalizeLocale('zh-Hans-u-ca-chinese')).toBe('zh-Hans');
    expect(canonicalizeLocale('pt-PT-x-br')).toBe('pt-PT');
    expect(canonicalizeLocale('pt-BR-u-nu-latn')).toBe('pt-BR');
  });

  it('accepts valid extension and private-use subtags, rejecting incomplete ones', () => {
    expect(canonicalizeLocale('de-DE-u-co-phonebk')).toBe('de');
    expect(canonicalizeLocale('de-DE-x-test')).toBe('de');
    expect(canonicalizeLocale('en-US-u-ca-buddhist')).toBe('en');
    expect(canonicalizeLocale('de-DE-u')).toBeNull();
  });

  it('defaults a bare pt tag to pt-PT and honors an explicit BR', () => {
    expect(canonicalizeLocale('pt')).toBe('pt-PT');
    expect(canonicalizeLocale('pt-PT')).toBe('pt-PT');
    expect(canonicalizeLocale('pt-BR')).toBe('pt-BR');
  });

  it('rejects unsupported and malformed tags', () => {
    for (const stored of ['', '   ', '!!!', 'xx', 'xx-YY', 'nn-NO', 'system', 42, null, undefined, {}, ['fr']]) {
      expect(canonicalizeLocale(stored), JSON.stringify(stored)).toBeNull();
    }
  });

  it('isSupportedLocale only accepts canonical spellings', () => {
    expect(isSupportedLocale('fr')).toBe(true);
    expect(isSupportedLocale('pt-BR')).toBe(true);
    expect(isSupportedLocale('pt-br')).toBe(false);
    expect(isSupportedLocale('fr-FR')).toBe(false);
    expect(isSupportedLocale('system')).toBe(false);
  });
});

describe('narrowLocalePreference', () => {
  it('keeps system and canonicalizes stored identifiers', () => {
    expect(narrowLocalePreference('system')).toBe('system');
    expect(narrowLocalePreference('de')).toBe('de');
    expect(narrowLocalePreference('zh-tw')).toBe('zh-Hant');
  });

  it('degrades anything unrecognized to following the system', () => {
    for (const stored of [undefined, null, '', 'xx', 'System', 0, {}]) {
      expect(narrowLocalePreference(stored), JSON.stringify(stored)).toBe('system');
    }
  });
});

describe('resolveLocale', () => {
  it('lets an explicit choice beat the system list', () => {
    expect(resolveLocale('fr', ['de-DE', 'en-US'])).toBe('fr');
    expect(resolveLocale('zh-Hant', ['zh-CN'])).toBe('zh-Hant');
  });

  it('walks the system list in order to the first supported match', () => {
    expect(resolveLocale('system', ['xx-YY', 'de-DE', 'fr'])).toBe('de');
    expect(resolveLocale('system', ['en-GB'])).toBe('en');
    expect(resolveLocale('system', ['zh-TW', 'zh-CN'])).toBe('zh-Hant');
  });

  it('falls back to English when nothing supported matches', () => {
    expect(resolveLocale('system', [])).toBe('en');
    expect(resolveLocale('system', ['xx', 'nn-NO'])).toBe('en');
  });
});

describe('formatMessage and messagePlaceholders', () => {
  it('substitutes named params and leaves missing tokens intact', () => {
    expect(formatMessage('Step {current} of {total}', { current: 1, total: 3 })).toBe('Step 1 of 3');
    expect(formatMessage('Step {current} of {total}', { current: 2 })).toBe('Step 2 of {total}');
    expect(formatMessage('No params', { current: 1 })).toBe('No params');
    expect(formatMessage('Step {current} of {total}')).toBe('Step {current} of {total}');
  });

  it('lists sorted unique placeholder names', () => {
    expect(messagePlaceholders('Step {total} of {current} ({total})')).toEqual(['current', 'total']);
    expect(messagePlaceholders('Language')).toEqual([]);
  });
});

describe('translate', () => {
  it('resolves imported upstream translations for the active locale', () => {
    expect(translate(MESSAGES, 'de', 'Language')).toBe('Sprache');
    expect(translate(MESSAGES, 'fr', 'Language for the editor UI')).toBe('Langue de l’interface de l’éditeur');
    expect(translate(MESSAGES, 'de', 'Next')).toBe('Weiter');
    expect(translate(MESSAGES, 'zh-Hans', 'System Language')).toBe('系统语言');
  });

  it('falls back to English for Windows-authored keys with no upstream entry', () => {
    expect(translate(MESSAGES, 'de', 'Welcome screen')).toBe('Welcome screen');
    expect(translate(MESSAGES, 'fr', 'Skip tour')).toBe('Skip tour');
    expect(translate(MESSAGES, 'ar', 'Onboarding tour')).toBe('Onboarding tour');
  });

  it('returns the key itself with params substituted when missing everywhere', () => {
    expect(translate(MESSAGES, 'de', 'No such {thing} string', { thing: 'known' })).toBe('No such known string');
    expect(translate(MESSAGES, 'en', 'Plain missing key')).toBe('Plain missing key');
  });

  it('treats only own catalog entries as translations, never prototype members', () => {
    // Plain catalog objects inherit Object.prototype members; a missing key
    // named like one of them must fall through to the key itself, not
    // resolve to the inherited function (or throw when params are given).
    expect(translate(MESSAGES, 'fr', 'toString')).toBe('toString');
    expect(translate(MESSAGES, 'fr', 'toString', { current: 1 })).toBe('toString');
    expect(translate(MESSAGES, 'de', 'constructor')).toBe('constructor');
    expect(translate(MESSAGES, 'de', '__proto__')).toBe('__proto__');
    // An explicitly present string under a prototype name stays eligible.
    expect(translate({ fr: { toString: 'own entry' } }, 'fr', 'toString')).toBe('own entry');
    expect(translate({ fr: { toString: 'own entry' } }, 'de', 'toString')).toBe('toString');
  });

  it('substitutes params on the fallback template', () => {
    expect(translate(MESSAGES, 'fr', 'Step {current} of {total}', { current: 2, total: 3 })).toBe('Step 2 of 3');
  });
});

describe('resolveMessageLocale', () => {
  it('reports the active locale only when its catalog carries the key', () => {
    expect(resolveMessageLocale(MESSAGES, 'fr', 'Next')).toBe('fr');
    expect(resolveMessageLocale(MESSAGES, 'fr', 'Welcome screen')).toBe('en');
    expect(resolveMessageLocale(MESSAGES, 'de', 'No such key')).toBe('en');
    expect(resolveMessageLocale(MESSAGES, 'en', 'Language')).toBe('en');
    // Inherited prototype members are not a locale's own entry.
    expect(resolveMessageLocale(MESSAGES, 'fr', 'toString')).toBe('en');
    expect(resolveMessageLocale({ fr: { toString: 'own entry' } }, 'fr', 'toString')).toBe('fr');
  });
});

describe('localeDisplayName', () => {
  it('names each locale in its own language', () => {
    expect(localeDisplayName('de')).toBe('Deutsch');
    expect(localeDisplayName('en')).toBe('English');
    expect(localeDisplayName('pt-BR')).toBe('português (Brasil)');
  });

  it('can name a locale in another locale', () => {
    expect(localeDisplayName('de', 'en')).toBe('German');
  });
});

describe('message catalogs', () => {
  it('covers the full upstream language set', () => {
    expect(SUPPORTED_LOCALES).toHaveLength(28);
    expect(SUPPORTED_LOCALES).toContain('en');
    for (const locale of SUPPORTED_LOCALES) {
      expect(MESSAGES[locale], locale).toBeDefined();
    }
  });

  it('has a complete English source whose values equal their keys', () => {
    for (const key of MESSAGE_KEYS) {
      expect(MESSAGES.en[key], key).toBe(key);
    }
  });

  it('imports the language-row, shared chrome, and settings-panel keys in every locale', () => {
    const imported: MessageKey[] = [
      'Language',
      'Language for the editor UI',
      'System Language',
      'Account',
      'Appearance',
      'Workspace layout',
      'Export',
      'Back',
      'Next',
      'Done',
      'New Project',
      'Open Project',
      'Model',
      'Save',
      'Cancel',
      'Copied',
      'Media',
      'Index',
      'Captions',
      'Audio',
      'Import',
      'Search',
      'Library',
      'Delete',
      'Rename',
      'Preview',
      'Remove',
      'Default',
      'Close gaps',
      'Transcribing…',
      'Downloading…',
      'Source',
      'Alignment',
      'Animation',
      'Slide Up',
      'Typewriter',
      'Word Reveal',
      'Word Slide',
      'Timeline',
      'AI agent',
      'Your inspector for the selected clip — transform, adjust, audio, and more.',
      'Apply',
      'Aspect Ratio',
      'Blacks',
      'Blur',
      'Center',
      'Changing the ratio preserves the shorter edge.',
      'Choose a .cube LUT file',
      'Chroma Key',
      'Clarity',
      'Contrast',
      'Custom Aspect Ratio',
      'Custom…',
      'Dehaze',
      'Description',
      'Duration',
      'Edge Rounding',
      'Edge Softness',
      'Effects',
      'Exposure',
      'Fill',
      'Footage',
      'Frame Rate',
      'Height',
      'Highlights',
      'Hue',
      'Inspector',
      'Intensity',
      'Invert Colors',
      'Inverted',
      'Left',
      'Linear',
      'Minimum Pause',
      'Mixed',
      'Name',
      'Noise Reduction',
      'None',
      'Opacity',
      'Original',
      'Project',
      'Resolution',
      'Right',
      'Rotation',
      'Saturation',
      'Settings',
      'Shadows',
      'Size',
      'Speech Padding',
      'Spill',
      'Temperature',
      'Threshold',
      'Tint',
      'Tracking',
      'Transcribe',
      'Click Generate to open the generation panel.',
      'Vibrance',
      'Whites',
      'Width',
      'X',
      'File',
      'Type',
      'Dimensions',
      'Path',
      'Reference',
    ];
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of imported) {
        expect(MESSAGES[locale][key], locale + ' ' + key).toBeTruthy();
      }
    }
  });

  it('keeps placeholder parity and non-empty values wherever translated', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of MESSAGE_KEYS) {
        const value = MESSAGES[locale][key];
        if (value === undefined) continue;
        expect(value.trim(), locale + ' ' + key).not.toBe('');
        expect(messagePlaceholders(value), locale + ' ' + key).toEqual(
          messagePlaceholders(MESSAGES.en[key] ?? key),
        );
      }
    }
  });
});
