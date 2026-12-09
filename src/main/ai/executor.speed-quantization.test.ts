/**
 * Speed-quantization delta notes in agent receipts (upstream trim_clips
 * 46b297e): a trim or speed change whose source move snaps to whole frames
 * at a clip's fractional speed reports the measured source-span change
 * against the exact speed-scaled move, so the caller verifies the applied
 * source frames instead of assuming the exact move landed. Receipt-layer
 * only: project state is exactly what the underlying domain operation
 * wrote, and a non-quantized operation carries no note.
 */

import { describe, expect, it } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import {
  createEmptyProject,
  type Clip,
  type MediaAsset,
  type Project,
} from '../../shared/types/project';
import { effectiveSpeed } from '../../shared/media/source-time';
import { ToolExecutor } from './executor';

function controllerWithAsset(duration = 5000) {
  const ctrl = new EditorController();
  ctrl.addMedia({
    id: 'asset',
    path: 'C:\\media\\clip.mp4',
    filename: 'clip.mp4',
    type: 'video',
    duration,
    fileSize: 100,
    addedAt: '2026-09-26T00:00:00.000Z',
  });
  return ctrl;
}

function notesOf(result: { data?: unknown }): string[] {
  const data = result.data as { notes?: string[] } | undefined;
  return data?.notes ?? [];
}

/** A linked pair whose halves may disagree on speed (a legacy/imported shape). */
function controllerWithLinkedPair(partnerSpeed?: number) {
  const asset: MediaAsset = {
    id: 'asset',
    path: 'C:\\media\\clip.mp4',
    filename: 'clip.mp4',
    type: 'video',
    duration: 5000,
    fileSize: 100,
    addedAt: '2026-09-26T00:00:00.000Z',
  };
  const baseClip = {
    assetId: 'asset',
    startFrame: 0,
    durationFrames: 100,
    inPoint: 0,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 960,
    anchorY: 540,
    volume: 1,
    muted: false,
    linkGroupId: 'group',
  };
  const video: Clip = {
    ...baseClip,
    id: 'v',
    type: 'video',
    trackId: 'v1',
    outPoint: 100,
  };
  const audio: Clip = {
    ...baseClip,
    id: 'au',
    type: 'audio',
    trackId: 'a1',
    outPoint: Math.round(100 * effectiveSpeed(partnerSpeed)),
    ...(partnerSpeed === undefined ? {} : { speed: partnerSpeed }),
  };
  const project: Project = createEmptyProject('Speed quantization');
  project.media = [asset];
  project.timeline.clips = [video, audio];
  return new EditorController(project);
}

