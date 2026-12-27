/**
 * Regression coverage for manual clip link management (upstream PR #462).
 *
 * The gating contract is upstream's: linking needs at least two clips, at
 * least two distinct media types, and must not be a no-op on a set that is
 * already one group; unlinking refuses when nothing resolved is linked. Both
 * operations expand requests to whole existing groups first, so linking two
 * half-groups merges them and unlinking one partner frees both.
 */

import { describe, it, expect } from 'vitest';
import { AddTrackCommand } from './commands';
import { EditorController } from './controller';

function controllerWithMaterial() {
  const ctrl = new EditorController();
  // No audioCodec: placement must not auto-create a linked audio partner, so
  // these clips start unlinked and manual linking is exercised cleanly.
  ctrl.addMedia({
    id: 'asset-video',
    path: '/test/video.mp4',
    filename: 'video.mp4',
    type: 'video',
    duration: 10_000,
    fileSize: 1,
    addedAt: new Date().toISOString(),
  });
  ctrl.addMedia({
    id: 'asset-music',
    path: '/test/music.mp3',
    filename: 'music.mp3',
    type: 'audio',
    duration: 10_000,
    fileSize: 1,
    addedAt: new Date().toISOString(),
  });
  return ctrl;
}

describe('EditorController.linkClips (#462)', () => {
  it('links a video clip and an audio clip under one new group', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const audioId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });

    const { linkedClipIds } = ctrl.linkClips([videoId, audioId]);
    expect(linkedClipIds.sort()).toEqual([audioId, videoId].sort());

    const groupId = ctrl.getClips().find((c) => c.id === videoId)?.linkGroupId;
    expect(groupId).toBeDefined();
    expect(ctrl.getClips().find((c) => c.id === audioId)?.linkGroupId).toBe(groupId);
  });

  it('merges two existing groups into one', () => {
    const ctrl = controllerWithMaterial();
    const v1 = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const a1 = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });
    const v2 = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 500 });
    const a2 = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 500 });
    ctrl.linkClips([v1, a1]);
    ctrl.linkClips([v2, a2]);

    ctrl.linkClips([a1, v2]);
    const groupId = ctrl.getClips().find((c) => c.id === a1)?.linkGroupId;
    for (const id of [v1, a1, v2, a2]) {
      expect(ctrl.getClips().find((c) => c.id === id)?.linkGroupId).toBe(groupId);
    }
  });

  it('refuses the exact upstream refusal cases', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const audioId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });

    // Same media type only.
    const v2 = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 500 });
    expect(() => ctrl.linkClips([videoId, v2])).toThrow(
      /at least two clips of different media types/i,
    );

    // Already one group.
    ctrl.linkClips([videoId, audioId]);
    expect(() => ctrl.linkClips([videoId, audioId])).toThrow(/already one link group/i);

    // Unknown id.
    expect(() => ctrl.linkClips(['ghost'])).toThrow(/clip not found/i);
  });

  it('is one undoable step that restores prior groups exactly', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const audioId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });

    ctrl.linkClips([videoId, audioId]);
    ctrl.undo();
    expect(ctrl.getClips().find((c) => c.id === videoId)?.linkGroupId).toBeUndefined();
    expect(ctrl.getClips().find((c) => c.id === audioId)?.linkGroupId).toBeUndefined();
    ctrl.redo();
    const groupId = ctrl.getClips().find((c) => c.id === videoId)?.linkGroupId;
    expect(ctrl.getClips().find((c) => c.id === audioId)?.linkGroupId).toBe(groupId);
  });

  it('keeps linked selection semantics working after a manual link', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const audioId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });
    ctrl.linkClips([videoId, audioId]);

    // The expansion helper drives every mutating op; it must see the group.
    expect(new Set(ctrl.expandLinkedClipIds([videoId]))).toEqual(
      new Set([videoId, audioId]),
    );
  });

  it('merges an auto-created placement group with a manual link', () => {
    // A video asset WITH embedded audio auto-links its picture to a new audio
    // clip on placement. Manually linking that group to another clip must
    // absorb the whole existing group, not just the requested clip.
    const ctrl = controllerWithMaterial();
    ctrl.addMedia({
      id: 'asset-av',
      path: '/test/av.mp4',
      filename: 'av.mp4',
      type: 'video',
      duration: 10_000,
      fileSize: 1,
      audioCodec: 'aac',
      addedAt: new Date().toISOString(),
    });
    ctrl.placeMediaAssets(['asset-av'], 'v1', 0);
    const avVideoId = ctrl.getClips().find((c) => c.type === 'video')!.id;
    expect(ctrl.expandLinkedClipIds([avVideoId])).toHaveLength(2); // auto pair

    const musicId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 500 });
    ctrl.linkClips([avVideoId, musicId]);

    const groupId = ctrl.getClips().find((c) => c.id === avVideoId)?.linkGroupId;
    for (const clip of ctrl.getClips()) {
      expect(clip.linkGroupId).toBe(groupId);
    }
  });
});

describe('EditorController.unlinkClips (#462)', () => {
  it('clears the group from the whole expanded set', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const audioId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });
    ctrl.linkClips([videoId, audioId]);

    // Requesting one partner frees both.
    const { unlinkedClipIds } = ctrl.unlinkClips([videoId]);
    expect(unlinkedClipIds.sort()).toEqual([audioId, videoId].sort());
    for (const id of [videoId, audioId]) {
      expect(ctrl.getClips().find((c) => c.id === id)?.linkGroupId).toBeUndefined();
    }
  });

  it('refuses when none of the provided clips is linked', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    expect(() => ctrl.unlinkClips([videoId])).toThrow(/none of the provided clips is linked/i);
  });

  it('is one undoable step', () => {
    const ctrl = controllerWithMaterial();
    const videoId = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0 });
    const audioId = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 0 });
    ctrl.linkClips([videoId, audioId]);
    const groupId = ctrl.getClips().find((c) => c.id === videoId)?.linkGroupId;

    ctrl.unlinkClips([videoId]);
    ctrl.undo();
    expect(ctrl.getClips().find((c) => c.id === videoId)?.linkGroupId).toBe(groupId);
    expect(ctrl.getClips().find((c) => c.id === audioId)?.linkGroupId).toBe(groupId);
  });
});

