import { describe, expect, it } from 'vitest';
import { EditorController } from './controller';
import { ReplaceClipsCommand } from './commands';
import { createEmptyProject, type Clip, type MediaAsset, type Project, type Track } from '../types/project';
import { MAX_FRAME } from '../utils/safe-number';
import { sourceClockFromFrameCount, type SourceClock } from '../media/source-clock';
import { planTimecodeSync, type TimecodeSyncPlan, type TimecodeSyncRequest, type TimecodeSyncRefusalCode, type TimecodeSyncSource } from './timecode-sync';

const fps25 = { numerator: 25, denominator: 1 };
const ntsc = { numerator: 30000, denominator: 1001 };
const raw = (count: number, rate = fps25, drop = false) => sourceClockFromFrameCount(count, rate, drop)!;

function media(id: string, options: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id, type: 'video', path: '/synthetic/' + id + '.mov', filename: id + '.mov',
    duration: 5000, fileSize: 1, addedAt: '2026-07-01T00:00:00.000Z', ...options,
  };
}
function track(id: string, type: Track['type'] = 'video'): Track {
  return { id, type, name: id, visible: true, locked: false, order: 1 };
}
function clip(id: string, assetId: string, trackId: string, startFrame: number,
  changes: Partial<Clip> = {}): Clip {
  return {
    id, assetId, trackId, startFrame, type: 'video', durationFrames: 20,
    inPoint: 0, outPoint: 20, x: 0, y: 0, width: 1920, height: 1080,
    rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0,
    volume: 1, muted: false, ...changes,
  };
}
function project(): Project {
  const p = createEmptyProject();
  p.settings.fps = 25;
  p.media = [media('r'), media('t'), media('u')];
  p.timeline.tracks = [track('v1'), track('v2'), track('v3'),
    track('a1', 'audio'), track('a2', 'audio')];
  p.timeline.clips = [clip('r', 'r', 'v1', 100), clip('t', 't', 'v2', 200)];
  return p;
}
function evidence(clock?: SourceClock, durationFrames = 5000, fps = 25): TimecodeSyncSource {
  const span = { ticks: durationFrames, timeBase: { numerator: 1, denominator: fps } };
  return { clock, duration: span, timecodeDuration: span, videoDuration: span, audioDuration: span };
}
function clocks(r = 1000, t = 1250): Map<string, TimecodeSyncSource> {
  return new Map([['r', evidence(raw(r))], ['t', evidence(raw(t))], ['u', evidence(raw(0))]]);
}
function plan(p: Project, c = clocks(), changes: Partial<TimecodeSyncRequest> = {}) {
  return planTimecodeSync(p, { scopeTimelineId: null, referenceClipId: 'r', targetClipIds: ['t'], ...changes }, c);
}
function success(result: ReturnType<typeof plan>): TimecodeSyncPlan {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.code + ': ' + result.message);
  return result;
}
function refused(result: ReturnType<typeof plan>, code: TimecodeSyncRefusalCode) {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('Unexpected placement');
  expect(result.code).toBe(code);
}
function starts(p: TimecodeSyncPlan): Record<string, number> {
  return Object.fromEntries(p.clips.map(c => [c.id, c.startFrame]));
}
function linkedProject(): Project {
  const p = project();
  p.timeline.clips[0].linkGroupId = 'ref-group';
  p.timeline.clips[1].linkGroupId = 'target-group';
  p.timeline.clips.push(
    clip('ra', 'r', 'a1', 90, { type: 'audio', linkGroupId: 'ref-group' }),
    clip('ta', 't', 'a2', 170, { type: 'audio', linkGroupId: 'target-group' }),
  );
  return p;
}

