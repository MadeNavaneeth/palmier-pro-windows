/**
 * EditorOnboardingGuide show-once gating and spotlight geometry (upstream
 * PRs #456/#458).
 *
 * The guide appears only after a project is open and the welcome tour is
 * done or skipped, and dismissal persists to the same localStorage contract
 * the welcome tour uses. The spotlight half ports upstream's TourOverlay
 * placement and frame guards as pure geometry, so anchor tracking on a
 * layout change is pinned at the rect level: there is no DOM in this
 * environment, so click and focus paths are covered by the shared helpers
 * they call (dismissal, sequencing, and the Tab trap wrap).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WELCOME_TOUR_STORAGE_KEY } from './OnboardingTour';

// The guide reads project-open from the project store and panel visibility
// from the UI store. Tiny stand-ins make those the tests' inputs, the same
// approach CommandPalette.test.ts uses for the UI store.
const projectState = vi.hoisted(() => ({ isLoaded: true }));
const uiState = vi.hoisted(() => ({
  panels: { media: true, inspector: true, agent: true, export: false },
  detached: [] as string[],
  groups: [] as string[][],
  languagePreference: 'system' as string,
  togglePanel: vi.fn(),
}));

vi.mock('../store/project', () => {
  const useProjectStore = (selector: (state: typeof projectState) => unknown) =>
    selector(projectState);
  useProjectStore.getState = () => projectState;
  return { useProjectStore };
});

vi.mock('../store/ui', () => {
  const useUiStore = (selector: (state: typeof uiState) => unknown) =>
    selector(uiState);
  useUiStore.getState = () => uiState;
  return { useUiStore };
});

const {
  EditorOnboardingGuide,
  EDITOR_GUIDE_STEPS,
  EDITOR_GUIDE_STORAGE_KEY,
  dismissEditorGuide,
  isEditorGuideDismissed,
  shouldShowEditorGuide,
  guideAnchorSelector,
  hostPanelForTarget,
  usableGuideRect,
  spotlightRingRect,
  placeGuideCard,
  scrimBands,
  guideIndexAfter,
  guideFocusTrapIndex,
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
  uiState.languagePreference = 'system';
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
  it('renders the first spotlight step once a project is open and the welcome tour is done', () => {
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    const html = renderGuide();
    expect(html).toContain('aria-label="Editor guide"');
    expect(html).toContain('Step 1 of 8');
    expect(html).toContain('Media panel');
    expect(html).toContain('Skip tour');
    expect(html).toContain('Next');
    expect(html).toContain('data-editor-guide-step="media"');
  });

  it('stays hidden while the welcome tour has not been done or skipped', () => {
    expect(renderGuide()).toBe('');
  });

  it('renders the card chrome through the active locale', () => {
    backing.set(WELCOME_TOUR_STORAGE_KEY, '1');
    uiState.languagePreference = 'de';
    const html = renderGuide();
    expect(html).toContain('Weiter');
    expect(html).toMatch(/<button[^>]*lang="de"[^>]*>Weiter<\/button>/);
    expect(html).toMatch(/<h2[^>]*lang="en"[^>]*>Media panel<\/h2>/);
    expect(html).toContain('aria-label="Editor guide"');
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

  it('spotlights the existing panels in upstream panel order, with the import element after Media', () => {
    expect(EDITOR_GUIDE_STEPS.map((s) => s.target)).toEqual([
      'media', 'import', 'generate', 'generation-panel', 'preview', 'timeline', 'inspector', 'agent',
    ]);
    const titles = EDITOR_GUIDE_STEPS.map((s) => s.title);
    expect(titles).toContain('Generation panel');
    expect(titles).toContain('Timeline');
    expect(titles.some((t) => t.includes('agent'))).toBe(true);
    const body = EDITOR_GUIDE_STEPS.map((s) => s.body).join(' ');
    expect(body).toContain('Space');
    expect(body).toContain('Ctrl+Z');
    expect(body).toContain('drag and drop');
  });

  it('does not promise surfaces this editor does not have', () => {
    const body = EDITOR_GUIDE_STEPS.map((s) => s.body).join(' ');
    // No sign-in flow here (#458 remains unported), and no copy-paste import
    // (Windows imports by button and drag and drop).
    expect(body).not.toContain('sign');
    expect(body).not.toContain('copy-paste');
    expect(body).toContain('connect a provider');
  });
});

describe('guide anchors and host panels', () => {
  it('anchors each panel to its own content wrapper, wherever it is grouped', () => {
    // Panel wrappers carry data-tour-anchor in App's regions, so a panel
    // grouped under another region still spotlights only itself.
    expect(guideAnchorSelector('media')).toBe('[data-tour-anchor="media"]');
    expect(guideAnchorSelector('inspector')).toBe('[data-tour-anchor="inspector"]');
    expect(guideAnchorSelector('agent')).toBe('[data-tour-anchor="agent"]');
    expect(guideAnchorSelector('import')).toBe('[data-tour-anchor="import"]');
    expect(guideAnchorSelector('generate')).toBe('[data-tour-anchor="generate"]');
    expect(guideAnchorSelector('generation-panel')).toBe('[data-tour-anchor="generation-panel"]');
    expect(guideAnchorSelector('preview')).toBe('[data-tour-anchor="preview"]');
    expect(guideAnchorSelector('timeline')).toBe('[data-tour-anchor="timeline"]');
  });

  it('prepares only the panels the UI store owns; Preview and Timeline are always mounted', () => {
    expect(hostPanelForTarget('media')).toBe('media');
    expect(hostPanelForTarget('import')).toBe('media');
    expect(hostPanelForTarget('generate')).toBe('media');
    expect(hostPanelForTarget('generation-panel')).toBe('media');
    expect(hostPanelForTarget('inspector')).toBe('inspector');
    expect(hostPanelForTarget('agent')).toBe('agent');
    expect(hostPanelForTarget('preview')).toBeNull();
    expect(hostPanelForTarget('timeline')).toBeNull();
  });
});

describe('spotlight rect math', () => {
  it('rejects degenerate frames the way upstream rejects sub-1px views', () => {
    expect(usableGuideRect(null)).toBe(false);
    expect(usableGuideRect({ x: 0, y: 0, width: 1, height: 10 })).toBe(false);
    expect(usableGuideRect({ x: 0, y: 0, width: 10, height: 1 })).toBe(false);
    expect(usableGuideRect({ x: 0, y: 0, width: Number.NaN, height: 10 })).toBe(false);
    expect(usableGuideRect({ x: 5, y: 5, width: 2, height: 2 })).toBe(true);
  });

  it('grows the ring by its padding and clamps it to the viewport', () => {
    const viewport = { width: 1000, height: 800 };
    expect(spotlightRingRect({ x: 100, y: 50, width: 200, height: 80 }, viewport))
      .toEqual({ x: 96, y: 46, width: 208, height: 88 });
    // A panel bleeding off the top-left corner stops at the edge.
    expect(spotlightRingRect({ x: 2, y: 2, width: 100, height: 50 }, viewport))
      .toEqual({ x: 0, y: 0, width: 106, height: 56 });
    // ... and so does one bleeding off the bottom-right.
    expect(spotlightRingRect({ x: 950, y: 760, width: 100, height: 80 }, viewport))
      .toEqual({ x: 946, y: 756, width: 54, height: 44 });
  });

  it('places the card right of the frame when there is room, centred on it vertically', () => {
    expect(placeGuideCard({
      rect: { x: 100, y: 100, width: 200, height: 300 },
      viewport: { width: 1600, height: 1000 },
    })).toEqual({ x: 316, y: 140 });
  });

  it('places the card left of the frame when the right side is short of room', () => {
    expect(placeGuideCard({
      rect: { x: 1300, y: 100, width: 200, height: 300 },
      viewport: { width: 1600, height: 1000 },
    })).toEqual({ x: 964, y: 140 });
  });

  it('places the card below a wide frame that leaves no side room', () => {
    expect(placeGuideCard({
      rect: { x: 300, y: 100, width: 1000, height: 600 },
      viewport: { width: 1600, height: 1000 },
    })).toEqual({ x: 640, y: 716 });
  });

  it('places the card above a wide frame that leaves room above', () => {
    expect(placeGuideCard({
      rect: { x: 300, y: 600, width: 1000, height: 300 },
      viewport: { width: 1600, height: 1000 },
    })).toEqual({ x: 640, y: 364 });
  });

  it('centres the card when the anchor has no usable frame', () => {
    expect(placeGuideCard({ rect: null, viewport: { width: 1600, height: 1000 } }))
      .toEqual({ x: 640, y: 390 });
    expect(placeGuideCard({
      rect: { x: 0, y: 0, width: 0, height: 0 },
      viewport: { width: 1024, height: 680 },
    })).toEqual({ x: 352, y: 230 });
  });

  it('keeps the card on screen at the small matrix size', () => {
    // Frame mid-height above the margin: the card clamps to the top margin.
    expect(placeGuideCard({
      rect: { x: 40, y: 0, width: 200, height: 100 },
      viewport: { width: 1024, height: 680 },
    })).toEqual({ x: 256, y: 16 });
  });
});
  it('splits the dismissing scrim into bands around the spotlight hole', () => {
    const bands = scrimBands({ x: 96, y: 46, width: 208, height: 88 }, { width: 1000, height: 800 });
    // Nothing covers the hole, so the spotlighted control stays clickable.
    for (const band of bands) {
      const coversHole = band.x < 304 && band.x + band.width > 96
        && band.y < 134 && band.y + band.height > 46;
      expect(coversHole).toBe(false);
    }
    // Together the bands tile everything else in the viewport.
    const area = bands.reduce((sum, band) => sum + band.width * band.height, 0);
    expect(area).toBe(1000 * 800 - 208 * 88);
  });

  it('clamps an off-screen ring and drops empty bands', () => {
    expect(scrimBands({ x: 0, y: 0, width: 1000, height: 800 }, { width: 1000, height: 800 }))
      .toEqual([]);
    expect(scrimBands({ x: -20, y: 0, width: 60, height: 50 }, { width: 100, height: 100 }))
      .toEqual([{ x: 0, y: 50, width: 100, height: 50 }, { x: 40, y: 0, width: 60, height: 50 }]);
  });

describe('step sequencing and focus trap', () => {
  it('advances, backs, and closes past the last step', () => {
    expect(guideIndexAfter(0, 'next', 6)).toBe(1);
    expect(guideIndexAfter(4, 'next', 6)).toBe(5);
    expect(guideIndexAfter(5, 'next', 6)).toBeNull();
    expect(guideIndexAfter(3, 'back', 6)).toBe(2);
    expect(guideIndexAfter(1, 'back', 6)).toBe(0);
    expect(guideIndexAfter(0, 'back', 6)).toBe(0);
    expect(guideIndexAfter(0, 'next', 0)).toBeNull();
  });

  it('wraps Tab at both ends of the card and leaves middle movement alone', () => {
    expect(guideFocusTrapIndex({ activeIndex: 2, focusableCount: 3, shiftKey: false })).toBe(0);
    expect(guideFocusTrapIndex({ activeIndex: 0, focusableCount: 3, shiftKey: true })).toBe(2);
    expect(guideFocusTrapIndex({ activeIndex: 1, focusableCount: 3, shiftKey: false })).toBeNull();
    expect(guideFocusTrapIndex({ activeIndex: 1, focusableCount: 3, shiftKey: true })).toBeNull();
    expect(guideFocusTrapIndex({ activeIndex: -1, focusableCount: 3, shiftKey: false })).toBeNull();
    expect(guideFocusTrapIndex({ activeIndex: 0, focusableCount: 0, shiftKey: false })).toBeNull();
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