describe('overwriteClearSpan scoped spans', () => {
  it('uses each scoped track its own span', () => {
    const ctrl = controllerWithMaterial();
    const b = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 30, durationFrames: 30 });
    const p = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 10, durationFrames: 30 });
    ctrl.linkClips([b, p]);
    const a = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 20, durationFrames: 10 });
    const ind = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 45, durationFrames: 10 });

    const result = ctrl.overwriteClearSpan(
      { start: 20, end: 59 },
      [b, p],
      new Map([
        ['v1', [{ start: 20, end: 59 }]],
        ['a1', [{ start: 0, end: 40 }]],
      ]),
    );

    expect(result).not.toBeNull();
    expect(ctrl.getClips().find((c) => c.id === a)).toBeUndefined();
    const indAfter = ctrl.getClips().find((c) => c.id === ind)!;
    expect(indAfter.startFrame).toBe(45);
    expect(indAfter.durationFrames).toBe(10);
  });

  it('expands scoped clearing through linked partners until complete', () => {
    const ctrl = controllerWithMaterial();
    ctrl.execute(new AddTrackCommand({
      id: 'v2', name: 'Video 2', type: 'video', locked: false, visible: true, syncLocked: true, order: 2,
    }));
    const b = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 30, durationFrames: 30 });
    const a = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 20, durationFrames: 2 });
    const a1 = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 20, durationFrames: 2 });
    ctrl.linkClips([a, a1]);
    const c = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 23, durationFrames: 2 });
    const c1 = ctrl.addClip({ assetId: 'asset-video', trackId: 'v2', startFrame: 23, durationFrames: 2 });
    ctrl.linkClips([c, c1]);

    const result = ctrl.overwriteClearSpan(
      { start: 20, end: 59 },
      [b],
      new Map([['v1', [{ start: 20, end: 59 }]]]),
    );

    expect(result).not.toBeNull();
    for (const id of [a, a1, c, c1]) {
      expect(ctrl.getClips().find((clip) => clip.id === id)).toBeUndefined();
    }
    expect(ctrl.getClips().find((clip) => clip.id === b)).toBeDefined();
  });
  it('accumulates inherited spans from two covered groups on one track', () => {
    const ctrl = controllerWithMaterial();
    ctrl.execute(new AddTrackCommand({
      id: 'v2', name: 'Video 2', type: 'video', locked: false, visible: true, syncLocked: true, order: 2,
    }));
    ctrl.execute(new AddTrackCommand({
      id: 'a2', name: 'Audio 2', type: 'audio', locked: false, visible: true, syncLocked: true, order: 3,
    }));
    const b = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 30, durationFrames: 30 });
    const p = ctrl.addClip({ assetId: 'asset-video', trackId: 'v2', startFrame: 10, durationFrames: 30 });
    const r = ctrl.addClip({ assetId: 'asset-music', trackId: 'a2', startFrame: 30, durationFrames: 30 });
    ctrl.linkClips([b, p, r]);
    const a = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 20, durationFrames: 2 });
    const a1 = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 20, durationFrames: 2 });
    ctrl.linkClips([a, a1]);
    const c = ctrl.addClip({ assetId: 'asset-video', trackId: 'v2', startFrame: 5, durationFrames: 2 });
    const c1 = ctrl.addClip({ assetId: 'asset-music', trackId: 'a1', startFrame: 5, durationFrames: 2 });
    ctrl.linkClips([c, c1]);

    const result = ctrl.overwriteClearSpan(
      { start: 20, end: 59 },
      [b, p, r],
      new Map([
        ['v1', [{ start: 20, end: 59 }]],
        ['v2', [{ start: 0, end: 39 }]],
        ['a2', [{ start: 20, end: 59 }]],
      ]),
    );

    expect(result).not.toBeNull();
    for (const id of [a, a1, c, c1]) {
      expect(ctrl.getClips().find((clip) => clip.id === id)).toBeUndefined();
    }
  });
  it('sorts accumulated per-track ranges before clearing', () => {
    const ctrl = controllerWithMaterial();
    const b = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 60, durationFrames: 10 });
    const a = ctrl.addClip({ assetId: 'asset-video', trackId: 'v1', startFrame: 0, durationFrames: 50 });

    const result = ctrl.overwriteClearSpan(
      { start: 0, end: 50 },
      [b],
      new Map([['v1', [{ start: 30, end: 40 }, { start: 10, end: 20 }]]]),
    );

    expect(result).not.toBeNull();
    // b was protected; all other clips are the three surviving pieces of a.
    // Their ranges are unchanged, but only the first keeps a's original ID.
    const fragments = ctrl.getClips().filter((clip) => clip.id !== b);
    expect(fragments.map((clip) => [clip.startFrame, clip.startFrame + clip.durationFrames]))
      .toEqual([[0, 10], [20, 30], [40, 50]]);
    expect(fragments[0]?.id).toBe(a);
    expect(new Set(fragments.map((clip) => clip.id)).size).toBe(3);
    expect(result).toEqual({ removedClipIds: [], trimmedClipIds: [a] });
  });
});
