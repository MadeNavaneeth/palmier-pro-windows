/**
 * Regression coverage for the trim_clips agent tool — the Windows port of
 * upstream `upstream/trim-clips` 46b297e ("Add trim_clips tool for edge
 * trims with ripple support"). One call trims or extends the edges of one
 * or many clips by absolute project frames as a single undoable action,
 * reusing the shared trimClipEdge domain operation the UI drag uses.
 */

import { describe, expect, it } from 'vitest';
import { AddTrackCommand } from '../../shared/editor/commands';
import { EditorController } from '../../shared/editor/controller';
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
    audioCodec: 'aac',
    addedAt: '2026-09-01T00:00:00.000Z',
  });
  return ctrl;
}

function controllerWithLinkedPair() {
  const ctrl = controllerWithAsset();
  ctrl.placeMediaAssets(['asset'], 'v1', 100);
  return ctrl;
}

/** Two independent 30-frame clips back to back on v1, covering [0,60). */
async function executorOnTwoClips(assetDuration = 5000) {
  const ctrl = controllerWithAsset(assetDuration);
  const a = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 30 });
  const b = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 30, durationFrames: 30 });
  return { ctrl, executor: new ToolExecutor(ctrl), a, b };
}

/**
 * A[0,30) beside B[30,60) where B carries 30 frames of left source headroom
 * (its in-point is 30), so B can extend left over A. B is built by trimming a
 * [0,60) clip's start edge back to 30 before A is placed beside it.
 */
async function executorOnLeftExtensiblePair() {
  const ctrl = controllerWithAsset();
  const b = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 60 });
  ctrl.trimClipEdge(b, 'left', 30);
  const a = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 30 });
  return { ctrl, executor: new ToolExecutor(ctrl), a, b };
}

