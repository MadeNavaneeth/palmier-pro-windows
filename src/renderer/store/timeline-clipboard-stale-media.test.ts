/** Clipboard snapshots must not resurrect deleted library sources. */
import { expect, it } from 'vitest';
import { createEmptyProject, type Clip } from '../../shared/types/project';
import { dispatchShortcut } from '../lib/shortcut-dispatcher';
import { diagnoseTimeline } from '../../shared/editor/diagnostics';
import { exportFcpxmlWithReport } from '../../shared/fcpxml/exporter';
import { useTimelineStore } from './timeline';
import { useMediaPanelStore } from './media-panel';

const state = () => useTimelineStore.getState();
const panel = () => useMediaPanelStore.getState();
const ctrl = state().controller;
type Kind = 'video' | 'audio' | 'image';
type SourceKind = Kind | 'generated';
const plain = (id: string, assetId: string, startFrame = 0, type: Clip['type'] = 'video'): Clip => ({
  id, assetId, type, trackId: type === 'audio' ? 'a1' : 'v1', startFrame, durationFrames: 10,
  inPoint: 0, outPoint: 10, x: 0, y: 0, width: 160, height: 90, rotation: 0,
  scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false,
});
function load(clips: Clip[], type: SourceKind = 'video') {
  const project = createEmptyProject();
  project.media = ['target', 'safe'].map(id => ({
    id, type: type === 'generated' ? 'video' : type, path: '/synthetic/offline-' + id, filename: id, duration: 300,
    ...(type === 'generated' ? { generatedBy: { provider: 'fixture', model: 'fixture' } } : {}),
    width: 160, height: 90, fileSize: 1, addedAt: '2026-12-28T00:00:00Z',
  }));
  project.timeline.clips = clips;
  state().loadProject(project);
  panel().publishVisibleItems(['target', 'safe'], 1);
  panel().selectItem('target', 'replacing');
}
function copy(...ids: string[]) {
  ids.forEach((id, index) => state().selectClip(id, index > 0, false));
  dispatchShortcut('copySelected');
  expect(ctrl.hasClipboard()).toBe(true);
}
function refuse() {
  const before = ctrl.getProject(), bytes = ctrl.serialize(), view = state();
  const history = ctrl.getHistorySnapshot(), redo = ctrl.getHistoryRedoSnapshot();
  const rev = ctrl.getHistoryRevision(), epoch = ctrl.getHistoryEpoch();
  let notifications = 0;
  const stop = ctrl.subscribe(() => notifications++);
  try { dispatchShortcut('pasteAtPlayhead'); } finally { stop(); }
  expect(ctrl.getProject()).toBe(before);
  expect(ctrl.serialize()).toBe(bytes);
  expect(state()).toBe(view);
  expect(ctrl.getHistorySnapshot()).toEqual(history);
  expect(ctrl.getHistoryRedoSnapshot()).toEqual(redo);
  expect(ctrl.getHistoryRevision()).toBe(rev);
  expect(ctrl.getHistoryEpoch()).toBe(epoch);
  expect(notifications).toBe(0);
}
for (const type of ['video', 'audio', 'image', 'generated'] as const) {
  it('refuses a copied deleted ' + type + ' before clearing the destination, then permits reuse after Undo', () => {
    const clipType = type === 'generated' ? 'video' : type;
    load([plain('source', 'target', 0, clipType), plain('victim', 'safe', 40, clipType)], type);
    if (type === 'generated') {
      // The same asset-backed generated representation used by the actual
      // controller/export tests, not an invented synthetic generated clip.
      ctrl.applyClipProperties(['source', 'victim'], 'Mark generated', draft => {
        draft.type = 'generated';
        return true;
      });
      expect(diagnoseTimeline(ctrl.getProject()).filter(issue => issue.code === 'missing-media')).toEqual([]);
      expect(exportFcpxmlWithReport(ctrl.getProject()).exportedClips).toBe(2);
    }
    copy('source');
    expect(panel().deleteSelection()?.removedAssetIds).toEqual(['target']);
    state().setPlayhead(40);
    state().selectClip('victim');
    refuse();
    expect(ctrl.getClips().map(c => c.id)).toEqual(['victim']);
    expect(ctrl.hasClipboard()).toBe(true);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getMedia().some(asset => asset.id === 'target')).toBe(true);
    state().setPlayhead(40);
    const history = ctrl.getHistorySnapshot().length;
    dispatchShortcut('pasteAtPlayhead');
    const pasted = [...state().selectedClipIds];
    expect(pasted).toHaveLength(1);
    expect(ctrl.getClips().map(c => [c.id, c.assetId, c.startFrame])).toEqual([
      ['source', 'target', 0], [pasted[0], 'target', 40],
    ]);
    // A registered source remains pasteable even when its file is offline.
    expect(ctrl.getHistorySnapshot()).toHaveLength(history + 1);
    expect(ctrl.getClips().map(clip => clip.type)).toEqual([type, type]);
    if (type === 'generated') {
      expect(diagnoseTimeline(ctrl.getProject()).filter(issue => issue.code === 'missing-media')).toEqual([]);
      const exported = exportFcpxmlWithReport(ctrl.getProject());
      expect(exported.exportedClips).toBe(2);
      expect(exported.unsupported).toEqual([]);
    }
  });
}
it('keeps valid registered generated media and synthetic title/shape clips when the anchor media vanished', () => {
  load([
    plain('stale', 'target'), { ...plain('title', '__title__', 20, 'title'), text: 'Title' },
    { ...plain('shape', '__shape__', 40, 'shape'), shapeKind: 'rect' },
    plain('generated', 'safe', 60, 'generated'),
    plain('victim', 'safe', 100), plain('replace-title', 'safe', 120),
    plain('replace-shape', 'safe', 140), plain('replace-generated', 'safe', 160),
  ]);
  copy('stale', 'title', 'shape', 'generated');
  expect(panel().deleteSelection()?.removedAssetIds).toEqual(['target']);
  expect(ctrl.getMedia().map(a => a.id)).toEqual(['safe']);
  const before = ctrl.getProject(), history = ctrl.getHistorySnapshot().length;
  state().setPlayhead(100);
  dispatchShortcut('pasteAtPlayhead');
  const pasted = [...state().selectedClipIds];
  expect(pasted).toHaveLength(3);
  expect(pasted.map(id => ctrl.getClips().find(c => c.id === id)).map(c => [c?.type, c?.startFrame])).toEqual([
    ['title', 120], ['shape', 140], ['generated', 160],
  ]);
  expect(ctrl.getClips().find(c => c.id === pasted[2])?.assetId).toBe('safe');
  expect(ctrl.getClips().some(c => c.id === 'victim')).toBe(true);
  expect(ctrl.getClips().some(c => c.assetId === 'target')).toBe(false);
  expect(ctrl.getHistorySnapshot()).toHaveLength(history + 1);
  expect(ctrl.undo()).toBe(true);
  expect(ctrl.getProject().timeline.clips).toEqual(before.timeline.clips);
});
it('keeps ordinary cut/paste when the asset still belongs to the library', () => {
  load([plain('source', 'target'), plain('victim', 'safe', 40)]);
  state().selectClip('source');
  dispatchShortcut('cutSelected');
  expect(ctrl.getClips().map(c => c.id)).toEqual(['victim']);
  expect(ctrl.getMedia().some(asset => asset.id === 'target')).toBe(true);
  state().setPlayhead(40);
  dispatchShortcut('pasteAtPlayhead');
  const pasted = [...state().selectedClipIds];
  expect(pasted).toHaveLength(1);
  expect(ctrl.getClips().map(c => [c.id, c.assetId, c.startFrame])).toEqual([[pasted[0], 'target', 40]]);
});
it('retains linked embedded audio that uses a registered video asset ID', () => {
  load([]);
  ctrl.addMedia({
    id: 'av', type: 'video', audioCodec: 'aac', path: '/synthetic/a.mp4', filename: 'a.mp4',
    duration: 300, fileSize: 1, addedAt: '2026-12-28T00:00:00Z',
  });
  const visual = ctrl.addClip({ assetId: 'av', trackId: 'v1', startFrame: 0, durationFrames: 30 });
  expect(ctrl.getClips().map(c => c.type).sort()).toEqual(['audio', 'video']);
  expect(new Set(ctrl.getClips().map(c => c.assetId))).toEqual(new Set(['av']));
  state().selectClip(visual);
  dispatchShortcut('copySelected');
  state().setPlayhead(100);
  dispatchShortcut('pasteAtPlayhead');
  const selected = [...state().selectedClipIds];
  expect(selected).toHaveLength(2);
  const clips = selected.map(id => ctrl.getClips().find(c => c.id === id)!);
  expect(clips.map(c => c.type).sort()).toEqual(['audio', 'video']);
  expect(new Set(clips.map(c => c.assetId))).toEqual(new Set(['av']));
  expect(new Set(clips.map(c => c.startFrame))).toEqual(new Set([100]));
});
