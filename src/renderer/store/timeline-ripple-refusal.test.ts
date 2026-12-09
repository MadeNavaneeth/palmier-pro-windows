/**
 * A refused ripple gesture must tell the user why, through the same amber
 * app-level notice an undo refusal uses. The store holds the controller's
 * own sentence verbatim and DroppedSyncNotice renders that state verbatim,
 * so pinning the record here pins the notice text — the same derivation the
 * dropped-sync suite uses for its notice (a zustand-driven component renders
 * its initial state to static markup, so markup assertions would test the
 * renderer harness, not the wiring).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTimelineStore } from './timeline';
import { useProjectStore } from './project';

function freshStore() {
  const store = useTimelineStore;
  store.getState().resetProject();
  useProjectStore.setState({ droppedSync: null, undoRefusal: null });
  return { store, controller: store.getState().controller };
}

function seedClip(controller: ReturnType<typeof useTimelineStore.getState>['controller']): string {
  controller.addMedia({
    id: 'refusal-asset',
    path: '/test/clip.mp4',
    filename: 'clip.mp4',
    type: 'video',
    duration: 1000,
    fileSize: 1,
    addedAt: new Date().toISOString(),
  });
  return controller.addClip({
    assetId: 'refusal-asset',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 100,
  });
}


beforeEach(() => {
  freshStore();
});

afterEach(() => {
  useTimelineStore.getState().resetProject();
  useProjectStore.setState({ droppedSync: null, undoRefusal: null });
});

describe('ripple refusal notice record', () => {
  it('shows the controller reason for a locked-track clip delete, and clears on dismiss', () => {
    const { store, controller } = freshStore();
    const clipId = seedClip(controller);
    controller.setTrackLocked('v1', true);
    store.getState().selectClip(clipId, true);

    store.getState().rippleDelete();

    const refusal = store.getState().rippleRefusal;
    expect(refusal).toContain('locked');
    expect(refusal).toContain('Video 1');
    expect(controller.getLastRippleRefusal()?.code).toBe('track-locked');
    // Nothing was deleted, and the selection survives for the retry.
    expect(controller.getClips()).toHaveLength(1);
    expect([...store.getState().selectedClipIds]).toEqual([clipId]);

    // Verbatim: the record is exactly the sentence the notice displays.
    expect(refusal).toBe(controller.getLastRippleRefusal()?.message);

    store.getState().clearRippleRefusal();
    expect(store.getState().rippleRefusal).toBeNull();
  });

  it('clears the notice when the retry succeeds after unlocking', () => {
    const { store, controller } = freshStore();
    const clipId = seedClip(controller);
    controller.setTrackLocked('v1', true);
    store.getState().selectClip(clipId, true);
    store.getState().rippleDelete();
    expect(store.getState().rippleRefusal).not.toBeNull();

    controller.setTrackLocked('v1', false);
    store.getState().rippleDelete();

    expect(store.getState().rippleRefusal).toBeNull();
    expect(controller.getClips()).toHaveLength(0);
    expect(store.getState().selectedClipIds.size).toBe(0);
  });

  it('shows the gap reason when the selected gap turns out to be occupied', () => {
    const { store, controller } = freshStore();
    seedClip(controller);
    controller.addClip({ assetId: 'refusal-asset', trackId: 'v1', startFrame: 150, durationFrames: 50 });
    store.setState({ selectedGap: { trackId: 'v1', startFrame: 50, endFrame: 160 } });

    store.getState().rippleDelete();

    expect(store.getState().rippleRefusal).toContain('not empty');
    expect(controller.getLastRippleRefusal()?.code).toBe('range-occupied');
  });
});

describe('extractMarkedRange refusal surfaces in the amber notice', () => {
  it('names the locked sync-locked track in the ripple path', () => {
    const { store, controller } = freshStore();
    seedClip(controller);
    controller.setTrackLocked('a1', true);
    controller.setInFrame(40);
    controller.setOutFrame(60);

    store.getState().extractMarkedRange();

    expect(controller.getLastRippleRefusal()?.code).toBe('track-locked');
    expect(store.getState().rippleRefusal).toContain('Audio 1');
    // The marked range was not extracted: the clip is intact.
    expect(controller.getClips()).toHaveLength(1);
  });
});