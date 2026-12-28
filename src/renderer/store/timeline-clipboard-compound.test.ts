/** Exercise the same copy/paste dispatch used by the editor keyboard and palette. */
import { expect, it } from 'vitest';
import { createEmptyProject, type Clip, type Timeline } from '../../shared/types/project';
import { MAX_COMPOUND_DEPTH, validateCompoundGraph } from '../../shared/editor/compound';
import { dispatchShortcut } from '../lib/shortcut-dispatcher';
import { useTimelineStore } from './timeline';

const state = () => useTimelineStore.getState();
const ctrl = state().controller;
const plain = (id: string, frame = 0): Clip => ({
  id, type: 'video', trackId: 'v1', assetId: 'v', startFrame: frame, durationFrames: 10,
  inPoint: 0, outPoint: 10, x: 0, y: 0, width: 160, height: 90,
  scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0, rotation: 0, muted: false, volume: 1,
});
const edge = (id: string, ref: string, frame = 0): Clip =>
  ({ ...plain(id, frame), type: 'compound', compoundTimelineId: ref });
function load(root: Clip[], children: Record<string, Clip[]>) {
  const project = createEmptyProject();
  project.media = [{ id: 'v', path: '/synthetic/v.mp4', filename: 'v.mp4', type: 'video', duration: 30,
    fileSize: 1, addedAt: '2026-12-27T00:00:00Z' }];
  const timeline = (clips: Clip[]): Timeline => ({ ...project.timeline, clips });
  project.timelines = Object.fromEntries(Object.entries(children).map(([id, clips]) => [id, timeline(clips)]));
  project.timeline = timeline(root);
  state().loadProject(project);
}
function copy(...ids: string[]) {
  ids.forEach((id, i) => state().selectClip(id, i > 0, false));
  dispatchShortcut('copySelected');
  expect(ctrl.hasClipboard()).toBe(true);
}
function open(...ids: string[]) {
  for (const id of ids) expect(state().openCompoundClip(id)).toBe(true);
}
function refuseWithoutMutation() {
  const store = state(), project = ctrl.getProject(), text = ctrl.serialize();
  const history = ctrl.getHistorySnapshot(), redo = ctrl.getHistoryRedoSnapshot();
  const revision = ctrl.getHistoryRevision(), epoch = ctrl.getHistoryEpoch();
  let notifications = 0;
  const unsubscribe = ctrl.subscribe(() => notifications++);
  try { dispatchShortcut('pasteAtPlayhead'); } finally { unsubscribe(); }
  expect(state()).toBe(store);
  expect(ctrl.getProject()).toBe(project);
  expect(ctrl.serialize()).toBe(text);
  expect(ctrl.getHistorySnapshot()).toEqual(history);
  expect(ctrl.getHistoryRedoSnapshot()).toEqual(redo);
  expect(ctrl.getHistoryRevision()).toBe(revision);
  expect(ctrl.getHistoryEpoch()).toBe(epoch);
  expect(notifications).toBe(0);
}
it('refuses a self-reference before overwriting the selected destination clip', () => {
  load([edge('holder', 'child')], { child: [plain('existing')] });
  copy('holder');
  open('holder');
  state().selectClip('existing');
  refuseWithoutMutation();
  expect(ctrl.getClips().map(c => c.id)).toEqual(['existing']);
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
  // Refusal did not clear the clipboard: the same reference at the root is legal.
  expect(state().navigateScopeTo(null)).toBe(true);
  state().setPlayhead(20);
  dispatchShortcut('pasteAtPlayhead');
  expect(ctrl.getClips().map(c => [c.compoundTimelineId, c.startFrame])).toEqual([['child', 0], ['child', 20]]);
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
});
it('cut and paste preserves a temporarily unheld child timeline', () => {
  load([edge('holder', 'A')], { A: [plain('leaf')] });
  const timeline = ctrl.getProject().timelines?.A;
  state().selectClip('holder');
  dispatchShortcut('cutSelected');
  expect(ctrl.getClips()).toHaveLength(0);
  expect(ctrl.getProject().timelines?.A).toBe(timeline);
  state().setPlayhead(20);
  dispatchShortcut('pasteAtPlayhead');
  const pasted = [...state().selectedClipIds];
  expect(pasted).toHaveLength(1);
  expect(ctrl.getClips().map(c => [c.id, c.compoundTimelineId, c.startFrame])).toEqual([[pasted[0], 'A', 20]]);
  expect(ctrl.getProject().timelines?.A).toBe(timeline);
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
});
it('refuses a transitive ancestor reference in the deepest editor scope', () => {
  load([edge('a', 'A')], { A: [edge('b', 'B')], B: [edge('c', 'C')], C: [plain('existing')] });
  copy('a');
  open('a', 'b', 'c');
  refuseWithoutMutation();
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
});
it('keeps ordinary placements and their original offsets when the anchor compound is refused', () => {
  load([edge('a', 'A'), plain('source', 30)], { A: [plain('untouched'), plain('overwrite', 30)] });
  copy('a', 'source');
  open('a');
  const before = ctrl.getProject(), history = ctrl.getHistorySnapshot().length;
  dispatchShortcut('pasteAtPlayhead');
  const pasted = [...state().selectedClipIds];
  expect(pasted).toHaveLength(1);
  expect(ctrl.getClips().map(c => [c.id, c.startFrame])).toEqual([['untouched', 0], [pasted[0], 30]]);
  expect(ctrl.getClips()[1].type).toBe('video');
  expect(ctrl.getHistorySnapshot()).toHaveLength(history + 1);
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
  expect(ctrl.undo()).toBe(true);
  expect(ctrl.getProject().timelines).toEqual(before.timelines);
  expect(ctrl.redo()).toBe(true);
  expect(ctrl.getClips().map(c => c.id)).toEqual(['untouched', pasted[0]]);
});
it('refuses a clipboard reference removed by flattening after copy', () => {
  load([edge('a', 'A')], { A: [plain('leaf')] });
  copy('a');
  ctrl.flattenCompound('a');
  expect(ctrl.getProject().timelines?.A).toBeUndefined();
  refuseWithoutMutation();
});
it('refuses an already cyclic or dangling subtree but not unrelated invalid branches', () => {
  for (const bad of ['cycle', 'missing']) {
    load([edge('bad', 'B'), edge('good', 'Good', 30), edge('host', 'H', 60)], {
      B: [edge('back', bad === 'cycle' ? 'B' : 'absent')], Good: [plain('valid')], H: [plain('existing')],
    });
    copy('bad');
    open('host');
    refuseWithoutMutation();
    expect(state().navigateScopeTo(null)).toBe(true);
    copy('good');
    open('host');
    dispatchShortcut('pasteAtPlayhead');
    expect(ctrl.getClips().map(c => c.compoundTimelineId)).toEqual(['Good']);
  }
});
function depthFixture(hostDepth: number) {
  const root = [edge('host', 'H'), edge('source', 'S', 30), edge('long', 'p1', 60)];
  const children: Record<string, Clip[]> = { H: [plain('old')], S: [edge('tail', 'T')], T: [plain('end')] };
  for (let n = 1; n < hostDepth; n++) children['p' + n] = [edge('path' + n, n + 1 === hostDepth ? 'H' : 'p' + (n + 1))];
  load(root, children);
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
  copy('source');
  open('host');
  expect(ctrl.getTimelineBreadcrumbs()).toHaveLength(2); // a shallow first holder is not the limit
}
it('refuses a depth overflow via a second deeper holder of the destination', () => {
  depthFixture(MAX_COMPOUND_DEPTH - 1);
  refuseWithoutMutation();
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
});
it('admits a valid shared DAG reference at the exact depth cap', () => {
  depthFixture(MAX_COMPOUND_DEPTH - 2);
  const src = ctrl.getProject().timelines?.S;
  dispatchShortcut('pasteAtPlayhead');
  expect(ctrl.getClips()).toHaveLength(1);
  expect(ctrl.getClips()[0].compoundTimelineId).toBe('S');
  expect(ctrl.getProject().timelines?.S).toBe(src);
  expect(validateCompoundGraph(ctrl.getProject())).toEqual([]);
});
