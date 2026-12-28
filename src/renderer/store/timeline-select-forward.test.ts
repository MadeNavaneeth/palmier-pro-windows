/** The real store/controller + keyboard-dispatch entry point for Select Forward. */
import { beforeEach, describe, expect, it } from 'vitest';
import { useTimelineStore } from './timeline';
import { carriesAuthoredChange } from '../../shared/editor/controller';
import { dispatchShortcut } from '../lib/shortcut-dispatcher';
import {
  matchShortcut, shortcutConflicts, shortcutsForPreset, type ShortcutEventLike,
} from '../../shared/editor/shortcuts';

const store = useTimelineStore;
const state = () => store.getState();
const controller = state().controller;
let anchor: string, later: string, prior: string, overlap: string, otherLater: string;
let tie: string, partner: string, marker: string, v2: string, v3: string;

function add(trackId: string, startFrame: number, durationFrames = 10, assetId = 'forward-video') {
  return controller.addClip({ trackId, startFrame, durationFrames, assetId });
}

function press(event: ShortcutEventLike, preset: 'default' | 'fcp' = 'default') {
  const shortcut = matchShortcut(event, shortcutsForPreset(preset));
  if (shortcut) dispatchShortcut(shortcut.id);
  return shortcut?.id;
}

function history() {
  return {
    undo: controller.getHistorySnapshot(), redo: controller.getHistoryRedoSnapshot(),
    revision: controller.getHistoryRevision(), epoch: controller.getHistoryEpoch(),
    writes: controller.getUnhistoryedWrites(),
  };
}

