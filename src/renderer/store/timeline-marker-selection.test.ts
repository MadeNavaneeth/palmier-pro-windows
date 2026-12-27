/** Real selection and keyboard-dispatch regressions for stale marker targets. */
import { beforeEach, describe, expect, it } from 'vitest';
import { useTimelineStore } from './timeline';
import { dispatchShortcut } from '../lib/shortcut-dispatcher';
import * as previewOverlay from '../components/preview/ShapeOverlay';

const store = useTimelineStore;
const controller = store.getState().controller;
let a: string, b: string, c: string, marker: string;

beforeEach(() => {
  store.getState().cancelDrag();
  store.getState().resetProject();
  controller.addMedia({
    id: 'selection-video', path: '/synthetic/selection.mp4', filename: 'selection.mp4',
    type: 'video', duration: 1000, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  const secondTrack = controller.addTrack('video', 'Other video');
  a = controller.addClip({ assetId: 'selection-video', trackId: 'v1', startFrame: 10, durationFrames: 10 });
  b = controller.addClip({ assetId: 'selection-video', trackId: 'v1', startFrame: 40, durationFrames: 10 });
  c = controller.addClip({ assetId: 'selection-video', trackId: secondTrack, startFrame: 20, durationFrames: 10 });
  store.getState().setPlayhead(5);
  marker = store.getState().addMarkerAtPlayhead()!;
  expect(marker).toBeTruthy();
  expect([...store.getState().selectedMarkerIds]).toEqual([marker]);
});

const actualClips = () => new Set(controller.getClips().map(clip => clip.id));
const markerExists = () => controller.getMarkers().some(item => item.id === marker);
const selected = () => store.getState().selectedClipIds;

function checkClipSelectionAndDelete(action: () => void, expected: () => string[]) {
  const before = controller.getProject();
  const undo = controller.getHistorySnapshot();
  const epoch = controller.getHistoryEpoch();
  action();
  // Selection-only transition must not alter project/history.
  expect(controller.getProject()).toBe(before);
  expect(controller.getHistorySnapshot()).toEqual(undo);
  expect(controller.getHistoryEpoch()).toBe(epoch);
  expect(selected()).toEqual(new Set(expected()));
  expect(store.getState().selectedMarkerIds).toEqual(new Set());

  // The actual shortcut used by keyboard (or command palette), not a mocked
  // deletion. The latest clip selection owns the command target.
  dispatchShortcut('deleteSelected');
  expect(actualClips()).toEqual(new Set([a,b,c].filter(id => !expected().includes(id))));
  expect(markerExists()).toBe(true);
  expect(controller.getHistorySnapshot()).toHaveLength(undo.length + 1);
  store.getState().undo();
  expect(actualClips()).toEqual(new Set([a,b,c]));
  expect(markerExists()).toBe(true);
  expect(controller.getHistoryEpoch()).toBe(epoch);
}

describe('clip selection retires stale marker targets before Delete', () => {
  it.each([
    ['ordinary clip', () => store.getState().selectClip(a), () => [a]],
    ['Ctrl/Shift clip', () => store.getState().selectClip(a, true), () => [a]],
    ['Alt isolated clip', () => store.getState().selectClip(a, false, false), () => [a]],
    ['Select All shortcut', () => dispatchShortcut('selectAll'), () => [a,b,c]],
    ['track-wide selection', () => { expect(store.getState().selectAllClipsOnTrack('v1')).toBe(true); }, () => [a,b]],
    ['clip range selection', () => store.getState().selectClipsInRange(10, 21, 'v1'), () => [a]],
  ] as const)('%s targets clips and preserves the old marker', (_name, action, ids) => {
    checkClipSelectionAndDelete(action, ids);
  });

  it('additive clip toggle preserves the remaining clips but not a stale marker', () => {
    store.getState().selectClip(a);
    store.getState().selectClip(b, true);
    store.getState().selectMarker(marker, true);
    expect(selected()).toEqual(new Set([a,b]));
    expect([...store.getState().selectedMarkerIds]).toEqual([marker]);
    checkClipSelectionAndDelete(() => store.getState().selectClip(a, true), () => [b]);
  });

  it.each(['move', 'trim-left', 'trim-right'] as const)('a pressed selected clip enters %s without changing group membership', (mode) => {
    store.getState().selectClip(a);
    store.getState().selectClip(b, true);
    store.getState().selectMarker(marker, true);
    const group = selected(), before = controller.getProject();
    const history = controller.getHistorySnapshot();
    const epoch = controller.getHistoryEpoch();
    store.getState().startDrag(mode, a, 200, 10);
    expect(selected()).toBe(group);
    expect(selected()).toEqual(new Set([a,b]));
    expect(store.getState().selectedMarkerIds).toEqual(new Set());
    store.getState().cancelDrag();
    expect(controller.getProject()).toBe(before);
    expect(controller.getHistorySnapshot()).toEqual(history);
    expect(controller.getHistoryEpoch()).toBe(epoch);
    expect(markerExists()).toBe(true);
  });

  it('preview body selection targets the clip rather than a selected marker', () => {
    checkClipSelectionAndDelete(() => previewOverlay.selectPreviewOverlayClip(a), () => [a]);
  });

  it('an already selected preview clip retires an additive marker without republishing selection', () => {
    store.getState().selectClip(a);
    store.getState().selectMarker(marker, true);
    const original = selected();
    checkClipSelectionAndDelete(() => {
      previewOverlay.selectPreviewOverlayClip(a);
      expect(selected()).toBe(original);
    }, () => [a]);
  });

  it('unknown/empty track selection does not discard a legitimate marker selection', () => {
    const prior = store.getState().selectedMarkerIds;
    expect(store.getState().selectAllClipsOnTrack('missing')).toBe(false);
    expect(store.getState().selectAllClipsOnTrack('a1')).toBe(false);
    expect(store.getState().selectedMarkerIds).toBe(prior);
    expect([...prior]).toEqual([marker]);
  });

  it('a genuinely selected marker still takes Delete before clips', () => {
    store.getState().selectClip(a);
    store.getState().selectMarker(marker, true);
    expect(selected()).toEqual(new Set([a]));
    expect([...store.getState().selectedMarkerIds]).toEqual([marker]);
    const undo = controller.getHistorySnapshot();
    dispatchShortcut('deleteSelected');
    expect(actualClips()).toEqual(new Set([a,b,c]));
    expect(markerExists()).toBe(false);
    expect(controller.getHistorySnapshot()).toHaveLength(undo.length + 1);
    store.getState().undo();
    expect(markerExists()).toBe(true);
  });
});