describe('atomic timecode alignment planning', () => {
  it('aligns clock offsets, reference/target project trim and equal speed in one signed placement', () => {
    const p = project();
    p.timeline.clips[0] = { ...p.timeline.clips[0], inPoint: 50, outPoint: 90, speed: 2 };
    p.timeline.clips[1] = { ...p.timeline.clips[1], inPoint: 20, outPoint: 60, speed: 2 };
    const original = p.timeline.clips, before = structuredClone(p);
    const result = success(plan(p));
    expect(starts(result)).toEqual({ r: 100, t: 210 });
    expect(result.moves).toEqual([{ clipId: 't', fromFrame: 200, toFrame: 210 }]);
    expect(result.targets).toEqual([{ requestedClipId: 't', carrierClipId: 't', rawStartFrame: 210,
      finalStartFrame: 210, offsetFrames: 10 }]);
    expect(result.shiftedFrames).toBe(0);
    expect(result.clips[0]).toBe(original[0]);
    expect(result.clips[1]).not.toBe(original[1]);
    expect({ ...result.clips[1], startFrame: 200 }).toEqual(original[1]);
    expect(p).toEqual(before);
  });

  it('uses exact mixed-rate source clocks, including 29.97 DF and NDF', () => {
    const p = project();
    p.settings.fps = 30;
    const c = new Map([['r', evidence(raw(0), 5000, 30)], ['t', evidence(raw(18000, ntsc), 5000, 30)]]);
    expect(starts(success(plan(p, c)))).toEqual({ r: 100, t: 18118 });
    c.set('t', evidence(raw(17982, ntsc, true), 5000, 30));
    expect(starts(success(plan(p, c)))).toEqual({ r: 100, t: 18100 });
  });

  it('shifts the entire reference/target group from the earliest linked raw start, never clamps halves', () => {
    const p = linkedProject();
    const result = success(plan(p, clocks(1000, 850), {
      referenceClipId: 'ra', targetClipIds: ['ta', 't', 'ta'],
    }));
    expect(result.referenceCarrierId).toBe('r');
    expect(result.shiftedFrames).toBe(80);
    expect(result.targets).toEqual([{ requestedClipId: 'ta', carrierClipId: 't', rawStartFrame: -50,
      finalStartFrame: 30, offsetFrames: -170 }]);
    expect(starts(result)).toEqual({ r: 180, t: 30, ra: 170, ta: 0 });
    expect(result.moves).toHaveLength(4);
    expect(result.clips.find(c => c.id === 'ta')!.linkGroupId).toBe('target-group');
  });

  it('moves all manually linked non-clock partners while preserving offsets and absolute automation', () => {
    const p = linkedProject();
    const extra = clip('overlay', '__shape__', 'v3', 240, { type: 'shape', linkGroupId: 'target-group',
      motionX: [{ frame: 240, value: 0 }, { frame: 260, value: 50 }],
      opacityTrack: [{ frame: 240, value: 0 }, { frame: 260, value: 1 }] });
    p.timeline.clips.push(extra);
    const audio = p.timeline.clips.find(c => c.id === 'ta')!;
    audio.volumeDb = [{ frame: 170, value: -5 }, { frame: 190, value: 0 }];
    const result = success(plan(p));
    expect(starts(result)).toEqual({ r: 100, t: 350, ra: 90, ta: 320, overlay: 390 });
    const movedExtra = result.clips.find(c => c.id === 'overlay')!;
    expect(movedExtra.motionX).toBe(extra.motionX);
    expect(movedExtra.opacityTrack).toBe(extra.opacityTrack);
    expect(result.clips.find(c => c.id === 'ta')!.volumeDb).toBe(audio.volumeDb);
  });

  it('keeps unrelated same-spelled clip and group ids separate', () => {
    const p = project();
    p.timeline.clips[0].linkGroupId = 't';
    expect(starts(success(plan(p)))).toEqual({ r: 100, t: 350 });
  });

  it('accepts an unambiguous audio-only carrier from a verified video source', () => {
    const p = project();
    p.timeline.clips[1] = { ...p.timeline.clips[1], type: 'audio', trackId: 'a2' };
    expect(success(plan(p)).targets[0].carrierClipId).toBe('t');
    expect(starts(success(plan(p))).t).toBe(350);
  });

  it('rejects ambiguous/missing clocks, a target linked to reference and unusable source windows', () => {
    const p = linkedProject();
    refused(plan(p, clocks(), { targetClipIds: ['ra', 't'] }), 'linked-reference');
    refused(plan(p, clocks(), { targetClipIds: ['missing'] }), 'clip-not-found');
    refused(plan(p, clocks(), { targetClipIds: [] }), 'no-targets');
    p.media[1].startTimecode = '01:00:00:00';
    const c = clocks();
    c.delete('t');
    refused(plan(p, c), 'missing-clock');
    c.set('t', evidence({ frameCount: -1, rate: fps25, dropFrame: false }));
    refused(plan(p, c), 'missing-clock');
    p.timeline.clips.push(clip('another-video', 'u', 'v3', 300, { linkGroupId: 'target-group' }));
    refused(plan(p), 'ambiguous-clock');
    p.timeline.clips.pop();
    p.timeline.clips[1].inPoint = 4990;
    p.timeline.clips[1].outPoint = 5001;
    refused(plan(p), 'invalid-source');
    p.timeline.clips[1].outPoint = 5000;
    refused(plan(p), 'invalid-source'); // last visible frame would seek past end
    p.timeline.clips[1].inPoint = 0;
    p.timeline.clips[1].outPoint = 20;
    p.timeline.clips[1].speed = NaN;
    refused(plan(p), 'invalid-source');
    p.timeline.clips[1].speed = 2;
    refused(plan(p), 'speed-mismatch');
  });

  it('requires exact per-kind source duration, not stale imported duration or a tag', () => {
    const p = linkedProject();
    const c = clocks();
    // Import says 5000 project frames, but current file's video ends at 20.
    p.timeline.clips[1] = { ...p.timeline.clips[1], inPoint: 20, outPoint: 40 };
    c.set('t', evidence(raw(1250), 20));
    refused(plan(p, c), 'invalid-source');
    p.timeline.clips[1] = { ...p.timeline.clips[1], inPoint: 0, outPoint: 20 };
    const normal = evidence(raw(1250));
    // The video and overall asset are long, but its audio stream is shorter.
    c.set('t', { ...normal, audioDuration: { ticks: 10, timeBase: { numerator: 1, denominator: 25 } } });
    refused(plan(p, c), 'invalid-source');
    c.set('t', { ...normal, audioDuration: undefined });
    refused(plan(p, c), 'invalid-source');
    c.set('t', { ...normal, duration: { ticks: 10, timeBase: { numerator: 1, denominator: 25 } } });
    refused(plan(p, c), 'invalid-source');
    c.set('t', { ...normal, timecodeDuration: undefined });
    refused(plan(p, c), 'unverified-source');
    c.set('t', { ...normal, timecodeDuration: { ticks: 10, timeBase: { numerator: 1, denominator: 25 } } });
    refused(plan(p, c), 'invalid-source');
  });

  it('allows a quantized final project frame only if its actual visible source seek fits', () => {
    const p = project();
    p.settings.fps = 30;
    const t = p.timeline.clips[1];
    t.durationFrames = 4;
    t.outPoint = 4;
    p.media[1].duration = 4; // 3 frames at 25fps are 3.6 project frames at 30fps.
    const c = clocks();
    c.set('t', evidence(raw(1250), 3, 25));
    expect(success(plan(p, c)).changed).toBe(true);
    t.durationFrames = 5;
    t.outPoint = 5;
    p.media[1].duration = 5;
    refused(plan(p, c), 'invalid-source');
  });

  it('retains a separately sourced linked audio partner only with verified duration', () => {
    const p = linkedProject();
    p.media.push(media('external', { type: 'audio' }));
    p.timeline.clips.push(clip('external-audio', 'external', 'a2', 180, {
      type: 'audio', linkGroupId: 'target-group',
    }));
    const c = clocks();
    refused(plan(p, c), 'unverified-source');
    // Duration alone suffices for a partner; the video carrier supplies clock.
    const span = { ticks: 5000, timeBase: { numerator: 1, denominator: 25 } };
    c.set('external', { duration: span, audioDuration: span });
    expect(starts(success(plan(p, c)))['external-audio']).toBe(330);
  });

  it('permits an immovable reference as anchor but rejects any linked partner that must move on a lock', () => {
    const p = linkedProject();
    const v1 = p.timeline.tracks.find(t => t.id === 'v1')!;
    const a2 = p.timeline.tracks.find(t => t.id === 'a2')!;
    v1.locked = true;
    expect(success(plan(p)).shiftedFrames).toBe(0);
    refused(plan(p, clocks(1000, 850)), 'track-locked');
    v1.locked = false;
    a2.locked = true;
    const before = structuredClone(p);
    refused(plan(p), 'track-locked');
    expect(p).toEqual(before);
  });

  it('refuses new stationary and moved-target overlap on the same track, but allows touching edges', () => {
    const p = project();
    const other = clip('other', 'u', 'v2', 360);
    p.timeline.clips.push(other);
    const before = structuredClone(p);
    refused(plan(p), 'collision');
    expect(p).toEqual(before);
    other.startFrame = 370;
    expect(starts(success(plan(p))).t).toBe(350);
    p.timeline.clips[1].trackId = 'v1';
    refused(plan(p, clocks(1000, 1000)), 'collision');
    p.timeline.clips[1].trackId = 'v2';
    p.timeline.clips.pop();
    p.timeline.clips.push(clip('another', 'u', 'v2', 500));
    const c = clocks();
    c.set('u', evidence(raw(1255)));
    refused(plan(p, c, { targetClipIds: ['t', 'another'] }), 'collision');
  });

  it('checks linked partner and shifted-reference collisions before any placement', () => {
    const p = linkedProject();
    p.timeline.clips.push(clip('occupier', 'u', 'a2', 325, { type: 'audio' }));
    refused(plan(p), 'collision');
    p.timeline.clips.pop();
    p.timeline.clips.push(clip('ref-neighbor', 'u', 'v1', 180));
    refused(plan(p, clocks(1000, 850)), 'collision');
  });

  it('preserves prior same-delta overlaps and unrelated overlap without silently allowing a new collision', () => {
    const p = project();
    p.timeline.clips[1].linkGroupId = 'target-group';
    p.timeline.clips.push(
      clip('linked-shape', '__shape__', 'v2', 205, { type: 'shape', linkGroupId: 'target-group' }),
      clip('unrelated-a', 'u', 'v2', 500),
      clip('unrelated-b', 'u', 'v2', 505),
    );
    const result = success(plan(p));
    expect(starts(result)).toEqual({ r: 100, t: 350, 'linked-shape': 355, 'unrelated-a': 500, 'unrelated-b': 505 });
    const last = p.timeline.clips[p.timeline.clips.length - 1];
    last.startFrame = 360;
    refused(plan(p), 'collision');
  });

  it('rejects raw/final overflow, malformed frame positions and ambiguous duplicate identity', () => {
    const p = project();
    refused(plan(p, clocks(0, MAX_FRAME)), 'invalid-placement');
    refused(plan(p, clocks(Number.MAX_SAFE_INTEGER - 1, 0)), 'invalid-placement');
    p.timeline.clips[1].startFrame = 1.5;
    refused(plan(p), 'invalid-project');
    p.timeline.clips[1].startFrame = 200;
    p.timeline.clips.push({ ...p.timeline.clips[1] });
    refused(plan(p), 'invalid-project');
    p.timeline.clips.pop();
    p.settings.fps = 0;
    refused(plan(p), 'invalid-project');
  });

  it('does not fall back to main on missing scope, and duplicate ids in separate scopes stay scoped', () => {
    const p = project();
    p.timelines = { child: {
      ...p.timeline, clips: [clip('r', 'r', 'v1', 500), clip('t', 't', 'v2', 600)],
    } };
    refused(plan(p, clocks(), { scopeTimelineId: 'missing' }), 'invalid-scope');
    refused(plan(p, clocks(), { scopeTimelineId: 'constructor' }), 'invalid-scope');
    const result = success(plan(p, clocks(), { scopeTimelineId: 'child' }));
    expect(result.scopeTimelineId).toBe('child');
    expect(starts(result)).toEqual({ r: 500, t: 750 });
    expect(p.timeline.clips[1].startFrame).toBe(200);
    expect(p.timelines.child.clips[1].startFrame).toBe(600);
  });
});

