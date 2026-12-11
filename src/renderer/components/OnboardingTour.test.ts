
/**
 * OnboardingTour rendering through the localization catalogs.
 *
 * The tour is this slice's extraction proof surface: its step titles,
 * bodies, and chrome moved from literals to t() keys. English must render
 * byte-identically to the pre-localization copy, and an explicit locale
 * must localize the keys that have upstream translations while the
 * Windows-authored sentences fall back to English.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OnboardingTour, WELCOME_TOUR_STORAGE_KEY } from './OnboardingTour';
import { useUiStore } from '../store/ui';

type StorageStub = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

let backing: Map<string, string>;

function installWindow(): void {
  const stub: { localStorage: StorageStub } = {
    localStorage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => { backing.set(key, value); },
    },
  };
  (globalThis as unknown as { window?: unknown }).window = stub;
}

function removeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
}

// The tour resolves 'system' through the host navigator.languages; pin it
// to English so the golden render does not inherit a French host locale.
const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

function stubNavigatorEnglish(): void {
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['en-US'], language: 'en-US' },
    configurable: true,
  });
}

function restoreNavigator(): void {
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
  });
}

beforeEach(() => {
  backing = new Map();
  installWindow();
  stubNavigatorEnglish();
  useUiStore.setState({ languagePreference: 'system' });
});

afterEach(() => {
  useUiStore.setState({ languagePreference: 'system' });
  restoreNavigator();
  removeWindow();
});

function renderTour(): string {
  return renderToStaticMarkup(React.createElement(OnboardingTour));
}

describe('OnboardingTour in English', () => {
  it('renders the first step identically to the pre-localization copy', () => {
    const html = renderTour();
    expect(html).toContain('aria-label="Onboarding tour"');
    expect(html).toContain('Step 1 of 3');
    expect(html).toContain('Welcome screen');
    expect(html).toContain(
      'Select Skip tour to return to the welcome screen, where you can choose New Project to start with an empty project or Open Project to open a saved project.',
    );
    expect(html).toContain('Skip tour');
    expect(html).toContain('Next');
    expect(html).toContain('lang="en"');
    expect(html).not.toContain('>Back<');
  });

  it('stays hidden after dismissal, as before', () => {
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    expect(renderTour()).toBe('');
  });
});

// Explicit-locale rendering is covered in lib/localization.test.ts, where a
// fresh module load can seed the stored preference before the store exists
// (zustand's server snapshot is the state at creation).
