/**
 * set_clip_motion semantics (keyframes v1): sanitize-on-set, clear via empty
 * points, per-axis independence, and non-visual refusal.
 */
import { describe, it, expect } from 'vitest';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';

function harness() {
  const editor = new EditorController();
  editor.addMedia({
    id: 'v', path: 'X:/v.mp4', filename: 'v.mp4', type: 'video',
    duration: 60, width: 1920, height: 1080, fileSize: 1,
    addedAt: new Date().toISOString(),
  });
  const videoId = editor.addClip({ assetId: 'v', trackId: 'v1', startFrame: 0, durationFrames: 90 });
  return { editor, executor: new ToolExecutor(editor), videoId };
}

describe('set_clip_motion (keyframes v1)', () => {
  it('sets a sanitized track per axis without touching the other', async () => {
    const { editor, executor, videoId } = harness();

    await executor.execute('set_clip_motion', {
      clipId: videoId, axis: 'x',
      points: [{ frame: 30, value: 400 }, { frame: 10, value: 100 }, { frame: 30, value: 350 }],
    });

    const clip = editor.getClips().find((c) => c.id === videoId)!;
    await executor.execute('set_clip_motion', { clipId: videoId, axis: 'x', points: [{ frame: 30, value: 400 }, { frame: 10, value: 100 }, { frame: 30, value: 350 }] });
    expect(clip.motionX).toEqual([
      { frame: 10, value: 100 },
      { frame: 30, value: 350 },
    ]);
    expect(clip.motionY).toBeUndefined();
  });

  it('clears an axis with an empty points array', async () => {
    const { editor, executor, videoId } = harness();
    await executor.execute('set_clip_motion', {
      clipId: videoId, axis: 'x',
      points: [{ frame: 0, value: 1 }, { frame: 10, value: 2 }],
    });

    const result = await executor.execute('set_clip_motion', {
      clipId: videoId, axis: 'x', points: [],
    });

    expect(result.success).toBe(true);
    expect(editor.getClips().find((c) => c.id === videoId)!.motionX).toBeUndefined();
  });

  it('refuses single-point and non-visual clips', async () => {
    const { editor, executor, videoId } = harness();
    editor.addMedia({
      id: 'a', path: 'X:/a.wav', filename: 'a.wav', type: 'audio',
      duration: 10, fileSize: 1, addedAt: new Date().toISOString(),
    });
    const audioId = editor.addClip({ assetId: 'a', trackId: 'a1', startFrame: 0 });

    expect((await executor.execute('set_clip_motion', {
      clipId: videoId, axis: 'x', points: [{ frame: 0, value: 5 }],
    })).success).toBe(false);
    expect((await executor.execute('set_clip_motion', {
      clipId: audioId, axis: 'y', points: [{ frame: 0, value: 1 }, { frame: 9, value: 2 }],
    })).success).toBe(false);
  });

  it('animates title text size via sx/sy only (#539), refusing other axes and non-positive values', async () => {
    const { editor, executor } = harness();
    const titleId = editor.addTitleClip({ trackId: 'v1', text: 'Size me', startFrame: 0, durationFrames: 90 });

    const ok = await executor.execute('set_clip_motion', {
      clipId: titleId, axis: 'sx',
      points: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
    });
    expect(ok.success).toBe(true);
    expect(editor.getClips().find((c) => c.id === titleId)!.motionScaleX)
      .toEqual([{ frame: 0, value: 1 }, { frame: 60, value: 2 }]);

    // Position/rotation writes on a title would never render — refused,
    // project untouched.
    for (const axis of ['x', 'y', 'r'] as const) {
      const refused = await executor.execute('set_clip_motion', {
        clipId: titleId, axis, points: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
      });
      expect(refused.success).toBe(false);
    }
    const after = editor.getClips().find((c) => c.id === titleId)!;
    expect(after.motionX).toBeUndefined();
    expect(after.motionY).toBeUndefined();
    expect(after.motionRot).toBeUndefined();

    // Non-positive text-size factors refuse before mutation.
    const bad = await executor.execute('set_clip_motion', {
      clipId: titleId, axis: 'sy',
      points: [{ frame: 0, value: 1 }, { frame: 60, value: 0 }],
    });
    expect(bad.success).toBe(false);
    expect(editor.getClips().find((c) => c.id === titleId)!.motionScaleY).toBeUndefined();

    // Duplicate-frame collapse must not launder a non-positive value:
    // [{0,0},{0,1},{60,2}] sanitizes to a valid track (zero collapsed
    // away), but the ORIGINAL points refuse and the existing track is
    // untouched.
    const dupZero = await executor.execute('set_clip_motion', {
      clipId: titleId, axis: 'sx',
      points: [{ frame: 0, value: 0 }, { frame: 0, value: 1 }, { frame: 60, value: 2 }],
    });
    expect(dupZero.success).toBe(false);
    expect(editor.getClips().find((c) => c.id === titleId)!.motionScaleX)
      .toEqual([{ frame: 0, value: 1 }, { frame: 60, value: 2 }]);

    // Clearing works like every other axis.
    const cleared = await executor.execute('set_clip_motion', {
      clipId: titleId, axis: 'sx', points: [],
    });
    expect(cleared.success).toBe(true);
    expect(editor.getClips().find((c) => c.id === titleId)!.motionScaleX).toBeUndefined();
  });
});



