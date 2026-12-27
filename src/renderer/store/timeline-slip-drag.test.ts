/**
 * Slip gestures keep source-window plans out of the authored project and
 * publish exactly one edit on release (upstream #301).
 */
import { describe, expect, it } from 'vitest';
import { useTimelineStore as store } from './timeline';

function seed() {
  const state = store.getState();
  state.resetProject();
  state.setZoom(4);
  const { controller } = state;
  controller.addMedia({
    id: 'slip-asset', path: '/test/av.mp4', filename: 'av.mp4', type: 'video',
    duration: 300, fps: 60, audioCodec: 'aac', fileSize: 1,
    addedAt: '2026-12-27T00:00:00Z',
  });
  const videoId = controller.addClip({
    assetId: 'slip-asset', trackId: 'v1', startFrame: 100, durationFrames: 100,
  });
  const audio = controller.getClips().find(c => c.type === 'audio')!;
  controller.trimClip(videoId, 30, 130);
  return { state, controller, videoId, audio };
}

function windows(videoId: string, audioId: string, delta: number) {
  return {
    status: 'ready', deltaFrames: delta,
    windows: [videoId, audioId].map(clipId => ({
      clipId, inPoint: 30 - delta, outPoint: 130 - delta,
    })),
  };
}

function currentPlan() {
  return store.getState().drag.slip?.plan;
}

