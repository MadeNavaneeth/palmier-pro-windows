/**
 * EditorOnboardingGuide show-once gating (upstream PRs #456/#458).
 *
 * The guide appears only after a project is open and the welcome tour is
 * done or skipped, and dismissal persists to the same localStorage contract
 * the welcome tour uses. These tests pin the decision and the rendered
 * first step; there is no DOM in this environment, so click paths are
 * covered by the shared dismiss helper they all call.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WELCOME_TOUR_STORAGE_KEY } from './OnboardingTour';

// The guide reads project-open from the store. A tiny stand-in makes that
// the test's input, the same approach CommandPalette.test.ts uses for the
// UI store.
const projectState = vi.hoisted(() => ({ isLoaded: true }));

vi.mock('../store/project', () => {
  const useProjectStore = (selector: (state: typeof projectState) => unknown) =>
    selector(projectState);
  useProjectStore.getState = () => projectState;
  return { useProjectStore };
});

const {
  EditorOnboardingGuide,
  EDITOR_GUIDE_STEPS,
  EDITOR_GUIDE_STORAGE_KEY,
  dismissEditorGuide,
  isEditorGuideDismissed,
  shouldShowEditorGuide,
} = await import('./EditorOnboardingGuide');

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

beforeEach(() => {
  backing = new Map();
  projectState.isLoaded = true;
  installWindow();
});

afterEach(() => {
  removeWindow();
});

function renderGuide(): string {
  return renderToStaticMarkup(React.createElement(EditorOnboardingGuide));
}

describe('shouldShowEditorGuide', () => {
  it('shows only with a project open, the welcome tour done, and no prior dismissal', () => {
    expect(shouldShowEditorGuide({ projectOpen: true, welcomeDismissed: true, editorDismissed: false })).toBe(true);
    expect(shouldShowEditorGuide({ projectOpen: false, welcomeDismissed: true, editorDismissed: false })).toBe(false);
    expect(shouldShowEditorGuide({ projectOpen: true, welcomeDismissed: false, editorDismissed: false })).toBe(false);
    expect(shouldShowEditorGuide({ projectOpen: true, welcomeDismissed: true, editorDismissed: true })).toBe(false);
  });
});

describe('EditorOnboardingGuide rendering', () => {
  it('renders the first step once a project is open and the welcome tour is done', () => {
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    const html = renderGuide();
    expect(html).toContain('aria-label="Editor guide"');
    expect(html).toContain('Step 1 of 3');
    expect(html).toContain('Timeline');
    expect(html).toContain('Skip tour');
    expect(html).toContain('Next');
  });

  it('stays hidden while the welcome tour has not been done or skipped', () => {
    expect(renderGuide()).toBe('');
  });

  it('stays hidden when no project is open', () => {
    projectState.isLoaded = false;
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    expect(renderGuide()).toBe('');
  });

  it('stays hidden after a previous dismissal', () => {
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    backing.set(EDITOR_GUIDE_STORAGE_KEY, '1');
    expect(renderGuide()).toBe('');
  });

  it('covers timeline basics and Agent basics across its steps', () => {
    const titles = EDITOR_GUIDE_STEPS.map((s) => s.title);
    expect(titles).toContain('Timeline');
    expect(titles.some((t) => t.includes('Agent'))).toBe(true);
    const body = EDITOR_GUIDE_STEPS.map((s) => s.body).join(' ');
    expect(body).toContain('Space');
    expect(body).toContain('Ctrl+Z');
  });
});

describe('dismissal persistence', () => {
  it('writes the editor guide key on dismiss and suppresses later renders', () => {
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    expect(isEditorGuideDismissed()).toBe(false);
    dismissEditorGuide();
    expect(backing.get(EDITOR_GUIDE_STORAGE_KEY)).toBe('1');
    expect(isEditorGuideDismissed()).toBe(true);
    expect(renderGuide()).toBe('');
  });

  it('treats unavailable storage as not dismissed instead of throwing', () => {
    removeWindow();
    expect(isEditorGuideDismissed()).toBe(false);
    expect(() => dismissEditorGuide()).not.toThrow();
    installWindow();
    expect(isEditorGuideDismissed()).toBe(false);
  });
});