describe('speed-quantization delta notes in trim_clips receipts', () => {
  it('notes the snapped source move when a 0.5x trim quantizes', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 100 });
    expect(ctrl.setClipSpeed(id, 0.5)).toBe(true);
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: id, endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === id)!;
    // State is the domain operation's own result: 75 timeline frames over a
    // source window of inPoint + round(75 * 0.5) = 38.
    expect(clip.durationFrames).toBe(75);
    expect(clip.outPoint - clip.inPoint).toBe(Math.round(75 * effectiveSpeed(0.5)));
    expect(notesOf(result).join('\n')).toContain(
      'end edge source move quantized to 12 of the exact 12.5 source frames at 0.5x (speed rounding)',
    );
  });

  it('notes the snapped source move on a fractional 1.5x trim', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 100 });
    expect(ctrl.setClipSpeed(id, 1.5)).toBe(true);
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: id, endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === id)!;
    expect(clip.outPoint - clip.inPoint).toBe(113); // round(75 * 1.5)
    expect(notesOf(result).join('\n')).toContain(
      'quantized to 37 of the exact 37.5 source frames at 1.5x',
    );
  });

  it('notes a quantized left-edge source move', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 100, durationFrames: 100 });
    expect(ctrl.setClipSpeed(id, 0.5)).toBe(true);
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: id, startFrame: 125 }],
    });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === id)!;
    expect(clip.inPoint).toBe(13); // round(25 * 0.5) past the old in point
    expect(notesOf(result).join('\n')).toContain(
      'start edge source move quantized to 13 of the exact 12.5 source frames at 0.5x',
    );
  });

  it('adds no quantization note when the source move is exact', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 100 });
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: id, endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    expect(notesOf(result)).toEqual([]);
  });

  it('reports a retimed linked partner whose source move quantizes differently', async () => {
    const ctrl = controllerWithLinkedPair(0.5);
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: 'v', endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    // Windows moves the group by one timeline delta (both halves end at 75);
    // the partner's source window is the same 38 frames a lone 0.5x clip
    // keeps, i.e. 12 source frames moved where the lead moved 25.
    expect(ctrl.getClips().find((c) => c.id === 'v')!.durationFrames).toBe(75);
    const audio = ctrl.getClips().find((c) => c.id === 'au')!;
    expect(audio.durationFrames).toBe(75);
    expect(audio.outPoint - audio.inPoint).toBe(38);
    const notes = notesOf(result).join('\n');
    expect(notes).toContain(
      'linked partner au moves 12 source frames where v moves 25 (speed rounding or partner source limits)',
    );
    // The lead itself is at 1x and quantizes nothing, so no lead note.
    expect(notes).not.toContain('end edge source move quantized');
  });

  it('reports the residual when a partner move matches the lead but quantizes differently', async () => {
    const ctrl = controllerWithLinkedPair(1.01);
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: 'v', endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    const partner = ctrl.getClips().find((c) => c.id === 'au')!;
    expect(partner.durationFrames).toBe(75);
    // Both halves move 25 source frames (round(75 * 1.01) - round(100 * 1.01)
    // = 76 - 101), but the partner snapped from the exact 25.25.
    expect(partner.outPoint - partner.inPoint).toBe(76);
    const notes = notesOf(result).join('\n');
    expect(notes).toContain(
      'linked partner au end edge source move quantized to 25 of the exact 25.25 source frames at 1.01x (speed rounding) where v moves 25.',
    );
    expect(notes).not.toContain('moved by different amounts');
  });

  it('does not label an exact partner move as quantized when the lead quantizes', async () => {
    const ctrl = controllerWithLinkedPair(1.01);
    const executor = new ToolExecutor(ctrl);

    // Trim the retimed half: only its move snaps (exact 25.25, applied 25);
    // the 1x partner moves exactly 25 and must not be called quantized.
    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: 'au', endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    const notes = notesOf(result).join('\n');
    expect(notes).toContain(
      'end edge source move quantized to 25 of the exact 25.25 source frames at 1.01x',
    );
    expect(notes).not.toContain('linked partner v');
  });

  it('reports no partner drift note for same-speed partners', async () => {
    const ctrl = controllerWithLinkedPair();
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: 'v', endFrame: 75 }],
    });

    expect(result.success).toBe(true);
    expect(ctrl.getClips().find((c) => c.id === 'au')!.durationFrames).toBe(75);
    expect(notesOf(result)).toEqual([]);
  });
});

describe('speed-quantization delta notes in set_clip_speed receipts', () => {
  it('notes when duration × speed snaps the source window', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 75 });
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('set_clip_speed', { clipId: id, speed: 0.5 });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === id)!;
    expect(clip.durationFrames).toBe(75);
    expect(clip.outPoint - clip.inPoint).toBe(38); // round(75 * 0.5)
    expect(notesOf(result)).toEqual([
      `${id}: source window quantized to 38 of the exact 37.5 source frames at 0.5x (speed rounding).`,
    ]);
  });

  it('keeps the receipt shape when the product is already whole', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 100 });
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('set_clip_speed', { clipId: id, speed: 2 });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ clipId: id, speed: 2 });
    expect(ctrl.getClips().find((c) => c.id === id)!.outPoint).toBe(200);
  });

  it('treats float noise at a whole product as exact (1.15x over 100 frames)', async () => {
    const ctrl = controllerWithAsset();
    const id = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 100 });
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('set_clip_speed', { clipId: id, speed: 1.15 });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ clipId: id, speed: 1.15 });
  });
});