describe('timecode plan scoped command contract', () => {
  it('returns an exact no-op clips reference, so a caller can avoid adding history', () => {
    const p = project();
    p.timeline.clips[1] = { ...p.timeline.clips[1], startFrame: 100 };
    const editor = new EditorController(p);
    const snapshot = editor.getProject();
    const result = success(plan(snapshot, clocks(1000, 1000)));
    expect(result.changed).toBe(false);
    expect(result.moves).toEqual([]);
    expect(result.clips).toBe(snapshot.timeline.clips);
    // Intended integration contract: only commit changed plans.
    if (result.changed) editor.execute(new ReplaceClipsCommand(result.clips, 'Synchronize', result.scopeTimelineId));
    expect(editor.canUndo()).toBe(false);
  });

  it('a changed plan is one scoped ReplaceClipsCommand with real undo/redo and no root edit', () => {
    const p = linkedProject();
    p.timelines = { child: { ...p.timeline, clips: p.timeline.clips.map(c => ({ ...c })) } };
    const editor = new EditorController(p);
    const before = editor.getProject();
    const result = success(plan(before, clocks(1000, 850), { scopeTimelineId: 'child' }));
    expect(result.changed).toBe(true);
    editor.execute(new ReplaceClipsCommand(result.clips, 'Synchronize', result.scopeTimelineId));
    expect(editor.getHistorySnapshot()).toHaveLength(1);
    expect(editor.getProject().timeline).toBe(before.timeline);
    expect(editor.getProject().timelines!.child.clips).toEqual(result.clips);
    expect(editor.undo()).toBe(true);
    expect(editor.getProject().timelines!.child.clips).toEqual(before.timelines!.child.clips);
    expect(editor.canUndo()).toBe(false);
    expect(editor.redo()).toBe(true);
    expect(editor.getProject().timelines!.child.clips).toEqual(result.clips);
  });
});
