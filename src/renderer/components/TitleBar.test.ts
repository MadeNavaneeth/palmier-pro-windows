import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useUiStore } from '../store/ui';

const dispatchShortcut = vi.hoisted(() => vi.fn());

vi.mock('../lib/shortcut-dispatcher', () => ({ dispatchShortcut }));
// The component is invoked directly in the save-action test below, so the
// localization hooks resolve to plain functions here; localized rendering is
// covered in app-shell.localization.test.ts around a real module load.
vi.mock('../lib/localization', () => ({
  useTranslation: () => (key: string) => key,
  useActiveLocale: () => 'en',
}));
vi.mock('../store/project', () => ({
  useProjectStore: () => ({
    name: 'Test project',
    hasUnsavedChanges: true,
    isLoaded: true,
  }),
}));

const { TitleBar } = await import('./TitleBar');

// The switcher's 'system' entry resolves through the host
// navigator.languages; pin it to English so the default render does not
// inherit a French host locale.
const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

beforeEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['en-US'], language: 'en-US' },
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
  });
});

type ElementNode = {
  props?: Record<string, unknown>;
};

function findByAriaLabel(value: unknown, label: string): ElementNode | null {
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findByAriaLabel(child, label);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const node = value as ElementNode;
  if (node.props?.['aria-label'] === label) return node;
  return findByAriaLabel(node.props?.children, label);
}

describe('TitleBar save action', () => {
  it('routes the visible Save button through the shared saveProject dispatcher', () => {
    dispatchShortcut.mockClear();

    const saveButton = findByAriaLabel(TitleBar({}), 'Save project');
    expect(saveButton).not.toBeNull();
    (saveButton!.props!.onClick as () => void)();

    expect(dispatchShortcut).toHaveBeenCalledWith('saveProject');
  });
});

describe('TitleBar language switcher', () => {
  it('renders the system entry and endonym options in English by default', () => {
    useUiStore.setState({ languagePreference: 'system' });
    const html = renderToStaticMarkup(React.createElement(TitleBar, {}));
    expect(html).toContain('data-language-switcher');
    expect(html).toContain('aria-label="Language"');
    expect(html).toContain('System Language');
    expect(html).toContain('Deutsch');
    expect(html).toContain('lang="de"');
    expect(html).toContain('value="pt-BR"');
  });

  it('keeps the shared focus-visible outline on the language picker', () => {
    useUiStore.setState({ languagePreference: 'system' });
    const html = renderToStaticMarkup(React.createElement(TitleBar, {}));
    const select = html.match(/<select[^>]*aria-label="Language"[^>]*>/)?.[0];
    expect(select).toBeTruthy();
    expect(select).not.toContain('outline-none');
  });

  // Explicit-locale rendering is covered in lib/localization.test.ts, where
  // a fresh module load can seed the stored preference before the store
  // exists (zustand's server snapshot is the state at creation).
});