describe('timeline slip gesture', () => {
  it('plans linked source windows without mutating or notifying the controller; release commits once', () => {
    const { state, controller, videoId, audio } = seed();
    const before = controller.getProject();
    const entry = controller.getUndoEntryId();
    const history = controller.getHistorySnapshot();
    const notifications: string[] = [];
    const stop = controller.subscribe((_project, kind) => notifications.push(kind));
    try {
      state.togglePlayback();
      state.startDrag('slip', videoId, 200, 100);
      expect(store.getState().isPlaying).toBe(false);
      expect(store.getState().drag.mode).toBe('slip');
      state.updateDrag(240);
      expect(currentPlan()).toEqual(windows(videoId, audio.id, 10));
      state.updateDrag(280);
      expect(currentPlan()).toEqual(windows(videoId, audio.id, 20));
      expect(controller.getProject()).toBe(before);
      expect(controller.getUndoEntryId()).toBe(entry);
      expect(controller.getHistorySnapshot()).toEqual(history);
      expect(state.isGestureFrameStaged()).toBe(false);
      expect(notifications).toEqual([]);

      // Mouse-up lands after the last requestAnimationFrame. Use the actual
      // release X rather than the stale preview position.
      state.endDrag(252);
      expect(store.getState().drag.mode).toBe('none');
      expect(currentPlan()).toBeUndefined();
      expect(controller.getClips()).toEqual(before.timeline.clips.map(c => ({
        ...c, inPoint: 17, outPoint: 117,
      })));
      expect(controller.getHistorySnapshot()).toHaveLength(history.length + 1);
      expect(notifications).toEqual(['edit']);
    } finally { stop(); }
    const after = controller.getClips();
    expect(controller.undo()).toBe(true);
    expect(controller.getUndoEntryId()).toBe(entry);
    expect(controller.getClips()).toEqual(before.timeline.clips);
    expect(controller.redo()).toBe(true);
    expect(controller.getClips()).toEqual(after);
  });

  it('discards a previous ready plan when the pointer returns to zero or becomes invalid', () => {
    const { state, controller, videoId } = seed();
    const before = controller.getProject();
    const entry = controller.getUndoEntryId();
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    expect(currentPlan()?.status).toBe('ready');
    state.updateDrag(200);
    expect(currentPlan()).toEqual({ status: 'noop', reason: 'zero-delta', deltaFrames: 0 });
    state.endDrag();
    expect(controller.getProject()).toBe(before);
    expect(controller.getUndoEntryId()).toBe(entry);
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    state.updateDrag(Infinity);
    expect(currentPlan()?.status).toBe('refused');
    state.endDrag(Infinity);
    expect(store.getState().slipRefusal?.reason).toBe('invalid-delta');
    expect(controller.getProject()).toBe(before);
    expect(controller.getUndoEntryId()).toBe(entry);
  });

  it('uses the gesture-start zoom, signed half-frame rounding and no timeline snapping', () => {
    const { state, controller, videoId, audio } = seed();
    if (!store.getState().snapEnabled) state.toggleSnap();
    controller.setPlayhead(100);
    state.startDrag('slip', videoId, 200, 100);
    state.setZoom(8);
    state.updateDrag(198);
    expect(currentPlan()).toEqual(windows(videoId, audio.id, -1));
    state.endDrag();
    expect(controller.getClips().map(c => [c.inPoint, c.outPoint, c.startFrame]))
      .toEqual([[31, 131, 100], [31, 131, 100]]);
  });

  it('clamps against source headroom and does not create a history entry at the limit', () => {
    const { state, controller, videoId, audio } = seed();
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(800);
    expect(currentPlan()).toEqual(windows(videoId, audio.id, 30));
    state.endDrag();
    const before = controller.getProject();
    const entry = controller.getUndoEntryId();
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    expect(currentPlan()).toEqual({ status: 'noop', reason: 'source-limit', deltaFrames: 0 });
    state.endDrag();
    expect(controller.getProject()).toBe(before);
    expect(controller.getUndoEntryId()).toBe(entry);
  });

  it('refuses linked locks before starting or pausing, while explicit single-half slip is independent', () => {
    const { state, controller, videoId, audio } = seed();
    controller.setTrackLocked(audio.trackId, true);
    const before = controller.getProject();
    state.togglePlayback();
    state.startDrag('slip', videoId, 200, 100);
    expect(store.getState().drag.mode).toBe('none');
    expect(store.getState().isPlaying).toBe(true);
    expect(store.getState().slipRefusal).toEqual({
      status: 'refused', reason: 'track-locked', clipId: audio.id,
    });
    state.updateDrag(240);
    state.endDrag(240);
    expect(controller.getProject()).toBe(before);
    state.startDrag('slip', videoId, 200, 100, false, true);
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().slipRefusal).toBeNull();
    state.updateDrag(240);
    expect(currentPlan()).toEqual({
      status: 'ready', deltaFrames: 10,
      windows: [{ clipId: videoId, inPoint: 20, outPoint: 120 }],
    });
    state.endDrag();
    expect(controller.getClips().find(c => c.id === audio.id))
      .toEqual(before.timeline.clips.find(c => c.id === audio.id));
    expect(controller.getClips().find(c => c.id === videoId)?.inPoint).toBe(20);
  });

  it('cancel and switching to pointer leave the project and history untouched', () => {
    const { state, controller, videoId } = seed();
    state.setToolMode('trim');
    const before = controller.getProject();
    const entry = controller.getUndoEntryId();
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    state.cancelDrag();
    state.endDrag(260);
    expect(store.getState().drag.mode).toBe('none');
    expect(controller.getProject()).toBe(before);
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    state.setToolMode('pointer');
    state.endDrag(260);
    expect(store.getState().toolMode).toBe('pointer');
    expect(store.getState().drag.mode).toBe('none');
    expect(controller.getProject()).toBe(before);
    expect(controller.getUndoEntryId()).toBe(entry);
  });

  it('tool switches also cancel a staged move or edge trim without committing it', () => {
    const { state, controller, videoId } = seed();
    for (const mode of ['move', 'trim-left'] as const) {
      state.setToolMode('pointer');
      const before = controller.getProject();
      const undo = controller.getUndoEntryId();
      state.startDrag(mode, videoId, 200, 100);
      state.updateDrag(240);
      state.setToolMode('trim');
      expect(store.getState().drag.mode).toBe('none');
      state.endDrag(280);
      // Existing cancelDrag restores the authored timeline; its timestamp
      // can advance while unwinding a staged ordinary move/trim.
      expect({ ...controller.getProject(), updatedAt: before.updatedAt }).toEqual(before);
      expect(controller.getUndoEntryId()).toBe(undo);
    }
  });

  it('cancels on an authored controller edit and does not consume that edit on release', () => {
    const { state, controller, videoId } = seed();
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    const edited = structuredClone(controller.getProject());
    edited.timeline.clips = edited.timeline.clips.map(c => c.id === videoId ? { ...c, opacity: 0.25 } : c);
    controller.adoptProject(edited, 'AI edit');
    const after = controller.getProject();
    const entry = controller.getUndoEntryId();
    expect(store.getState().drag.mode).toBe('none');
    state.updateDrag(280);
    state.endDrag(280);
    expect(controller.getProject()).toBe(after);
    expect(controller.getUndoEntryId()).toBe(entry);
    expect(controller.getClips().find(c => c.id === videoId)?.opacity).toBe(0.25);
    expect(controller.getClips().find(c => c.id === videoId)?.inPoint).toBe(30);
  });

  it('cancels silent project adoption with reused clip IDs, both on sync and before an unsynced release', () => {
    const { state, controller, videoId } = seed();
    for (const sync of [true, false]) {
      state.startDrag('slip', videoId, 200, 100);
      state.updateDrag(240);
      controller.setProjectSilent(structuredClone(controller.getProject()));
      const after = controller.getProject();
      const entry = controller.getUndoEntryId();
      if (sync) {
        state.syncFromController();
        expect(store.getState().drag.mode).toBe('none');
      }
      state.endDrag(280);
      expect(store.getState().drag.mode).toBe('none');
      expect(controller.getProject()).toBe(after);
      expect(controller.getUndoEntryId()).toBe(entry);
      state.syncFromController();
    }
  });

  it('does not carry a gesture across an explicit history/document boundary', () => {
    const { state, controller, videoId } = seed();
    for (const sync of [true, false]) {
      state.startDrag('slip', videoId, 200, 100);
      state.updateDrag(240);
      const before = controller.getProject();
      controller.forgetHistory();
      if (sync) {
        state.syncFromController();
        expect(store.getState().drag.mode).toBe('none');
      }
      state.endDrag(280);
      expect(store.getState().drag.mode).toBe('none');
      expect(controller.getProject()).toBe(before);
      expect(controller.canUndo()).toBe(false);
    }
  });

  it('aborts on loading the same project again and on reset', () => {
    const { state, controller, videoId } = seed();
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    state.loadProject(controller.getProject());
    expect(store.getState().drag.mode).toBe('none');
    state.endDrag(280);
    expect(controller.getClips().find(c => c.id === videoId)?.inPoint).toBe(30);
    expect(controller.canUndo()).toBe(false);
    state.startDrag('slip', videoId, 200, 100);
    state.updateDrag(240);
    state.resetProject();
    const after = controller.getProject();
    state.endDrag(280);
    expect(controller.getProject()).toBe(after);
    expect(controller.canUndo()).toBe(false);
  });

  it('plans and commits only in an open nest through plain playhead ticks, and cancels on scope navigation', () => {
    const { state, controller, videoId, audio } = seed();
    const receipt = controller.nestClips([videoId], { name: 'Take' });
    expect(state.openCompoundClip(receipt.compoundClipId)).toBe(true);
    const rootClips = controller.getProject().timeline.clips;
    state.startDrag('slip', videoId, 200, 0);
    state.updateDrag(240);
    state.setPlayhead(45, null);
    state.setPlayhead(20);
    expect(currentPlan()).toEqual(windows(videoId, audio.id, 10));
    state.endDrag();
    expect(controller.getProject().timeline.clips).toBe(rootClips);
    expect(controller.getProject().timeline.playheadFrame).toBe(45);
    expect(controller.getPlayhead()).toBe(20);
    expect(controller.getClips().map(c => c.inPoint)).toEqual([20, 20]);
    state.startDrag('slip', videoId, 200, 0);
    state.updateDrag(240);
    expect(state.navigateScopeUp()).toBe(true);
    const after = controller.getProject();
    expect(store.getState().drag.mode).toBe('none');
    state.endDrag(280);
    expect(controller.getProject()).toBe(after);
    expect(controller.getProject().timeline.clips).toBe(rootClips);
  });
});