beforeEach(() => {
  state().cancelDrag();
  state().resetProject();
  controller.addMedia({
    id: 'forward-video', path: '/synthetic/forward.mp4', filename: 'forward.mp4',
    type: 'video', duration: 500, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  controller.addMedia({
    id: 'forward-audio', path: '/synthetic/forward.wav', filename: 'forward.wav',
    type: 'audio', duration: 500, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  v2 = controller.addTrack('video', 'Other video');
  v3 = controller.addTrack('video', 'Top video');
  prior = add('v1', 0);
  anchor = add('v1', 30);
  later = add('v1', 70);
  overlap = add(v2, 20, 20); // ends after the anchor, but starts earlier
  otherLater = add(v2, 60);
  tie = add(v3, 30);
  partner = add('a1', 10, 10, 'forward-audio');
  controller.linkClips([later, partner]);
  state().setPlayhead(5);
  marker = state().addMarkerAtPlayhead()!;
  expect(marker).toBeTruthy();
});

describe('Select Forward from the current selection', () => {
  it.each([
    ['track', { key: 'a' }, 'selectForwardOnTrack'],
    ['all tracks', { key: 'A', shiftKey: true }, 'selectForwardOnAllTracks'],
  ] as const)('uses the start boundary and expands links: %s', (scope, key, command) => {
    state().selectClip(anchor);
    state().selectMarker(marker, true);
    controller.setMarkedRange(3, 17);
    const before = controller.getProject(), undo = history();
    expect(press(key)).toBe(command);
    const expected = [anchor, later, partner, ...(scope === 'all tracks' ? [tie, otherLater] : [])];
    expect(state().selectedClipIds).toEqual(new Set(expected));
    expect(state().selectedClipIds.has(overlap)).toBe(false);
    expect(state().selectedClipIds.has(prior)).toBe(false);
    expect(state().selectedMarkerIds.size).toBe(0);
    expect(state().selectedGap).toBeNull();
    expect(controller.getTimeline().inFrame).toBeUndefined();
    expect(controller.getTimeline().outFrame).toBeUndefined();
    expect(controller.getMarkers().some(item => item.id === marker)).toBe(true);
    expect(carriesAuthoredChange(before, controller.getProject())).toBe(false);
    expect(history()).toEqual(undo);
  });

  it('chooses the earliest valid selection, not the insertion order; resolves same-frame ties by top visual row', () => {
    // Visit later, then lower row, then top row; the previous linked partner
    // is intentionally not selected here (single-half selection is valid).
    state().selectClip(later, false, false);
    state().selectClip(anchor, true, false);
    state().selectClip(tie, true, false);
    const topLater = add(v3, 90);
    const before = controller.getProject(), undo = history();
    expect(press({ key: 'a' })).toBe('selectForwardOnTrack');
    expect(state().selectedClipIds).toEqual(new Set([tie, topLater]));
    // No marks were set: selection must not even notify a project change.
    expect(controller.getProject()).toBe(before);
    expect(history()).toEqual(undo);
  });

  it('uses the earliest frame first even when a later selected clip is on a higher row', () => {
    state().selectClip(tie);
    state().selectClip(overlap, true);
    expect(press({ key: 'a' })).toBe('selectForwardOnTrack');
    expect(state().selectedClipIds).toEqual(new Set([overlap, otherLater]));
  });

  it('does not change marks, gap, markers or selection without a valid anchor', () => {
    state().selectGap('v1', 20);
    state().selectMarker(marker, true);
    // selectMarker itself clears gaps; a later actual gap selection retains
    // marker state and provides a competing, legitimate command target.
    state().selectGap('v1', 20);
    controller.setMarkedRange(3, 17);
    expect(state().selectedGap).not.toBeNull();
    const before = state(), project = controller.getProject(), undo = history();
    expect(state().selectForward('track', 'missing')).toBe(false);
    expect(press({ key: 'a' })).toBe('selectForwardOnTrack');
    expect(state()).toBe(before);
    expect(controller.getProject()).toBe(project);
    expect(history()).toEqual(undo);

    state().selectClip('removed-clip');
    const stale = state();
    expect(state().selectForward('allTracks')).toBe(false);
    expect(state()).toBe(stale);

    state().selectClip(anchor);
    const valid = state();
    // An explicit stale context anchor must not fall back to the valid
    // current selection as a keyboard command would.
    expect(state().selectForward('allTracks', 'missing')).toBe(false);
    expect(state()).toBe(valid);
    expect(controller.getProject()).toBe(project);
    expect(history()).toEqual(undo);
  });

  it('a stale selection id is ignored when another valid selected clip exists', () => {
    state().selectClip(anchor);
    state().selectClip('removed-clip', true);
    expect(press({ key: 'a' })).toBe('selectForwardOnTrack');
    expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner]));
  });

  it('valid explicit anchor retires a selected gap and a one-ended mark', () => {
    state().selectGap('v1', 20);
    controller.setInFrame(3);
    expect(state().selectedGap).not.toBeNull();
    const undo = history();
    expect(state().selectForward('track', anchor)).toBe(true);
    expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner]));
    expect(state().selectedGap).toBeNull();
    expect(state().selectedMarkerIds.size).toBe(0);
    expect(controller.getTimeline().inFrame).toBeUndefined();
    expect(history()).toEqual(undo);
  });

  it('keeps a context-click anchor distinct from the earlier keyboard anchor', () => {
    state().selectClip(prior);
    state().selectClip(later, true, false);
    expect(state().selectForward('track', later)).toBe(true);
    expect(state().selectedClipIds).toEqual(new Set([later, partner]));
    state().selectClip(prior);
    state().selectClip(later, true, false);
    expect(state().selectForward('allTracks', later)).toBe(true);
    expect(state().selectedClipIds).toEqual(new Set([later, partner]));
  });

  it('includes clips on locked/hidden lanes without changing editability or authored bytes', () => {
    state().setTrackLocked(v3, true);
    state().setTrackVisible(v2, false);
    state().selectClip(anchor);
    const before = controller.getProject(), undo = history();
    expect(press({ key: 'A', shiftKey: true })).toBe('selectForwardOnAllTracks');
    expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner, tie, otherLater]));
    expect(controller.getProject()).toBe(before);
    expect(history()).toEqual(undo);
  });

  it('does not change a pressed group or clear marks during a live drag or marquee', () => {
    state().selectClip(anchor);
    state().selectClip(tie, true);
    controller.setMarkedRange(3, 17);
    state().startDrag('move', anchor, 200, 30);
    let before = state();
    const project = controller.getProject(), undo = history();
    expect(state().selectForward('allTracks', anchor)).toBe(false);
    expect(state()).toBe(before);
    expect(controller.getProject()).toBe(project);
    state().cancelDrag();

    state().beginMarquee(true);
    before = state();
    expect(state().selectForward('track', anchor)).toBe(false);
    expect(state()).toBe(before);
    state().endMarquee();
    expect(controller.getProject()).toBe(project);
    expect(history()).toEqual(undo);
  });

  it('uses the current nested scope, with its own marks, not the root clips or root range', () => {
    controller.unlinkClips([later, partner]);
    const nested = controller.nestClips([prior, anchor, later], { name: 'Inner' });
    controller.setMarkedRange(100, 120);
    expect(state().openCompoundClip(nested.compoundClipId)).toBe(true);
    const clips = [...controller.getClips()].sort((a,b) => a.startFrame - b.startFrame);
    expect(clips).toHaveLength(3);
    state().selectClip(clips[1].id);
    controller.setMarkedRange(2, 9);
    const before = controller.getProject(), undo = history(), scope = controller.getActiveTimelineId();
    expect(press({ key: 'a' })).toBe('selectForwardOnTrack');
    expect(state().selectedClipIds).toEqual(new Set([clips[1].id, clips[2].id]));
    expect(controller.getTimeline().inFrame).toBeUndefined();
    expect(controller.getTimeline().outFrame).toBeUndefined();
    expect(controller.getProject().timeline.inFrame).toBe(100);
    expect(controller.getProject().timeline.outFrame).toBe(120);
    expect(controller.getActiveTimelineId()).toBe(scope);
    expect(carriesAuthoredChange(before, controller.getProject())).toBe(false);
    expect(history()).toEqual(undo);

    state().selectClip(clips[1].id);
    expect(press({ key: 'A', shiftKey: true })).toBe('selectForwardOnAllTracks');
    expect(state().selectedClipIds).toEqual(new Set([clips[1].id, clips[2].id]));
    expect(controller.getActiveTimelineId()).toBe(scope);
  });
  it('expands earlier cross-track links inside a shared nested timeline, never its root occurrences', () => {
    // Nesting automatically includes the earlier linked audio companion.
    const nested = controller.nestClips([prior, anchor, later], { name: 'Linked sequence' });
    controller.copyClips([nested.compoundClipId]);
    const copies = controller.pasteClips({ startFrame: 160 });
    expect(copies).toHaveLength(1);
    expect(controller.getClips().find(clip => clip.id === copies[0])?.compoundTimelineId).toBe(nested.timelineId);
    expect(state().openCompoundClip(copies[0])).toBe(true);
    expect(new Set(controller.getClips().map(clip => clip.id))).toEqual(new Set([prior, anchor, later, partner]));
    state().selectClip(anchor);
    const before = controller.getProject(), undo = history();
    expect(press({ key: 'a' })).toBe('selectForwardOnTrack');
    expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner]));
    expect(state().selectedClipIds.has(nested.compoundClipId)).toBe(false);
    expect(state().selectedClipIds.has(copies[0])).toBe(false);
    expect(controller.getProject()).toBe(before);
    expect(history()).toEqual(undo);
  });
});

