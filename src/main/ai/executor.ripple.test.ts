import { describe, expect, it } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { ToolExecutor } from './executor';

describe('ripple delete tool', () => {
  it('uses the shared atomic controller command and remains undoable', async () => {
    const controller = new EditorController();
    controller.addMedia({
      id: 'asset',
      path: 'C:\\media\\clip.mp4',
      filename: 'clip.mp4',
      type: 'video',
      duration: 30,
      fileSize: 100,
      addedAt: '2026-07-25T00:00:00.000Z',
    });
    const first = controller.addClip({
      assetId: 'asset',
      trackId: 'v1',
      startFrame: 0,
      durationFrames: 30,
    });
    controller.addClip({
      assetId: 'asset',
      trackId: 'v1',
      startFrame: 30,
      durationFrames: 30,
    });
    const executor = new ToolExecutor(controller);

    const result = await executor.execute('ripple_delete_clips', { clipIds: [first] });

    expect(result.success).toBe(true);
    expect(controller.getClips()).toHaveLength(1);
    expect(controller.getClips()[0].startFrame).toBe(0);

    expect((await executor.execute('undo', {})).success).toBe(true);
    expect(controller.getClips()).toHaveLength(2);
    expect(controller.getClips()[1].startFrame).toBe(30);
  });

  it('rejects an empty clip list before mutation', async () => {
    const controller = new EditorController();
    const result = await new ToolExecutor(controller).execute('ripple_delete_clips', {
      clipIds: [],
    });

    expect(result.success).toBe(false);
    expect(controller.getClips()).toHaveLength(0);
  });

  it('exposes ripple trim and gap delete through the same controller path', async () => {
    const controller = new EditorController();
    controller.addMedia({
      id: 'asset',
      path: 'C:\\media\\clip.mp4',
      filename: 'clip.mp4',
      type: 'video',
      duration: 200,
      fileSize: 100,
      addedAt: '2026-07-25T00:00:00.000Z',
    });
    const first = controller.addClip({
      assetId: 'asset',
      trackId: 'v1',
      startFrame: 0,
      durationFrames: 50,
    });
    controller.addClip({
      assetId: 'asset',
      trackId: 'v1',
      startFrame: 100,
      durationFrames: 50,
    });
    const executor = new ToolExecutor(controller);

    const trim = await executor.execute('ripple_trim_clip', {
      clipId: first,
      edge: 'right',
      deltaFrames: 10,
    });
    expect(trim.success).toBe(true);
    expect(controller.getClips()[1].startFrame).toBe(110);

    const gap = await executor.execute('ripple_delete_gap', {
      trackId: 'v1',
      startFrame: 60,
      endFrame: 110,
    });
    expect(gap.success).toBe(true);
    expect(controller.getClips()[1].startFrame).toBe(60);
  });

  it('cuts multiple timeline ranges through one Agent transaction', async () => {
    const controller = new EditorController();
    controller.addMedia({
      id: 'asset',
      path: 'C:\\media\\clip.mp4',
      filename: 'clip.mp4',
      type: 'video',
      duration: 200,
      fileSize: 100,
      addedAt: '2026-07-25T00:00:00.000Z',
    });
    controller.addClip({
      assetId: 'asset',
      trackId: 'v1',
      startFrame: 0,
      durationFrames: 100,
    });
    const executor = new ToolExecutor(controller);

    const result = await executor.execute('ripple_delete_ranges', {
      trackId: 'v1',
      ranges: [[20, 30], [60, 70]],
    });

    expect(result.success).toBe(true);
    expect(controller.getClips().map((item) => [
      item.startFrame,
      item.durationFrames,
      item.inPoint,
    ])).toEqual([
      [0, 20, 0],
      [20, 30, 30],
      [50, 30, 70],
    ]);
    expect((await executor.execute('undo', {})).success).toBe(true);
    expect(controller.getClips()).toHaveLength(1);
  });
});

