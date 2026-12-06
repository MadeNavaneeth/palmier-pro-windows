/**
 * apply_layout agent tool with compound clips (upstream PR #493).
 *
 * A compound clip (upstream mediaType 'sequence', #155) is a layout item
 * exactly like a video/image clip: the layout assigns the compound clip's
 * frame and leaves its nested timeline untouched, as one undoable step.
 * Unknown ids - including a nested timeline's own id passed where a clip id
 * belongs - refuse the whole call before anything mutates.
 */
import { describe, it, expect } from 'vitest';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';

function harness() {
  const editor = new EditorController();
  editor.addMedia({
    id: 'video',
    path: 'C:/media/take.mp4',
    filename: 'take.mp4',
    type: 'video',
    duration: 900,
    width: 1920,
    height: 1080,
    fileSize: 1000,
    addedAt: '2026-07-29T00:00:00.000Z',
  });
  editor.addMedia({
    id: 'audio',
    path: 'C:/media/song.mp3',
    filename: 'song.mp3',
    type: 'audio',
    duration: 900,
    fileSize: 1000,
    addedAt: '2026-07-29T00:00:00.000Z',
  });
  const first = editor.addClip({ assetId: 'video', trackId: 'v1', startFrame: 0, durationFrames: 100 });
  const second = editor.addClip({ assetId: 'video', trackId: 'v1', startFrame: 100, durationFrames: 100 });
  const audioTrack = editor.getTracks().find((track) => track.type === 'audio');
  const audioClip = audioTrack
    ? editor.addClip({ assetId: 'audio', trackId: audioTrack.id, startFrame: 0, durationFrames: 100 })
    : '';
  return { editor, executor: new ToolExecutor(editor), first, second, audioClip };
}

describe('apply_layout tool with compound clips', () => {
  it('arranges a compound clip like any visual clip and leaves its nested content untouched', async () => {
    const { editor, executor, first, second } = harness();
    const nested = await executor.execute('nest_clips', { clipIds: [first] });
    expect(nested.success).toBe(true);
    const receipt = nested.data as { compoundClipId: string; timelineId: string };
    const nestedBefore = JSON.stringify(editor.getProject().timelines?.[receipt.timelineId]?.clips);
    const compoundBefore = editor.getClips().find((clip) => clip.id === receipt.compoundClipId)!;

    const result = await executor.execute('apply_layout', {
      clipIds: [receipt.compoundClipId, second],
      preset: 'grid_2x2',
    });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ preset: 'grid_2x2', clipsArranged: 2, requested: 2 });
    const clips = editor.getClips();
    const compound = clips.find((clip) => clip.id === receipt.compoundClipId)!;
    expect(compound.type).toBe('compound');
    expect(compound).toMatchObject({ x: 0, y: 0, width: 960, height: 540 });
    expect(clips.find((clip) => clip.id === second)).toMatchObject({ x: 960, y: 0, width: 960, height: 540 });
    expect(compound.startFrame).toBe(compoundBefore.startFrame);
    expect(compound.durationFrames).toBe(compoundBefore.durationFrames);
    expect(JSON.stringify(editor.getProject().timelines?.[receipt.timelineId]?.clips)).toBe(nestedBefore);
  });

  it('refuses unknown clip ids before mutating anything', async () => {
    const { editor, executor, first } = harness();
    const before = JSON.stringify(editor.getClips());

    const result = await executor.execute('apply_layout', {
      clipIds: [first, 'ghost'],
      preset: 'grid_2x2',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('ghost');
    expect(JSON.stringify(editor.getClips())).toBe(before);
  });

  it('refuses a nested timeline id passed as a clip id', async () => {
    const { editor, executor, first } = harness();
    const nested = await executor.execute('nest_clips', { clipIds: [first] });
    const receipt = nested.data as { compoundClipId: string; timelineId: string };
    const before = JSON.stringify(editor.getClips());

    const result = await executor.execute('apply_layout', {
      clipIds: [receipt.timelineId],
      preset: 'grid_2x2',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain(receipt.timelineId);
    expect(JSON.stringify(editor.getClips())).toBe(before);
  });

  it('skips audio clips beside visual clips, and refuses an audio-only layout', async () => {
    const { editor, executor, second, audioClip } = harness();
    expect(audioClip).not.toBe('');

    const mixed = await executor.execute('apply_layout', {
      clipIds: [audioClip, second],
      preset: 'grid_2x2',
    });
    expect(mixed.success).toBe(true);
    expect(mixed.data).toMatchObject({ clipsArranged: 1, requested: 2 });

    const audioGeometryBefore = JSON.stringify(editor.getClips().find((clip) => clip.id === audioClip));
    const audioOnly = await executor.execute('apply_layout', {
      clipIds: [audioClip],
      preset: 'grid_2x2',
    });
    expect(audioOnly.success).toBe(false);
    expect(JSON.stringify(editor.getClips().find((clip) => clip.id === audioClip))).toBe(audioGeometryBefore);
  });
});