describe('Select Forward shortcut presets', () => {
  it('keeps Ctrl/Meta+A as Select All, matches no Alt+A, and leaves FCP A/Shift+A unbound', () => {
    for (const preset of ['default', 'fcp'] as const) {
      expect(shortcutConflicts(shortcutsForPreset(preset))).toEqual([]);
      for (const key of [{ key: 'a', ctrlKey: true }, { key: 'A', metaKey: true }]) {
        state().selectClip(anchor);
        expect(press(key, preset)).toBe('selectAll');
        expect(state().selectedClipIds).toEqual(new Set([prior, anchor, later, overlap, otherLater, tie, partner]));
      }
      state().selectClip(anchor);
      const before = state();
      for (const key of [{ key: 'a', altKey: true }, { key: 'A', altKey: true, shiftKey: true }]) {
        expect(press(key, preset)).toBeUndefined();
        expect(state()).toBe(before);
      }
    }
    state().selectClip(anchor);
    const before = state();
    expect(press({ key: 'a' }, 'fcp')).toBeUndefined();
    expect(press({ key: 'A', shiftKey: true }, 'fcp')).toBeUndefined();
    expect(state()).toBe(before);
    expect(shortcutsForPreset('fcp').find(item => item.id === 'selectForwardOnTrack')?.bindings).toEqual([]);
    expect(shortcutsForPreset('fcp').find(item => item.id === 'selectForwardOnAllTracks')?.bindings).toEqual([]);
    // The commands themselves stay reachable (e.g. via the command palette).
    dispatchShortcut('selectForwardOnTrack');
    expect(state().selectedClipIds).toEqual(new Set([anchor, later, partner]));
  });
});
