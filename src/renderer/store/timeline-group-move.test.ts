import { beforeEach, describe, expect, it } from 'vitest';
import { useTimelineStore } from './timeline';
import { horizontalGroupMoveDelta, type HorizontalMoveMember } from '../../shared/editor/horizontal-group-move';
import { MAX_FRAME } from '../../shared/utils/safe-number';

const store = useTimelineStore;
const controller = store.getState().controller;
const x = 200;
const at = (frames: number): number => x + frames * store.getState().viewport.pixelsPerFrame;
const clip = (id: string) => controller.getClips().find(candidate => candidate.id === id)!;
const starts = (ids: readonly string[]) => ids.map(id => clip(id).startFrame);

beforeEach(() => {
  store.getState().cancelDrag();
  controller.reset();
  store.getState().deselectAll();
  store.getState().setZoom(4);
  if (store.getState().snapEnabled) store.getState().toggleSnap();
  controller.addMedia({
    id: 'group-video', path: '/synthetic/video.mp4', filename: 'video.mp4',
    type: 'video', duration: 1000, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  controller.addMedia({
    id: 'group-audio', path: '/synthetic/audio.wav', filename: 'audio.wav',
    type: 'audio', duration: 1000, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
});

function video(frame: number, duration = 10, trackId = 'v1'): string {
  return controller.addClip({ assetId: 'group-video', trackId, startFrame: frame, durationFrames: duration });
}

function select(ids: readonly string[]): void {
  store.getState().deselectAll();
  for (const id of ids) {
    // The store expands linked membership itself; avoid toggling a selected
    // follower off when listing multiple clip IDs for one group.
    if (!store.getState().selectedClipIds.has(id)) store.getState().selectClip(id, true);
  }
}

function begin(lead: string): void {
  store.getState().startDrag('move', lead, x, clip(lead).startFrame);
}

describe('horizontal multi-selection body drag', () => {
  it('previews and commits every independent selected clip once, with one undo/redo and no collateral overwrite', () => {
    const a = video(20), b = video(60), occupied = video(80);
    select([a, b]);
    const other = structuredClone(clip(occupied));
    const source = [a, b].map(id => ({ trackId: clip(id).trackId, inPoint: clip(id).inPoint,
      outPoint: clip(id).outPoint, duration: clip(id).durationFrames, linkGroupId: clip(id).linkGroupId }));
    const revision = controller.getHistoryRevision();
    begin(b);
    store.getState().updateDrag(at(8));
    expect(starts([a, b])).toEqual([28, 68]);
    expect(store.getState().isGestureFrameStaged()).toBe(true);
    expect(controller.getHistoryRevision()).toBe(revision);
    store.getState().updateDrag(at(15));
    expect(starts([a, b])).toEqual([35, 75]);
    expect(controller.getHistoryRevision()).toBe(revision);
    store.getState().endDrag();
    expect(starts([a, b])).toEqual([35, 75]);
    expect(controller.getHistoryRevision()).toBe(revision + 1);
    expect(clip(occupied)).toEqual(other);
    expect([a, b].map(id => ({ trackId: clip(id).trackId, inPoint: clip(id).inPoint,
      outPoint: clip(id).outPoint, duration: clip(id).durationFrames, linkGroupId: clip(id).linkGroupId }))).toEqual(source);
    expect([...store.getState().selectedClipIds].sort()).toEqual([a, b].sort());
    expect(controller.undo()).toBe(true);
    expect(starts([a, b])).toEqual([20, 60]);
    expect(controller.redo()).toBe(true);
    expect(starts([a, b])).toEqual([35, 75]);
    expect(clip(occupied)).toEqual(other);
  });

  it('consumes the browser click following a committed group only once, without changing selection', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    begin(b);
    store.getState().updateDrag(at(8));
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
    store.getState().endDrag();
    expect(starts([a, b])).toEqual([28, 68]);
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(true);
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
    expect([...store.getState().selectedClipIds].sort()).toEqual([a, b].sort());
  });

  it('does not suppress a new no-motion press, an escaped gesture or an exact return to the origin', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    begin(b);
    store.getState().updateDrag(at(8));
    store.getState().endDrag();
    // If mouse-up happened outside the timeline, no click consumed the
    // completion. The next press resets that marker before its own click.
    begin(b);
    store.getState().endDrag();
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
    store.getState().selectClip(b);
    expect([...store.getState().selectedClipIds]).toEqual([b]);

    select([a, b]);
    const revision = controller.getHistoryRevision();
    begin(b);
    store.getState().updateDrag(at(8));
    store.getState().cancelDrag();
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
    begin(b);
    store.getState().updateDrag(at(8));
    store.getState().updateDrag(at(0));
    store.getState().endDrag();
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
    expect(controller.getHistoryRevision()).toBe(revision);
    expect(starts([a, b])).toEqual([28, 68]);
  });

  it('never consumes a completion in a replacement document with reused clip IDs', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    begin(b);
    store.getState().updateDrag(at(8));
    store.getState().endDrag();
    controller.loadProject(structuredClone(controller.getProject()));
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
  });

  it('snaps a companion edge to an external clip and never snaps to the moving selection itself', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    store.getState().toggleSnap();
    begin(b);
    store.getState().updateDrag(at(39));
    // A's start is now 59, one frame from B's ORIGINAL start. B is
    // moving too and is not an external snap target.
    expect(starts([a, b])).toEqual([59, 99]);
    store.getState().cancelDrag();
    expect(starts([a, b])).toEqual([20, 60]);

    const stationary = video(35, 2);
    const revision = controller.getHistoryRevision();
    begin(b);
    store.getState().updateDrag(at(4));
    // A's end reaches 35 (the external start) at +5, whereas B's
    // grabbed start is far from every external edge.
    expect(starts([a, b])).toEqual([25, 65]);
    store.getState().endDrag();
    expect(starts([a, b, stationary])).toEqual([25, 65, 35]);
    expect(controller.getHistoryRevision()).toBe(revision + 1);
  });

  it('moves the deduplicated linked closure at a common boundary without changing J/L offsets or tracks', () => {
    const v = video(20), b = video(60);
    const a = controller.addClip({ assetId: 'group-audio', trackId: 'a1', startFrame: 10, durationFrames: 20 });
    controller.linkClips([v, a]);
    select([v, b]);
    expect(store.getState().selectedClipIds.size).toBe(3);
    const revision = controller.getHistoryRevision();
    const group = clip(v).linkGroupId;
    begin(b);
    store.getState().updateDrag(at(-40));
    expect(starts([v, a, b])).toEqual([10, 0, 50]);
    store.getState().endDrag();
    expect(starts([v, a, b])).toEqual([10, 0, 50]);
    expect([clip(v).linkGroupId, clip(a).linkGroupId]).toEqual([group, group]);
    expect([clip(v).trackId, clip(a).trackId, clip(b).trackId]).toEqual(['v1', 'a1', 'v1']);
    expect(controller.getHistoryRevision()).toBe(revision + 1);
    controller.undo();
    expect(starts([v, a, b])).toEqual([20, 10, 60]);
  });

  it('refuses the entire selection when even one companion sits on a locked track', () => {
    const secondTrack = controller.addTrack('video', 'Locked member');
    const a = video(20, 10, secondTrack), b = video(60);
    select([a, b]);
    controller.setTrackLocked(secondTrack, true);
    const revision = controller.getHistoryRevision();
    begin(b);
    store.getState().updateDrag(at(8));
    expect(store.getState().isGestureFrameStaged()).toBe(false);
    expect(starts([a, b])).toEqual([20, 60]);
    store.getState().endDrag();
    expect(controller.getHistoryRevision()).toBe(revision);
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
  });

  it('keeps the captured participants even if selection changes during the drag, and Escape restores all', () => {
    const a = video(20), b = video(60), c = video(120);
    select([a, b]);
    const revision = controller.getHistoryRevision();
    begin(b);
    store.getState().updateDrag(at(8));
    select([b, c]);
    store.getState().updateDrag(at(16));
    expect(starts([a, b, c])).toEqual([36, 76, 120]);
    store.getState().cancelDrag();
    expect(starts([a, b, c])).toEqual([20, 60, 120]);
    expect(controller.getHistoryRevision()).toBe(revision);
  });

  it('keeps a concurrent non-geometry edit on a participant when the group commits and undoes', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    begin(b);
    store.getState().updateDrag(at(8));
    const edited = structuredClone(controller.getProject());
    edited.timeline.clips.find(candidate => candidate.id === a)!.opacity = 0.25;
    controller.adoptProject(edited, 'Peer edit');
    const revision = controller.getHistoryRevision();
    store.getState().updateDrag(at(14));
    store.getState().endDrag();
    expect(starts([a, b])).toEqual([34, 74]);
    expect(clip(a).opacity).toBe(0.25);
    expect(controller.getHistoryRevision()).toBe(revision + 1);
    controller.undo();
    expect(starts([a, b])).toEqual([20, 60]);
    expect(clip(a).opacity).toBe(0.25);
  });

  it('does not reapply the group over a companion deleted during its preview', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    begin(b);
    store.getState().updateDrag(at(8));
    controller.removeClip(a);
    const revision = controller.getHistoryRevision();
    store.getState().endDrag();
    expect(controller.getClips().map(candidate => candidate.id)).toEqual([b]);
    expect(clip(b).startFrame).toBe(60);
    expect(controller.getHistoryRevision()).toBe(revision);
  });

  it('does not apply a preview inverse to a replacement document which reuses the clip IDs', () => {
    const a = video(20), b = video(60);
    select([a, b]);
    begin(b);
    store.getState().updateDrag(at(8));
    const replacement = structuredClone(controller.getProject());
    replacement.timeline.clips.find(candidate => candidate.id === a)!.startFrame = 300;
    replacement.timeline.clips.find(candidate => candidate.id === b)!.startFrame = 400;
    controller.loadProject(replacement);
    const revision = controller.getHistoryRevision();
    store.getState().endDrag();
    expect(starts([a, b])).toEqual([300, 400]);
    expect(controller.getHistoryRevision()).toBe(revision);
    expect(controller.canUndo()).toBe(false);
  });

  it('keeps a lone linked pair on its original move path', () => {
    const v = video(20);
    const a = controller.addClip({ assetId: 'group-audio', trackId: 'a1', startFrame: 10, durationFrames: 20 });
    controller.linkClips([v, a]);
    select([v]);
    const revision = controller.getHistoryRevision();
    begin(v);
    expect(store.getState().drag.horizontalGroup).toBeUndefined();
    store.getState().updateDrag(at(8));
    store.getState().endDrag();
    expect(starts([v, a])).toEqual([28, 18]);
    expect(controller.getHistoryRevision()).toBe(revision + 1);
    expect(store.getState().consumeCompletedHorizontalGroupClick()).toBe(false);
  });
});