describe('trim_clips tool', () => {
  it('trims both edges of one clip to absolute frames and reports success', async () => {
    const { ctrl, executor, a } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, startFrame: 10, endFrame: 25 }],
    });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === a)!;
    expect(clip.startFrame).toBe(10);
    expect(clip.startFrame + clip.durationFrames).toBe(25);
  });

  it('extends into source headroom when the media allows it', async () => {
    const { ctrl, executor, a } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, startFrame: 0, endFrame: 40 }],
    });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === a)!;
    expect(clip.durationFrames).toBe(40);
    // inPoint moves with the leading edge; outPoint with the trailing edge.
    expect(clip.inPoint).toBe(0);
    expect(clip.outPoint).toBe(40);
  });

  it('clamps an extend past source headroom and notes it in the receipt', async () => {
    // Asset is 35 frames; the clip consumes 30, so exactly 5 frames of
    // headroom exist past the current out-point.
    const { ctrl, executor, a } = await executorOnTwoClips(35);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, endFrame: 45 }],
    });

    expect(result.success).toBe(true);
    const clip = ctrl.getClips().find((c) => c.id === a)!;
    expect(clip.startFrame + clip.durationFrames).toBe(35);
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/clamped to 5 of the requested 15/);
  });

  it('applies two edits to different clips as ONE undo step', async () => {
    const { ctrl, executor, a, b } = await executorOnTwoClips();
    const aBefore = ctrl.getClips().find((c) => c.id === a)!;

    const result = await executor.execute('trim_clips', {
      edits: [
        { clipId: a, endFrame: 20 },
        { clipId: b, startFrame: 40 },
      ],
    });

    expect(result.success).toBe(true);
    expect(ctrl.getClips().find((c) => c.id === b)!.startFrame).toBe(40);

    // One undo restores BOTH edits.
    await executor.execute('undo', {});
    const aAfter = ctrl.getClips().find((c) => c.id === a)!;
    const bAfter = ctrl.getClips().find((c) => c.id === b)!;
    expect(aAfter.startFrame).toBe(aBefore.startFrame);
    expect(aAfter.durationFrames).toBe(aBefore.durationFrames);
    expect(bAfter.startFrame).toBe(30);
  });

  it('keeps the multi-edit receipt shape unchanged while grouping into one step', async () => {
    const { ctrl, executor, a, b } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [
        { clipId: a, endFrame: 20 },
        { clipId: b, startFrame: 40 },
      ],
    });

    expect(result.success).toBe(true);
    expect(Object.keys(result.data as object).sort()).toEqual([
      'notes',
      'removedMarkerIds',
      'shiftedMarkers',
      'touched',
    ]);
    const data = result.data as {
      touched: string[];
      notes: string[];
      shiftedMarkers: unknown[];
      removedMarkerIds: unknown[];
    };
    expect(data.touched).toEqual([a, b]);
    expect(data.notes).toEqual([]);
    expect(data.shiftedMarkers).toEqual([]);
    expect(data.removedMarkerIds).toEqual([]);

    // Two commands, one transaction label — the composite the batch squash
    // used to build.
    expect(ctrl.getLastCommandDescription()).toBe('composite');
  });

  it('keeps a single-edit trim on its own undo entry and label', async () => {
    const { ctrl, executor, a } = await executorOnTwoClips();

    await executor.execute('trim_clips', { edits: [{ clipId: a, endFrame: 20 }] });

    // A transaction must not relabel a single domain operation.
    expect(ctrl.getLastCommandDescription()).toBe('replaceClips');
    expect(ctrl.getClips().find((c) => c.id === a)!.durationFrames).toBe(20);
  });

  it('reports a multi-edit that only lands one command as that command alone', async () => {
    const { ctrl, executor, a, b } = await executorOnTwoClips(35);
    // The asset has only 5 frames of headroom past b's out-point, so a's
    // extend to 45 is a real edit while b's already-satisfied edge is not.
    const result = await executor.execute('trim_clips', {
      edits: [
        { clipId: a, endFrame: 20 },
        { clipId: b, startFrame: 30 },
      ],
    });

    expect(result.success).toBe(true);
    expect(ctrl.getLastCommandDescription()).toBe('replaceClips');
    await executor.execute('undo', {});
    expect(ctrl.getClips().find((c) => c.id === a)!.durationFrames).toBe(30);
  });

  it('refuses the whole call when one edit targets an unknown clip', async () => {
    const { ctrl, executor, a } = await executorOnTwoClips();
    const before = ctrl.getClips();

    const result = await executor.execute('trim_clips', {
      edits: [
        { clipId: a, endFrame: 10 },
        { clipId: 'missing', startFrame: 5 },
      ],
    });

    expect(result.success).toBe(false);
    expect(ctrl.getClips()).toEqual(before);
  });

  it('refuses a resulting duration below one frame without mutating', async () => {
    const { ctrl, executor, a } = await executorOnTwoClips();
    const before = ctrl.getClips();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, startFrame: 0, endFrame: 0 }],
    });

    expect(result.success).toBe(false);
    expect(ctrl.getClips()).toEqual(before);
  });

  it('rejects an edit with neither frame present (schema + runtime)', async () => {
    const { executor } = await executorOnTwoClips();

    const bad = await executor.execute('trim_clips', { edits: [{ clipId: 'x', typoFrame: 3 }] });
    expect(bad.success).toBe(false); // strict schema rejects unknown keys

    const empty = await executor.execute('trim_clips', { edits: [{ clipId: 'x' }] });
    expect(empty.success).toBe(false);
  });

  it('reports a no-op when every edge already matches and adds no history', async () => {
    const { ctrl, executor, a } = await executorOnTwoClips();
    const undoCountBefore = ctrl.canUndo();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, startFrame: 0, endFrame: 30 }],
    });

    expect(result.success).toBe(true);
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/no change/i);
    expect(ctrl.canUndo()).toBe(undoCountBefore);
  });

  it('trims a linked pair together', async () => {
    const ctrl = controllerWithLinkedPair();
    const video = ctrl.getClips().find((c) => c.type === 'video')!;
    const audio = ctrl.getClips().find((c) => c.type === 'audio')!;
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: video.id, endFrame: video.startFrame + 25 }],
    });

    expect(result.success).toBe(true);
    const v = ctrl.getClips().find((c) => c.id === video.id)!;
    const a = ctrl.getClips().find((c) => c.id === audio.id)!;
    expect(v.startFrame + v.durationFrames).toBe(video.startFrame + 25);
    expect(a.startFrame + a.durationFrames).toBe(audio.startFrame + 25);

    // Listing the partner in the SAME call is refused (claimed by the first
    // edit); a later call is free to edit it again.
    const clash = await executor.execute('trim_clips', {
      edits: [
        { clipId: video.id, endFrame: video.startFrame + 25 },
        { clipId: audio.id, startFrame: audio.startFrame + 5 },
      ],
    });
    expect(clash.success).toBe(false);
  });

  it('ripples: trimming one edge shifts downstream clips to keep the timeline closed', async () => {
    const { ctrl, executor, a, b } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, endFrame: 20 }],
      ripple: true,
    });

    expect(result.success).toBe(true);
    const bAfter = ctrl.getClips().find((c) => c.id === b)!;
    expect(bAfter.startFrame).toBe(20); // pulled left by 10

    await executor.execute('undo', {});
    expect(ctrl.getClips().find((c) => c.id === b)!.startFrame).toBe(30);
  });

  it('overwrites a fully covered neighbor when an edit extends over it', async () => {
    const { ctrl, executor, a, b } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, endFrame: 60 }], // swallows b entirely ([30,60))
    });

    expect(result.success).toBe(true);
    const bAfter = ctrl.getClips().find((c) => c.id === b);
    // b was fully covered by the extend, matching the upstream ripple=false
    // contract ("extending overwrites whatever the new span overlaps")
    // through the same span-clearing overwrite placement uses.
    expect(bAfter).toBeUndefined();
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/overwrote/);
  });

  it('splits a partially overlapped neighbor, keeping the tail with source mapping', async () => {
    const { ctrl, executor, a, b } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: a, endFrame: 40 }], // reaches 10 frames into b
    });

    expect(result.success).toBe(true);
    // b spans timeline [30,60) over source [0,30); clearing [30,40) leaves a
    // tail fragment at [40,60) mapping to source [10,30). b's linked audio
    // partner on a1 is cleared over the same span.
    const vTail = ctrl
      .getClips()
      .filter((c) => c.trackId === 'v1' && c.id !== a)
      .find((c) => c.startFrame === 40)!;
    expect(vTail.startFrame).toBe(40);
    expect(vTail.durationFrames).toBe(20);
    expect(vTail.inPoint).toBe(10);
    expect(vTail.outPoint).toBe(30);
    const audioTail = ctrl
      .getClips()
      .filter((c) => c.trackId === 'a1')
      .find((c) => c.startFrame === 40)!;
    expect(audioTail.startFrame).toBe(40);
    expect(audioTail.durationFrames).toBe(20);
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/trimmed covered parts/);
    void b;
  });

  it('keeps both retimed middle-overwrite survivors independently addressable and reports the original victim', async () => {
    const ctrl = new EditorController();
    for (const id of ['victim', 'lead']) ctrl.addMedia({
      id, path: '/synthetic/' + id, filename: id, type: 'video', duration: 1000,
      fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
    });
    const victim = ctrl.addClip({ assetId: 'victim', trackId: 'v1', startFrame: 10, durationFrames: 100 });
    ctrl.trimClip(victim, 20, 120);
    ctrl.setClipSpeed(victim, 2);
    // The existing Windows placement model admits an overlapping lead.
    // Extending it right clears the middle [40,60) of the longer victim.
    const lead = ctrl.addClip({ assetId: 'lead', trackId: 'v1', startFrame: 39, durationFrames: 10 });
    const before = structuredClone(ctrl.getClips()), revision = ctrl.getHistoryRevision();
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', { edits: [{clipId:lead,endFrame:60}], ripple:false });
    expect(result.success).toBe(true);
    const after = structuredClone(ctrl.getClips());
    const fragments = ctrl.getClips().filter(clip=>clip.assetId==='victim').sort((a,b)=>a.startFrame-b.startFrame);
    expect(fragments.map(clip=>[clip.startFrame,clip.durationFrames,clip.inPoint,clip.outPoint]))
      .toEqual([[10,30,20,80],[60,50,120,220]]);
    expect(fragments[0]?.id).toBe(victim);
    expect(fragments[1]?.id).not.toBe(victim);
    expect(new Set(ctrl.getClips().map(clip=>clip.id)).size).toBe(ctrl.getClips().length);
    const data = result.data as { notes: string[] };
    expect(data.notes).toContain('edits[0]: extending the end edge trimmed covered parts of '+victim+'.');
    expect(data.notes.join(' ')).not.toContain(fragments[1]!.id);
    expect(ctrl.getHistoryRevision()).toBe(revision+1);

    expect((await executor.execute('undo',{})).success).toBe(true);
    expect(ctrl.getClips()).toEqual(before);
    expect((await executor.execute('redo',{})).success).toBe(true);
    expect(ctrl.getClips()).toEqual(after);
  });

  it('skips an edit whose clip was overwritten by an earlier extend and says so', async () => {
    const { executor, a, b } = await executorOnTwoClips();

    const result = await executor.execute('trim_clips', {
      edits: [
        { clipId: a, endFrame: 60 }, // overwrites b entirely
        { clipId: b, endFrame: 45 },
      ],
    });

    expect(result.success).toBe(true);
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/removed when an earlier edit extended over it/);
  });

  it('overwrites a partially covered neighbor when the start edge extends over it', async () => {
    const { ctrl, executor, a, b } = await executorOnLeftExtensiblePair();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: b, startFrame: 20 }], // reaches 10 frames into a ([0,30))
    });

    expect(result.success).toBe(true);
    const bAfter = ctrl.getClips().find((c) => c.id === b)!;
    expect(bAfter.startFrame).toBe(20);
    expect(bAfter.durationFrames).toBe(40);
    expect(bAfter.inPoint).toBe(20);
    expect(bAfter.outPoint).toBe(60);
    // No overlap may remain on v1: a is trimmed to the head fragment [0,20)
    // with its source mapping intact, mirroring the end-edge contract.
    const aAfter = ctrl.getClips().find((c) => c.id === a)!;
    expect(aAfter.startFrame).toBe(0);
    expect(aAfter.durationFrames).toBe(20);
    expect(aAfter.inPoint).toBe(0);
    expect(aAfter.outPoint).toBe(20);
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/trimmed covered parts/);
  });

  it('overwrites a fully covered neighbor when the start edge extends over it', async () => {
    const { ctrl, executor, a, b } = await executorOnLeftExtensiblePair();

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: b, startFrame: 0 }], // swallows a entirely ([0,30))
    });

    expect(result.success).toBe(true);
    expect(ctrl.getClips().find((c) => c.id === a)).toBeUndefined();
    const bAfter = ctrl.getClips().find((c) => c.id === b)!;
    expect(bAfter.startFrame).toBe(0);
    expect(bAfter.durationFrames).toBe(60);
    expect(bAfter.inPoint).toBe(0);
    const data = result.data as { notes: string[] };
    expect(data.notes.join('\n')).toMatch(/overwrote/);
  });

  it('leaves an overlapping neighbor alone when the start edge trims inward', async () => {
    const { ctrl, executor, b } = await executorOnLeftExtensiblePair();
    // An independent clip overlapping b on the same track (addClip permits
    // the placement). An inward trim only shortens b; it must not clear c.
    const c = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 45, durationFrames: 10 });

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: b, startFrame: 40 }],
    });

    expect(result.success).toBe(true);
    const bAfter = ctrl.getClips().find((clip) => clip.id === b)!;
    expect(bAfter.startFrame).toBe(40);
    const cAfter = ctrl.getClips().find((clip) => clip.id === c)!;
    expect(cAfter.startFrame).toBe(45);
    expect(cAfter.durationFrames).toBe(10);
  });

  it('does not clear an independent clip on an unrelated track when extending', async () => {
    const { ctrl, executor, a, b } = await executorOnLeftExtensiblePair();
    ctrl.execute(new AddTrackCommand({
      id: 'v2', name: 'Video 2', type: 'video', locked: false, visible: true, syncLocked: true, order: 2,
    }));
    const c = ctrl.addClip({ assetId: 'asset', trackId: 'v2', startFrame: 35, durationFrames: 10 });

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: b, startFrame: 20 }],
    });

    expect(result.success).toBe(true);
    // a on b's track is trimmed by the overwrite; c on v2 is untouched.
    expect(ctrl.getClips().find((clip) => clip.id === a)!.durationFrames).toBe(20);
    const cAfter = ctrl.getClips().find((clip) => clip.id === c)!;
    expect(cAfter.startFrame).toBe(35);
    expect(cAfter.durationFrames).toBe(10);
  });

  it('recomputes a later absolute trim after an earlier overwrite moved its clip', async () => {
    const { ctrl, executor, a, b } = await executorOnLeftExtensiblePair();

    const result = await executor.execute('trim_clips', {
      edits: [
        { clipId: b, startFrame: 20 }, // overwrites a down to [0,20)
        { clipId: a, endFrame: 15 },
      ],
    });

    expect(result.success).toBe(true);
    const aAfter = ctrl.getClips().find((clip) => clip.id === a)!;
    expect(aAfter.startFrame + aAfter.durationFrames).toBe(15);
    expect(ctrl.getClips().find((clip) => clip.id === b)!.startFrame).toBe(20);
  });
  it('clears each linked clip over its own span, preserving audio outside it', async () => {
    const { ctrl, executor, a, b } = await executorOnLeftExtensiblePair();
    const bClip = ctrl.getClips().find((clip) => clip.id === b)!;
    const partner = ctrl.getClips().find((clip) => clip.trackId === 'a1' && clip.linkGroupId === bClip.linkGroupId)!;
    ctrl.trimClipEdge(partner.id, 'left', -20, false, 'single');
    ctrl.trimClipEdge(partner.id, 'right', -20, false, 'single');
    const ind = ctrl.addClip({ assetId: 'asset', trackId: 'a1', startFrame: 45, durationFrames: 10, type: 'audio' });

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: b, startFrame: 20 }],
    });

    expect(result.success).toBe(true);
    expect(ctrl.getClips().find((clip) => clip.id === a)!.durationFrames).toBe(20);
    const pAfter = ctrl.getClips().find((clip) => clip.id === partner.id)!;
    expect(pAfter.startFrame).toBe(0);
    expect(pAfter.startFrame + pAfter.durationFrames).toBe(40);
    const indAfter = ctrl.getClips().find((clip) => clip.id === ind)!;
    expect(indAfter.startFrame).toBe(45);
    expect(indAfter.durationFrames).toBe(10);
  });
  it('keeps every resized span when linked clips share a track', async () => {
    const ctrl = controllerWithAsset();
    const b = ctrl.addClip({ assetId: 'asset', trackId: 'v1', startFrame: 0, durationFrames: 30 });
    const q = ctrl.addClip({ assetId: 'asset', trackId: 'a1', startFrame: 60, durationFrames: 30, type: 'audio' });
    ctrl.linkClips([b, q]);
    const c = ctrl.addClip({ assetId: 'asset', trackId: 'a1', startFrame: 30, durationFrames: 10, type: 'audio' });
    const executor = new ToolExecutor(ctrl);

    const result = await executor.execute('trim_clips', {
      edits: [{ clipId: b, endFrame: 40 }],
    });

    expect(result.success).toBe(true);
    expect(ctrl.getClips().find((clip) => clip.id === c)).toBeUndefined();
    const qAfter = ctrl.getClips().find((clip) => clip.id === q)!;
    expect(qAfter.startFrame + qAfter.durationFrames).toBe(100);
  });
});
