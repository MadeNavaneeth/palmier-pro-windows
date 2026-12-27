import { describe, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { EditorController } from '../editor/controller';
import { MAX_FRAME } from '../utils/safe-number';
import { hashSlipSourceIdentity, slipPreviewFrames, slipPreviewSeekSeconds, slipPreviewTarget, slipSourceIdentityMaterial } from './slip-preview';

const clip = { startFrame: 100, inPoint: 30, outPoint: 130, durationFrames: 100 };
const framePair = (first: number, last: number) => ({ firstSourceFrame: first, lastSourceFrame: last });

function linked() {
  const controller = new EditorController();
  controller.addMedia({
    id: 'av', path: '/test/av.mp4', filename: 'av.mp4', type: 'video',
    duration: 300, fps: 60, audioCodec: 'aac', fileSize: 1,
    addedAt: '2026-12-27T00:00:00Z',
  });
  const video = controller.addClip({ assetId: 'av', trackId: 'v1', startFrame: 100, durationFrames: 100 });
  const audio = controller.getClips().find(c => c.type === 'audio')!.id;
  controller.trimClip(video, 30, 130);
  return { controller, video, audio };
}

describe('slip two-up source selection', () => {
  it('uses the real linked planner, zero-delta and a linked video when dragging audio', () => {
    const { controller: c, video, audio } = linked();
    const target = (id: string, delta: number, linked = true) =>
      slipPreviewTarget(id, linked, c.getClips(), c.getMedia(), c.planClipSlip(id, delta, linked));
    expect(target(video, 0)).toEqual({ clipId: video, assetId: 'av', ...framePair(30, 129) });
    expect(target(video, 10)).toEqual({ clipId: video, assetId: 'av', ...framePair(20, 119) });
    expect(target(audio, 10)).toEqual({ clipId: video, assetId: 'av', ...framePair(20, 119) });
    expect(target(audio, 10, false)).toBeNull();
    expect(target(video, 10, false)).toEqual({ clipId: video, assetId: 'av', ...framePair(20, 119) });
  });

  it('keeps an unchanged visual partner when only another member crosses a source frame', () => {
    const { controller: c, video, audio } = linked();
    const target = slipPreviewTarget(audio, true, c.getClips(), c.getMedia(), {
      status: 'ready', deltaFrames: 1, windows: [{ clipId: audio, inPoint: 29, outPoint: 129 }],
    });
    expect(target).toEqual({ clipId: video, assetId: 'av', ...framePair(30, 129) });
  });

  it('accepts generated videos, but not static/compound, duplicate or refused targets', () => {
    const { controller: c, video } = linked();
    const plan = c.planClipSlip(video, 10);
    const clips = c.getClips();
    const media = c.getMedia();
    const replaceType = (type: 'generated' | 'title' | 'compound') =>
      clips.map(clip => clip.id === video ? { ...clip, type } : clip);
    expect(slipPreviewTarget(video, true, replaceType('generated'), media, plan)?.clipId).toBe(video);
    expect(slipPreviewTarget(video, true, replaceType('title'), media, plan)).toBeNull();
    expect(slipPreviewTarget(video, true, replaceType('compound'), media, plan)).toBeNull();
    expect(slipPreviewTarget(video, true, [...clips, clips[0]], media, plan)).toBeNull();
    expect(slipPreviewTarget(video, true, clips, [...media, media[0]], plan)).toBeNull();
    expect(slipPreviewTarget(video, true, clips, media, {
      status: 'refused', reason: 'track-locked',
    })).toBeNull();
  });
});

describe('slip source identity digest', () => {
  it('agrees between WebCrypto and Node and distinguishes relinks with reused IDs and timestamps', async () => {
    const { controller: c, video } = linked();
    const clip = c.getClips().find(clip => clip.id === video)!;
    const asset = c.getMedia()[0];
    const material = slipSourceIdentityMaterial(null, clip, asset, 30);
    const digest = await hashSlipSourceIdentity(material);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).toBe(createHash('sha256').update(material, 'utf8').digest('hex'));
    expect(await hashSlipSourceIdentity(slipSourceIdentityMaterial(null, clip, { ...asset, path: '/test/other.mp4' }, 30)))
      .not.toBe(digest);
    expect(await hashSlipSourceIdentity(slipSourceIdentityMaterial(null, { ...clip, inPoint: clip.inPoint + 1 }, asset, 30)))
      .not.toBe(digest);
  });
});

describe('slip two-up source clocks', () => {
  it('shows the consumed source span, not stale stored out or the last retimed sample', () => {
    expect(slipPreviewFrames(clip, 20, 300)).toEqual(framePair(20, 119));
    expect(slipPreviewFrames({ ...clip, speed: 2 }, 20, 300)).toEqual(framePair(20, 219));
    expect(slipPreviewFrames({ ...clip, outPoint: 31, durationFrames: 1, speed: 0.25 }, 20, 300))
      .toEqual(framePair(20, 20));
    expect(slipPreviewFrames({ ...clip, outPoint: 33, durationFrames: 5, speed: 0.5 }, 20, 300))
      .toEqual(framePair(20, 22));
  });

  it('rejects malformed, fractional, out-of-range or floating-point EOF source positions', () => {
    for (const first of [NaN, Infinity, -1, 0.1, MAX_FRAME + 1]) {
      expect(slipPreviewFrames(clip, first, 300)).toBeNull();
    }
    expect(slipPreviewFrames(clip, 201, 300)).toBeNull();
    expect(slipPreviewFrames({ ...clip, outPoint: 301 }, 20, 300)).toBeNull();
    expect(slipPreviewFrames({ ...clip, speed: Number.MAX_VALUE }, 20, 300)).toBeNull();
    expect(slipPreviewFrames({
      ...clip, inPoint: 10, outPoint: 11, durationFrames: 5, speed: 0.24999999999999997,
    }, 11, 12)).toBeNull();
  });

  it('seeks with project fps and clamps to last readable source instant', () => {
    expect(slipPreviewSeekSeconds(20, { duration: 300, fps: 60 }, 30)).toBe(20 / 30);
    expect(slipPreviewSeekSeconds(299, { duration: 300, fps: 24 }, 30)).toBe(10 - 1 / 24);
    for (const frame of [300, NaN, -1, 1.5, MAX_FRAME + 1]) {
      expect(slipPreviewSeekSeconds(frame, { duration: 300, fps: 60 }, 30)).toBeNull();
    }
    expect(slipPreviewSeekSeconds(0, { duration: 0 }, 30)).toBeNull();
    expect(slipPreviewSeekSeconds(0, { duration: 300 }, NaN)).toBeNull();
    expect(slipPreviewSeekSeconds(1, { duration: 2, fps: 1e12 }, 20_000)).toBeNull();
  });
});
