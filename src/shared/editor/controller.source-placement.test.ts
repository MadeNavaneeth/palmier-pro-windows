/**
 * Regression coverage for source-window placement — the three-point
 * editing primitive (roadmap R1; upstream resolvePlacement's `source`).
 *
 * source [startSec, endSec] is mutually exclusive with durationFrames, is
 * clamped to the asset, and bakes the clip's In/Out so export and preview
 * address the same span through the shared #68 mapping.
 */

import { describe, it, expect } from 'vitest';
import { EditorController } from './controller';
// Statically, not `await import(...)` inside the test body. The executor's
// module graph costs 0.7s alone and 6-12s on a loaded runner, and the other 46
// test files that use ToolExecutor all pay it at collection time, where no test
// is timed. Loading it inside a test charged that cost to this one test's 5s
// budget, which is why only the last case here ever timed out.
import { ToolExecutor } from '../../main/ai/executor';

function controllerWithMedia() {
  const ctrl = new EditorController();
  ctrl.addMedia({
    id: 'asset-video',
    path: '/test/v.mp4',
    filename: 'v.mp4',
    type: 'video',
    duration: 900, // 30s at 30fps
    fileSize: 1,
    addedAt: new Date().toISOString(),
  });
  return ctrl;
}

describe('source-window placement (three-point editing)', () => {
  it('bakes the source window into In/Out with timeline duration preserved', () => {
    const ctrl = controllerWithMedia();
    const { clipIds } = ctrl.placeClipWithMode({
      assetId: 'asset-video',
      trackId: 'v1',
      mode: 'overwrite',
      startFrame: 45,
      source: [2, 5],
    })!;

    const clip = ctrl.getClips().find((c) => c.id === clipIds[0])!;
    expect(clip.inPoint).toBe(60); // 2s at 30fps
    expect(clip.durationFrames).toBe(90); // [2s, 5s) = 3s
    expect(clip.outPoint).toBe(150);
    expect(clip.startFrame).toBe(45);
  });

  it('append retains explicit source In/Out for linked video and audio, while default append starts at zero', () => {
    const ctrl = controllerWithMedia();
    ctrl.addMedia({
      id: 'asset-av', path: '/test/av.mov', filename: 'av.mov', type: 'video',
      duration: 300, fps: 60, audioCodec: 'aac', channels: 2, sampleRate: 48000,
      fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
    });
    ctrl.addMedia({
      id: 'asset-audio', path: '/test/a.wav', filename: 'a.wav', type: 'audio',
      duration: 300, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
    });
    ctrl.addClip({ assetId: 'asset-av', trackId: 'v1', startFrame: 80, durationFrames: 20 });
    const before = ctrl.getHistoryRevision();
    const marked = ctrl.placeClipWithMode({
      assetId: 'asset-av', trackId: 'v1', mode: 'append', startFrame: 5, source: [2,3],
    })!;
    const pair = marked.clipIds.map(id => ctrl.getClips().find(clip => clip.id === id)!);
    expect(pair.map(c => c.type)).toEqual(['video','audio']);
    expect(pair[0]!.linkGroupId).toBeTruthy();
    expect(pair[1]!.linkGroupId).toBe(pair[0]!.linkGroupId);
    for (const clip of pair) expect([clip.startFrame, clip.inPoint, clip.outPoint, clip.durationFrames])
      .toEqual([100,60,90,30]);
    expect(ctrl.getHistoryRevision()).toBe(before + 1);
    const unmarked = ctrl.placeClipWithMode({
      assetId: 'asset-av', trackId: 'v1', mode: 'append', durationFrames: 15,
    })!;
    for (const id of unmarked.clipIds) {
      const clip = ctrl.getClips().find(c => c.id === id)!;
      expect([clip.startFrame, clip.inPoint, clip.outPoint, clip.durationFrames])
        .toEqual([130,0,15,15]);
    }
    ctrl.addClip({ assetId:'asset-audio', trackId:'a1', startFrame:200, durationFrames:30 });
    const audio = ctrl.placeClipWithMode({
      assetId:'asset-audio', trackId:'a1', mode:'append', source:[1.5,2.5],
    })!;
    const clip = ctrl.getClips().find(c => c.id === audio.clipIds[0])!;
    expect(audio.clipIds).toHaveLength(1);
    expect([clip.startFrame, clip.inPoint, clip.outPoint, clip.durationFrames])
      .toEqual([230,45,75,30]);
  });

  it('insert mode pushes later clips by only the trimmed span', () => {
    const ctrl = controllerWithMedia();
    ctrl.addClip({
      assetId: 'asset-video', trackId: 'v1', startFrame: 200, durationFrames: 50,
    });

    ctrl.placeClipWithMode({
      assetId: 'asset-video', trackId: 'v1', mode: 'insert',
      startFrame: 100, source: [10, 12],
    });
    const follower = ctrl.getClips().sort((a, b) => a.startFrame - b.startFrame)[1];
    expect(follower.startFrame).toBe(260); // pushed by 60 frames (2s)
  });

  it('clamps an end past the asset and refuses a window past its start', () => {
    const ctrl = controllerWithMedia();
    const ok = ctrl.placeClipWithMode({
      assetId: 'asset-video', trackId: 'v1', mode: 'overwrite',
      startFrame: 0, source: [29, 999],
    })!;
    const clip = ctrl.getClips().find((c) => c.id === ok.clipIds[0])!;
    expect(clip.durationFrames).toBe(30); // clamped to the last second

    expect(() => ctrl.placeClipWithMode({
      assetId: 'asset-video', trackId: 'v1', mode: 'overwrite', source: [31, 33],
    })).toThrow(/past the end/i);
  });

  it('refuses source together with durationFrames and inverted windows', () => {
    const ctrl = controllerWithMedia();
    expect(() => ctrl.placeClipWithMode({
      assetId: 'asset-video', trackId: 'v1', source: [0, 1], durationFrames: 10,
    })).toThrow(/not both/i);
    expect(() => ctrl.placeClipWithMode({
      assetId: 'asset-video', trackId: 'v1', source: [5, 5],
    })).toThrow(/start < end/i);
  });

  it('agent add_clip accepts source and reports placed ids', async () => {
    const ctrl = controllerWithMedia();
    const executor = new ToolExecutor(ctrl);
    const result = await executor.execute('add_clip', {
      assetId: 'asset-video',
      trackId: 'v1',
      startFrame: 10,
      source: [1, 4],
    });
    expect(result.success).toBe(true);
    const clipId = (result.data as { clipIds: string[] }).clipIds[0];
    const clip = ctrl.getClips().find((c) => c.id === clipId)!;
    expect(clip.inPoint).toBe(30);
    expect(clip.durationFrames).toBe(90);
  });
});
