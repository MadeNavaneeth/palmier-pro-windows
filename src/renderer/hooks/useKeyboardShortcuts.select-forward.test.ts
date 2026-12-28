/** Actual global shortcut listener + real controller/store/dispatcher. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactModule from 'react';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { useTimelineStore } from '../store/timeline';
import { useUiStore } from '../store/ui';

const lifecycle = vi.hoisted(() => ({ cleanup: undefined as (() => void) | undefined }));
// Only the React lifetime is adapted: useKeyboardShortcuts still installs and
// removes its own window listener, which runs the actual command dispatcher.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useCallback: <T,>(callback: T) => callback,
    useEffect: (effect: () => void | (() => void)) => {
      lifecycle.cleanup = effect() || undefined;
    },
  };
});

class FocusTarget {
  readonly isContentEditable = false;
  constructor(readonly tagName: string, readonly panel: string | null = null) {}
  closest(selector: string) {
    if (selector === '[data-tour-anchor="timeline"]' && this.panel === 'timeline') return this;
    return null;
  }
}

const state = () => useTimelineStore.getState();
const controller = state().controller;
let listener: ((event: KeyboardEvent) => void) | undefined;
let anchor: string, later: string, partner: string, unrelatedAudio: string, other: string, overlap: string;

function press(key: string, options: {
  shiftKey?: boolean; ctrlKey?: boolean; repeat?: boolean; target?: FocusTarget | null;
} = {}) {
  let prevented = false;
  listener!({
    key, repeat: false, target: null, ...options,
    preventDefault: () => { prevented = true; },
  } as unknown as KeyboardEvent);
  return prevented;
}

beforeEach(() => {
  listener = undefined;
  lifecycle.cleanup = undefined;
  vi.stubGlobal('HTMLElement', FocusTarget);
  vi.stubGlobal('window', {
    addEventListener: (type: string, callback: (event: KeyboardEvent) => void) => {
      if (type === 'keydown') listener = callback;
    },
    removeEventListener: (type: string, callback: (event: KeyboardEvent) => void) => {
      if (type === 'keydown' && listener === callback) listener = undefined;
    },
  });
  useUiStore.setState({ shortcutPreset: 'default', commandPaletteOpen: false, shortcutHelpOpen: false });
  state().cancelDrag();
  state().resetProject();
  controller.addMedia({
    id: 'v', path: '/synthetic/v.mp4', filename: 'v.mp4', type: 'video',
    duration: 500, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  controller.addMedia({
    id: 'a', path: '/synthetic/a.wav', filename: 'a.wav', type: 'audio',
    duration: 500, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  const secondTrack = controller.addTrack('video', 'Other video');
  const add = (trackId: string, startFrame: number, assetId = 'v') =>
    controller.addClip({ assetId, trackId, startFrame, durationFrames: 10 });
  anchor = add('v1', 30);
  later = add('v1', 70);
  partner = add('a1', 10, 'a');
  unrelatedAudio = add('a1', 90, 'a');
  overlap = add(secondTrack, 20);
  other = add(secondTrack, 60);
  controller.linkClips([later, partner]);
  state().selectClip(anchor);
  controller.setMarkedRange(3, 17);
  useKeyboardShortcuts();
  expect(listener).toBeDefined();
});

afterEach(() => {
  lifecycle.cleanup?.();
  expect(listener).toBeUndefined();
  vi.unstubAllGlobals();
});

describe('Select Forward keyboard activation', () => {
  it.each([
    ['A', false],
    ['Shift+A', true],
  ] as const)('consumes %s auto-repeat without a second selection; accepts a fresh press', (_name, shiftKey) => {
    const body = new FocusTarget('BODY');
    const key = shiftKey ? 'A' : 'a';
    expect(press(key, { shiftKey, target: body })).toBe(true);
    const first = state().selectedClipIds;
    expect(first).toEqual(new Set([anchor, later, partner, ...(shiftKey ? [other, unrelatedAudio] : [])]));
    expect(press(key, { shiftKey, repeat: true, target: body })).toBe(true);
    expect(state().selectedClipIds).toBe(first);
    expect(press(key, { shiftKey, repeat: true, target: body })).toBe(true);
    expect(state().selectedClipIds).toBe(first);
    // A deliberate second keydown from the new earliest linked member still
    // follows the selection command's ordinary anchor semantics.
    expect(press(key, { shiftKey, target: body })).toBe(true);
    expect(state().selectedClipIds).toEqual(new Set([
      partner, unrelatedAudio, later, ...(shiftKey ? [overlap, anchor, other] : []),
    ]));
  });

  it.each(['media-library-listbox', 'preview', 'curves', 'color-wheel', 'generation'] as const)(
    'does not consume bubbling A/Shift+A while %s owns keyboard focus',
    panel => {
      const focused = new FocusTarget('DIV', panel);
      const before = state(), project = controller.getProject();
      expect(press('a', { target: focused })).toBe(false);
      expect(press('A', { shiftKey: true, target: focused })).toBe(false);
      expect(press('a', { repeat: true, target: focused })).toBe(false);
      expect(state()).toBe(before);
      expect(controller.getProject()).toBe(project);
      // Existing commands retain their current global behavior.
      expect(press('a', { ctrlKey: true, target: focused })).toBe(true);
      expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner, unrelatedAudio, other, overlap]));
    },
  );

  it('accepts a timeline toolbar/clip control, leaves text entry untouched, and retains the modal guard', () => {
    const input = new FocusTarget('INPUT', 'timeline');
    const before = state();
    expect(press('a', { target: input })).toBe(false);
    expect(state()).toBe(before);
    const timeline = new FocusTarget('BUTTON', 'timeline');
    useUiStore.setState({ commandPaletteOpen: true });
    expect(press('a', { target: timeline })).toBe(false);
    expect(state()).toBe(before);
    useUiStore.setState({ commandPaletteOpen: false });
    expect(press('a', { target: timeline })).toBe(true);
    expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner]));
  });

  it('retains frame-step repeat and does not claim unbound FCP A/Shift+A', () => {
    const body = new FocusTarget('BODY');
    state().setPlayhead(5);
    expect(press('ArrowRight', { target: body })).toBe(true);
    expect(press('ArrowRight', { repeat: true, target: body })).toBe(true);
    expect(controller.getPlayhead()).toBe(7);
    useUiStore.setState({ shortcutPreset: 'fcp' });
    const before = state();
    expect(press('a', { target: body })).toBe(false);
    expect(press('A', { shiftKey: true, repeat: true, target: body })).toBe(false);
    expect(state()).toBe(before);
  });
});