describe('ripple refusal receipts', () => {
  function seeded(): { controller: EditorController; clipId: string } {
    const controller = new EditorController();
    controller.addMedia({
      id: 'asset',
      path: 'C:\\media\\clip.mp4',
      filename: 'clip.mp4',
      type: 'video',
      duration: 200,
      fileSize: 100,
      addedAt: '2026-07-25T00:00:00.000Z',
    });
    const clipId = controller.addClip({
      assetId: 'asset',
      trackId: 'v1',
      startFrame: 0,
      durationFrames: 50,
    });
    return { controller, clipId };
  }

  it('ripple_delete_clips reports the locked-track reason, success flag unchanged', async () => {
    const { controller, clipId } = seeded();
    controller.setTrackLocked('v1', true);
    const executor = new ToolExecutor(controller);

    const result = await executor.execute('ripple_delete_clips', { clipIds: [clipId] });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Video 1');
    expect(result.error).toBe(controller.getLastRippleRefusal()?.message);
    expect(controller.getClips()).toHaveLength(1);

    controller.setTrackLocked('v1', false);
    const retry = await executor.execute('ripple_delete_clips', { clipIds: [clipId] });
    expect(retry.success).toBe(true);
    expect(controller.getClips()).toHaveLength(0);
  });

  it('ripple_delete_gap reports an occupied gap specifically', async () => {
    const { controller } = seeded();
    controller.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 100, durationFrames: 50 });
    const executor = new ToolExecutor(controller);

    const result = await executor.execute('ripple_delete_gap', {
      trackId: 'v1',
      startFrame: 25,
      endFrame: 75,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('not empty');
    expect(result.error).toBe(controller.getLastRippleRefusal()?.message);
  });

  it('ripple_delete_ranges reports the locked track in the ripple path', async () => {
    const { controller } = seeded();
    controller.setTrackLocked('a1', true);
    const executor = new ToolExecutor(controller);

    const result = await executor.execute('ripple_delete_ranges', {
      trackId: 'v1',
      ranges: [[10, 20]],
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Audio 1');
    expect(result.error).toBe(controller.getLastRippleRefusal()?.message);
  });

  it('ripple_delete_ranges cuts past a locked sync-locked track named in ignoreSyncLockedTracks, for that call only', async () => {
    const { controller } = seeded();
    controller.setTrackLocked('a1', true);
    const executor = new ToolExecutor(controller);

    const refused = await executor.execute('ripple_delete_ranges', {
      trackId: 'v1',
      ranges: [[10, 20]],
    });
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('Audio 1');

    const result = await executor.execute('ripple_delete_ranges', {
      trackId: 'v1',
      ranges: [[10, 20]],
      ignoreSyncLockedTracks: ['a1'],
    });
    expect(result.success).toBe(true);
    expect(controller.getLastRippleRefusal()).toBeNull();
    expect(controller.getClips().map((item) => [item.startFrame, item.durationFrames]))
      .toEqual([[0, 10], [10, 30]]);
    expect(controller.getTracks().find((track) => track.id === 'a1'))
      .toMatchObject({ locked: true, syncLocked: true });

    // The exemption is per call: an unknown id exempts nothing, and the
    // locked track refuses the next call again.
    const again = await executor.execute('ripple_delete_ranges', {
      trackId: 'v1',
      ranges: [[0, 5]],
      ignoreSyncLockedTracks: ['missing-track'],
    });
    expect(again.success).toBe(false);
    expect(again.error).toContain('Audio 1');

    expect((await executor.execute('undo', {})).success).toBe(true);
    expect(controller.getClips().map((item) => [item.startFrame, item.durationFrames]))
      .toEqual([[0, 50]]);
  });

  it('ripple_trim_clip reports the clamp reason', async () => {
    const { controller, clipId } = seeded();
    const executor = new ToolExecutor(controller);

    const result = await executor.execute('ripple_trim_clip', {
      clipId,
      edge: 'left',
      deltaFrames: -10,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('before the clip');
    expect(result.error).toBe(controller.getLastRippleRefusal()?.message);
  });
});
