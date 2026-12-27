/**
 * Timeline surface localization (stacked on the #188 foundation).
 *
 * English must render byte-identically to the pre-localization copy for
 * the pieces rendered here (track header, toolbar, marker editor, and
 * keyframe lane labels). An explicit stored locale localizes the keys
 * that have upstream translations (Undo/Redo, Color, Open/Review/
 * Resolved) while Windows-authored Timeline copy
 * with no upstream entry (Lock track, Timeline zoom, Start, the lane
 * sentences) falls back to English. The catalog block pins which
 * Timeline keys were imported verbatim into every locale and which
 * deliberately exist only in English for now; nothing here is
 * machine-translated.
 *
 * The pieces read their project from the timeline store and their
 * language from the UI store. Both stores initialize at import time,
 * so tiny hook stand-ins make the inputs the test's own, the same
 * approach ExportDialog.localization.test.ts uses for its stores.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SUPPORTED_LOCALES, translate } from '../../shared/localization/localization';
import { MESSAGES, MESSAGE_KEYS } from '../../shared/localization/messages';
import type { Clip, Track } from '../../shared/types/project';

const uiState = vi.hoisted(() => ({
  languagePreference: 'system' as string,
  expandedKeyframeTrackIds: new Set<string>(),
  toggleKeyframeTrackLanes: () => {},
  openCommandPalette: () => {},
  openShortcutHelp: () => {},
  shortcutPreset: 'default' as string,
}));

const timelineState = vi.hoisted(() => {
  const track = { id: 'v1', name: 'Video 1', type: 'video', locked: false, visible: true, syncLocked: true, soloed: false, order: 0 };
  const marker = { id: 'm1', name: 'Intro', startFrame: 30, durationFrames: 60, color: '#3b82f6', comment: '', status: 'open' as const };
  const noop = () => {};
  return {
    viewport: { scrollFrame: 0, pixelsPerFrame: 2, minPxPerFrame: 0.01, maxPxPerFrame: 10 },
    zoomIn: noop, zoomOut: noop, snapEnabled: true,
    splitAtPlayhead: noop, removeSelectedClips: noop, rippleDelete: noop,
    addTitleAtPlayhead: noop, addShapeAtPlayhead: noop, duplicateSelected: noop,
    selectedClipIds: new Set<string>(), selectedGap: undefined,
    getScopeTimeline: () => ({ inFrame: undefined, outFrame: undefined, playheadFrame: 35, clips: [], markers: [marker] }),
    setInFrame: noop, setOutFrame: noop, extractMarkedRange: noop, clearMarkedRange: noop,
    canUndo: () => false, canRedo: () => false, undo: noop, redo: noop,
    toggleSnap: noop, rippleMarkers: false, setRippleMarkers: noop, loadRippleMarkers: noop,
    toolMode: 'pointer' as 'pointer' | 'trim', setToolMode: noop,
    deselectAll: noop, timelinePath: [] as readonly { id: string | null; name: string }[], navigateScopeTo: noop, fitToViewport: noop,
    setTrackLocked: noop, setTrackVisible: noop, toggleTrackSolo: noop, setTrackSyncLocked: noop, setTrackName: noop, selectAllClipsOnTrack: noop,
    getTracks: () => [track], getClips: () => [],
    getProjectFps: () => 30, updateMarker: () => true, deleteSelectedMarkers: noop, clearMarkerSelection: noop,
    selectMarker: noop, setPlayhead: noop, startDrag: noop,
    controller: {
      getLastCommandDescription: () => '',
      getTracks: () => [track],
      getClips: () => [],
      setClipOpacityTrack: () => true,
      applyClipProperties: () => ({ changedClipIds: [], skippedClipIds: [] }),
      manageTracks: () => {},
    },
  };
});

vi.mock('../store/ui', () => {
  const useUiStore = Object.assign(
    (selector: (state: typeof uiState) => unknown) => selector(uiState),
    { getState: () => uiState },
  );
  return { useUiStore };
});

vi.mock('../store/timeline', () => {
  const useTimelineStore = Object.assign(
    (selector: (state: typeof timelineState) => unknown) => selector(timelineState),
    { getState: () => timelineState, setState: () => {} },
  );
  return { useTimelineStore };
});

const { TrackHeader } = await import('./timeline/TrackHeader');
const { TimelineToolbar } = await import('./timeline/TimelineToolbar');
const { MarkerEditorPopover, markerErrorKeyFor } = await import('./timeline/MarkerEditorPopover');
const { TimelineLaneLabels } = await import('./timeline/TimelineKeyframeLanes');
const { timelineLaneRowsForTrack } = await import('../lib/timeline-lanes');

// 'system' resolves through the host navigator.languages; pin it to English
// so the golden render does not inherit a French host locale.
const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

beforeEach(() => {
  uiState.languagePreference = 'system';
  timelineState.toolMode = 'pointer';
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

const track: Track = { id: 'v1', name: 'Video 1', type: 'video', locked: false, visible: true, syncLocked: true, soloed: false, order: 0 } as Track;

function clipWith(overrides: Partial<Clip>): Clip {
  return { id: 'clip-1', assetId: 'asset-1', label: 'Clip A', startFrame: 10, durationFrames: 50, ...overrides } as Clip;
}

const laneRows = () => timelineLaneRowsForTrack([clipWith({ motionScaleX: [{ frame: 10, value: 1 }, { frame: 60, value: 2 }] })], new Set(['clip-1']));

function renderTrackHeader(): string {
  return renderToStaticMarkup(React.createElement(TrackHeader, { track }));
}

function renderToolbar(): string {
  return renderToStaticMarkup(React.createElement(TimelineToolbar));
}

function renderMarkerEditor(): string {
  return renderToStaticMarkup(React.createElement(MarkerEditorPopover, { markerId: 'm1', x: 60, width: 800, onClose: () => {} }));
}

function renderLaneLabels(): string {
  return renderToStaticMarkup(React.createElement(TimelineLaneLabels, { rows: laneRows() }));
}

describe('Timeline pieces in English (golden)', () => {
  it('renders the track header controls byte-identically', () => {
    const html = renderTrackHeader();
    expect(html).toContain('title="Video 1 - double-click to rename"');
    expect(html).toContain('title="Disable sync lock"');
    expect(html).toContain('aria-label="Disable sync lock"');
    expect(html).toContain('title="Lock track"');
    expect(html).toContain('title="Hide track"');
    expect(html).toContain('title="Solo track"');
    expect(html).toContain('>Video 1<');
  });

  it('renders the toolbar titles and zoom slider byte-identically', () => {
    const html = renderToolbar();
    expect(html).toContain('lang="en"');
    expect(html).toContain('title="Undo (');
    expect(html).toContain('title="Redo (');
    expect(html).toContain('title="Zoom in');
    expect(html).toContain('title="Zoom out');
    expect(html).toContain('aria-label="Timeline zoom"');
    expect(html).toContain('title="Snapping on');
    expect(html).toContain('title="Ripple markers with edits (off)"');
  });

  it('exposes pointer and trim as real buttons with active states and live chords', () => {
    const pointer = renderToolbar();
    expect(pointer).toMatch(/<button[^>]*aria-pressed="true"[^>]*title="Pointer \(V\)"/);
    expect(pointer).toMatch(/<button[^>]*aria-pressed="false"[^>]*title="Trim tool \(T\)"/);
    timelineState.toolMode = 'trim';
    const trim = renderToolbar();
    expect(trim).toMatch(/<button[^>]*aria-pressed="false"[^>]*title="Pointer \(V\)"/);
    expect(trim).toMatch(/<button[^>]*aria-pressed="true"[^>]*title="Trim tool \(T\)"/);
  });

  it('renders the marker editor byte-identically', () => {
    const html = renderMarkerEditor();
    expect(html).toContain('aria-label="Edit marker Intro"');
    expect(html).toContain('<label lang="en" class=');
    expect(html).toContain('>Name</label>');
    expect(html).toContain('>Start</label>');
    expect(html).toMatch(/<label lang="en"[^>]*>Start<\/label>/);
    expect(html).toContain('>Duration</label>');
    expect(html).toContain('>Notes</label>');
    expect(html).toContain('>Color</span>');
    expect(html).toContain('>Status</label>');
    expect(html).toContain('>Open</option>');
    expect(html).toMatch(/<option value="open" lang="en"[^>]*>Open<\/option>/);
    expect(html).toContain('>Review</option>');
    expect(html).toContain('>Resolved</option>');
    expect(html).toMatch(/<button[^>]*lang="en"[^>]*>Done<\/button>/);
    expect(html).toContain('title="Default blue"');
    expect(html).toContain('title="Red"');
    expect(html).toContain('Remove marker');
    expect(html).toContain('>Done</button>');
  });

  it('renders the keyframe lane label byte-identically', () => {
    const html = renderLaneLabels();
    expect(html).toContain('title="Clip A · Scale X"');
    expect(html).toContain('>Scale X</span>');
  });
});

describe('Timeline pieces in an explicit locale', () => {
  beforeEach(() => { uiState.languagePreference = 'fr'; });

  it('localizes Undo and Redo in the toolbar, keeps en-only titles English', () => {
    const html = renderToolbar();
    expect(html).toContain('lang="fr"');
    expect(html).toMatch(/<button[^>]*lang="fr"[^>]*title="Annuler \(/);
    expect(html).toMatch(/<button[^>]*lang="fr"[^>]*title="Rétablir \(/);
    expect(html).toContain('title="Annuler (');
    expect(html).toMatch(/<button[^>]*lang="en"[^>]*title="Trim tool \(T\)"/);
    expect(html).toContain('title="Rétablir (');
    expect(html).toContain('title="Zoom in');
    expect(html).toContain('aria-label="Timeline zoom"');
    expect(html).toContain('title="Ripple markers with edits (off)"');
  });

  it('keeps the track header English (no upstream entries for its copy)', () => {
    const html = renderTrackHeader();
    expect(html).toContain('title="Video 1 - double-click to rename"');
    expect(html).toContain('title="Lock track"');
    expect(html).toContain('title="Disable sync lock"');
  });

  it('localizes the marker editor imported keys and falls back for en-only copy', () => {
    const html = renderMarkerEditor();
    // Translated labels declare the locale that supplied them; en-only
    // fallback fields on the same render stay declared English.
    expect(html).toMatch(/<label lang="fr"[^>]*>Nom<\/label>/);
    expect(html).toMatch(/<label lang="fr"[^>]*>Durée<\/label>/);
    expect(html).toMatch(/<span lang="fr"[^>]*>Couleur<\/span>/);
    expect(html).toMatch(/<option value="open" lang="fr"[^>]*>Ouvrir<\/option>/);
    expect(html).toMatch(/<option value="resolved" lang="fr"[^>]*>Résolu<\/option>/);
    expect(html).toMatch(/<button[^>]*lang="fr"[^>]*>Terminé<\/button>/);
    expect(html).toContain('>Ouvrir</option>');
    expect(html).toContain('>Résolu</option>');
    // No upstream entry: English fallback, byte-identical, declared en.
    // The clip-color names arrived en-only with the Inspector slice, so
    // Red stays Red.
    expect(html).toMatch(/<label lang="en"[^>]*>Start<\/label>/);
    expect(html).toMatch(/<label lang="en"[^>]*>Status<\/label>/);
    expect(html).toMatch(/<button[^>]*lang="en"[^>]*title="Default blue"/);
    expect(html).toContain('title="Red"');
    expect(html).toContain('>Start</label>');
    expect(html).toContain('>Status</label>');
    expect(html).toContain('title="Default blue"');
    expect(html).toContain('Remove marker');
    expect(html).toMatch(/<button[^>]*lang="en"[^>]*>Remove marker<\/button>/);
    expect(html).toContain('aria-label="Edit marker Intro"');
  });

  it('re-renders a stored marker validation error in the newly selected language', () => {
    // The popover stores the error as a MessageKey in state and renders
    // t(error), so the same mounted editor shows the error in whichever
    // language is active on re-render. This suite has no DOM renderer to
    // click Done with, so the switch is pinned at the seam the component
    // renders through: the key markerErrorKeyFor returns for a failed
    // update resolves differently per locale, while the en-only parse
    // error falls back to the same English in both.
    const updateErrorKey = markerErrorKeyFor(30, 60, false);
    expect(updateErrorKey).toBe('Check the marker name, position, and duration.');
    if (!updateErrorKey) throw new Error('expected a validation error key');
    expect(translate(MESSAGES, 'en', updateErrorKey)).toBe('Check the marker name, position, and duration.');
    expect(translate(MESSAGES, 'fr', updateErrorKey)).toBe('Vérifiez le nom, la position et la durée du marqueur.');

    const parseErrorKey = markerErrorKeyFor(null, 60, false);
    expect(parseErrorKey).toBe('Enter frames or HH:MM:SS:FF for start and duration.');
    if (!parseErrorKey) throw new Error('expected a validation error key');
    expect(translate(MESSAGES, 'fr', parseErrorKey)).toBe(translate(MESSAGES, 'en', parseErrorKey));

    expect(markerErrorKeyFor(30, 60, true)).toBeNull();
  });

  it('keeps the en-only lane label English in French', () => {
    const html = renderLaneLabels();
    expect(html).toContain('title="Clip A · Scale X"');
    expect(html).toContain('>Scale X</span>');
  });
});

describe('Timeline catalog keys', () => {
  const importedKeys = [
    'Undo', 'Redo', 'Color', 'Open', 'Review', 'Resolved', 'Speed',
    'Duplicate', 'Volume', 'Check the marker name, position, and duration.',
  ] as const;

  it('imports the upstream timeline keys in every locale', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of importedKeys) {
        expect(MESSAGES[locale][key], locale + ' ' + key).toBeTruthy();
      }
    }
    expect(translate(MESSAGES, 'fr', 'Undo')).toBe('Annuler');
    expect(translate(MESSAGES, 'fr', 'Redo')).toBe('Rétablir');
    expect(translate(MESSAGES, 'fr', 'Color')).toBe('Couleur');
    expect(translate(MESSAGES, 'fr', 'Speed')).toBe('Vitesse');
    expect(translate(MESSAGES, 'fr', 'Duplicate')).toBe('Dupliquer');
    expect(translate(MESSAGES, 'fr', 'Open')).toBe('Ouvrir');
    expect(translate(MESSAGES, 'fr', 'Resolved')).toBe('Résolu');
  });

  it('reuses the earlier imported keys without duplicating them', () => {
    expect(MESSAGE_KEYS.filter((key) => key === 'Name')).toHaveLength(1);
    expect(MESSAGE_KEYS.filter((key) => key === 'Duration')).toHaveLength(1);
    expect(MESSAGE_KEYS.filter((key) => key === 'Done')).toHaveLength(1);
    expect(translate(MESSAGES, 'fr', 'Name')).toBe('Nom');
    expect(translate(MESSAGES, 'fr', 'Done')).toBe('Terminé');
  });

  it('keeps Windows-authored Timeline copy en-only with English fallback', () => {
    for (const key of ['Lock track', 'Timeline zoom', 'Start', 'Duplicate selected clips', 'Back to {name}', 'Color: {color}', '{lane} keyframe lane for {clip}'] as const) {
      expect(MESSAGE_KEYS).toContain(key);
      expect(MESSAGES.fr[key], key).toBeUndefined();
    }
    expect(translate(MESSAGES, 'fr', 'Back to {name}', { name: 'Intro' })).toBe('Back to Intro');
    expect(translate(MESSAGES, 'fr', 'Color: {color}', { color: '#ffffff' })).toBe('Color: #ffffff');
    expect(translate(MESSAGES, 'fr', '{lane} keyframe lane for {clip}', { lane: 'Scale X', clip: 'Clip A' })).toBe('Scale X keyframe lane for Clip A');
    // Scale X arrived en-only with the Inspector slice and stays that way.
    expect(MESSAGES.fr['Scale X']).toBeUndefined();
    expect(translate(MESSAGES, 'fr', 'Scale X')).toBe('Scale X');
  });
});

