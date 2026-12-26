/**
 * Title bar localization: the app-owned controls render through t() with
 * byte-identical English, upstream-imported keys (Account, Appearance,
 * Workspace layout, Export) localize, and Windows-authored labels fall back
 * to English. The project store is a prop-like stand-in, matching
 * TitleBar.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    location: { search: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as unknown as { window?: unknown }).window = stub;
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['en-US'], language: 'en-US' },
    configurable: true,
  });
}

beforeEach(() => {
  backing = new Map();
  installWindow();
  vi.resetModules();
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.resetModules();
});

const TOGGLE_PROPS = {
  mediaVisible: true,
  inspectorVisible: true,
  agentVisible: false,
  exportVisible: false,
  onToggleMedia: () => {},
  onToggleInspector: () => {},
  onToggleAgent: () => {},
  onToggleExport: () => {},
};

/** Seed a stored locale, then load TitleBar fresh around it and render. */
async function renderTitleBar(locale: string): Promise<string> {
  backing.set(LANGUAGE_STORAGE_KEY, locale);
  vi.resetModules();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { TitleBar } = await import('./TitleBar');
  return renderToStaticMarkup(React.createElement(TitleBar, TOGGLE_PROPS));
}

describe('TitleBar localized chrome', () => {
  it('renders the English accessible labels and export control by default', async () => {
    const html = await renderTitleBar('en');
    expect(html).toContain('title="Toggle Agent Panel"');
    expect(html).toContain('aria-label="Toggle Media Panel"');
    expect(html).toContain('aria-label="Toggle Inspector"');
    expect(html).toContain('title="Toggle export panel (Ctrl+M)"');
    expect(html).toContain('aria-label="Workspace layout"');
    expect(html).toContain('aria-label="Appearance"');
    expect(html).toContain('title="Project has unsaved changes"');
    expect(html).toContain('aria-label="Save project"');
    expect(html).toContain('>Export</button>');
  });

  it('localizes upstream-imported chrome and keeps Windows-authored keys in English', async () => {
    const html = await renderTitleBar('fr');
    expect(html).toContain('title="Compte"');
    expect(html).toContain('aria-label="Apparence"');
    expect(html).toContain('aria-label="Disposition de l’espace de travail"');
    expect(html).toContain('>Exporter</button>');
    expect(html).toContain('title="Toggle Agent Panel"');
    expect(html).toContain('aria-label="Save project"');
  });
});
