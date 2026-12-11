
/**
 * Language preference persistence (upstream PR #431).
 *
 * The UI store owns the preference the way it owns appearance: narrowed on
 * load from localStorage, saved on every change. Round-tripping through a
 * fresh module load is the point — a value the setter writes must be the
 * value the next launch reads, canonicalized.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalePreference } from '../../shared/localization/localization';
import { MESSAGES } from '../../shared/localization/messages';

vi.mock('../store/project', () => ({
  useProjectStore: () => ({
    name: 'Test project',
    hasUnsavedChanges: true,
    isLoaded: true,
  }),
}));

const LANGUAGE_STORAGE_KEY = 'palmier.ui.language';

let backing: Map<string, string>;

function installWindow(): void {
  const stub = {
    localStorage: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
    },
  };
  (globalThis as unknown as { window?: unknown }).window = stub;
}

function removeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
}

beforeEach(() => {
  backing = new Map();
  installWindow();
  vi.resetModules();
});

afterEach(() => {
  removeWindow();
  vi.resetModules();
});

async function loadStore() {
  const { useUiStore } = await import('../store/ui');
  return useUiStore;
}

/** Seed a stored locale, then load React and a component fresh around it. */
async function renderWithStoredLocale(locale: string, load: () => Promise<unknown>): Promise<string> {
  backing.set(LANGUAGE_STORAGE_KEY, locale);
  vi.resetModules();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const component = (await load()) as React.ComponentType;
  return renderToStaticMarkup(React.createElement(component, {}));
}

describe('language preference persistence', () => {
  it('defaults to following the system when nothing is stored', async () => {
    const useUiStore = await loadStore();
    expect(useUiStore.getState().languagePreference).toBe('system');
  });

  it('round-trips a stored explicit locale through a fresh load', async () => {
    backing.set(LANGUAGE_STORAGE_KEY, 'fr');
    const useUiStore = await loadStore();
    expect(useUiStore.getState().languagePreference).toBe('fr');

    useUiStore.getState().setLanguagePreference('de');
    expect(backing.get(LANGUAGE_STORAGE_KEY)).toBe('de');

    vi.resetModules();
    const reloaded = await loadStore();
    expect(reloaded.getState().languagePreference).toBe('de');
  });

  it('canonicalizes legacy lowercase stored values on load and write', async () => {
    backing.set(LANGUAGE_STORAGE_KEY, 'pt-br');
    const useUiStore = await loadStore();
    expect(useUiStore.getState().languagePreference).toBe('pt-BR');

    useUiStore.getState().setLanguagePreference('zh-tw' as LocalePreference);
    expect(backing.get(LANGUAGE_STORAGE_KEY)).toBe('zh-Hant');
    expect(useUiStore.getState().languagePreference).toBe('zh-Hant');
  });

  it('degrades unrecognized stored and set values to following the system', async () => {
    backing.set(LANGUAGE_STORAGE_KEY, 'xx-YY');
    const useUiStore = await loadStore();
    expect(useUiStore.getState().languagePreference).toBe('system');

    useUiStore.getState().setLanguagePreference('fr');
    useUiStore.getState().setLanguagePreference('xx' as LocalePreference);
    expect(useUiStore.getState().languagePreference).toBe('system');
    expect(backing.get(LANGUAGE_STORAGE_KEY)).toBe('system');
  });

  it('renders the onboarding tour in the stored locale, falling back to English', async () => {
    const html = await renderWithStoredLocale('fr', async () => {
      const { OnboardingTour } = await import('../components/OnboardingTour');
      return OnboardingTour;
    });
    expect(html).toContain(MESSAGES.fr['Next']);
    expect(html).toContain('lang="fr"');
    expect(html).toContain('lang="en"');
    expect(MESSAGES.fr['Welcome screen']).toBeUndefined();
    expect(html).toContain('Welcome screen');
    expect(html).toContain('Step 1 of 3');
  });

  it('renders the language switcher in the stored locale', async () => {
    const html = await renderWithStoredLocale('fr', async () => {
      const { TitleBar } = await import('../components/TitleBar');
      return TitleBar;
    });
    expect(html).toContain('data-language-switcher');
    expect(html).toContain('aria-label="Langue"');
    expect(html).toContain('Langue du système');
  });

  it('treats unavailable storage as following the system instead of throwing', async () => {
    removeWindow();
    const useUiStore = await loadStore();
    expect(useUiStore.getState().languagePreference).toBe('system');
    expect(() => useUiStore.getState().setLanguagePreference('fr')).not.toThrow();
  });
});