describe('common group move math', () => {
  function member(id: string, startFrame: number, durationFrames: number): HorizontalMoveMember {
    return { id, trackId: 'v1', startFrame, durationFrames };
  }
  it('bounds every start and end, rejects malformed spans and duplicate participants', () => {
    const members = [member('a', 20, 10), member('b', MAX_FRAME - 15, 10)];
    expect(horizontalGroupMoveDelta(members, -100)).toBe(-20);
    expect(horizontalGroupMoveDelta(members, 100)).toBe(5);
    expect(horizontalGroupMoveDelta(members, NaN)).toBeNull();
    expect(horizontalGroupMoveDelta([members[0]!, member('bad', 10.5, 5)], 2)).toBeNull();
    expect(horizontalGroupMoveDelta([members[0]!, member('bad', MAX_FRAME, 5)], 2)).toBeNull();
    expect(horizontalGroupMoveDelta([members[0]!, members[0]!], 2)).toBeNull();
  });

  it('selects the same bounded nearest external edge regardless of target order', () => {
    const members = [member('a', 20, 10), member('b', 60, 10)];
    expect(horizontalGroupMoveDelta(members, 4, [35, 33], 5)).toBe(3);
    expect(horizontalGroupMoveDelta(members, 4, [33, 35], 5)).toBe(3);
    expect(horizontalGroupMoveDelta(members, -100, [2], 5)).toBe(-20);
  });
});
