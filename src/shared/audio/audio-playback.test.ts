import { describe, it, expect } from 'vitest';
import { computeAudioPlan } from './audio-playback';
import type { Clip } from '../types/project';

const fps = 30;

function clip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c', assetId: 'a', type: 'audio', trackId: 'a1',
    startFrame: 300, durationFrames: 100, inPoint: 0, outPoint: 100,
    x: 0, y: 0, width: 1, height: 1, rotation: 0, scaleX: 1, scaleY: 1,
    opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false,
    ...overrides,
  };
}

const base = {
  tracks: [{ id: 'a1', visible: true }],
  assets: [{ id: 'a', path: 'C:/m/a.mp3' }],
  playbackRate: 1,
  fps,
};

describe('computeAudioPlan (preview audio)', () => {
  it('includes active unmuted audio with the correct source offset', () => {
    const entries = computeAudioPlan({
      ...base,
      clips: [clip({ inPoint: 30 })],
      playhead: 330, // 1s into the clip
    });
    // inPoint 30f (1s) + 1s into the clip = 2s of source.
    expect(entries).toEqual([
      {
        voiceId: JSON.stringify(['a1', 'c']), path: 'C:/m/a.mp3',
        sourceTimeSec: 2, sourcePlaybackRate: 1, volume: 1, pan: 0, eq: null,
        compressor: null, noiseReduction: null,
      },
    ]);
  });

  it('keeps simultaneous source-file uses distinct by rendered occurrence, including repeated leaf IDs', () => {
    const first = clip({ id: 'leaf', trackId: 'outer-a/#a1', inPoint: 30, speed: 1, volume: .25, pan: -1 });
    const second = clip({ id: 'leaf', trackId: 'outer-b/#a1', inPoint: 90, speed: 2, volume: .75, pan: 1 });
    const tracks = [first, second].map(({ trackId: id }) => ({ id, visible: true }));
    const plan = computeAudioPlan({ ...base, clips: [first, second], tracks, playhead: 330 });
    expect(plan.map(({ voiceId, path, sourceTimeSec, sourcePlaybackRate, volume, pan }) =>
      [voiceId, path, sourceTimeSec, sourcePlaybackRate, volume, pan])).toEqual([
      [JSON.stringify([first.trackId, first.id]), base.assets[0].path, 2, 1, .25, -1],
      [JSON.stringify([second.trackId, second.id]), base.assets[0].path, 5, 2, .75, 1],
    ]);
    expect(computeAudioPlan({ ...base, clips: [second, first], tracks, playhead: 330 })
      .map(({ voiceId }) => voiceId)).toEqual([plan[1].voiceId, plan[0].voiceId]);
  });

  it.each([[2, 3], [0.5, 1.5], [1, 2], [0, 2], [Number.NaN, 2]])(
    'maps clip speed %s to the source clock',
    (speed, expected) => {
      const [entry] = computeAudioPlan({
        ...base, clips: [clip({ inPoint: 30, outPoint: 150, speed })], playhead: 330,
      });
      expect(entry?.sourceTimeSec).toBe(expected);
      expect(entry?.sourcePlaybackRate).toBe(Number.isFinite(speed) && speed > 0 ? speed : 1);
    },
  );
  it.each([-1, -2, 0.5, 2])('is silent at unsupported transport rate %s', (playbackRate) => {
    expect(computeAudioPlan({ ...base, clips: [clip()], playhead: 330, playbackRate })).toEqual([]);
  });

  it('carries noise reduction when set (#165), null when off or hostile', () => {
    const active = computeAudioPlan({
      ...base,
      clips: [clip({ noiseReduction: 60 })],
      playhead: 320,
    });
    expect(active[0].noiseReduction).toBe(60);

    const off = computeAudioPlan({ ...base, clips: [clip()], playhead: 320 });
    expect(off[0].noiseReduction).toBeNull();

    const zero = computeAudioPlan({
      ...base,
      clips: [clip({ noiseReduction: 0 })],
      playhead: 320,
    });
    expect(zero[0].noiseReduction).toBeNull();

    const hostile = computeAudioPlan({
      ...base,
      clips: [clip({ noiseReduction: 150 as never })],
      playhead: 320,
    });
    expect(hostile[0].noiseReduction).toBeNull();
  });

  it('carries a compressor when active (#158), null at ratio 1', () => {
    const active = computeAudioPlan({
      ...base,
      clips: [clip({ compressor: { thresholdDb: -18, ratio: 3, attackMs: 20, releaseMs: 250, makeupDb: 0 } })],
      playhead: 320,
    });
    expect(active[0].compressor).toMatchObject({ thresholdDb: -18, ratio: 3 });

    const off = computeAudioPlan({
      ...base,
      clips: [clip({ compressor: { thresholdDb: -18, ratio: 1, attackMs: 20, releaseMs: 250, makeupDb: 0 } })],
      playhead: 320,
    });
    expect(off[0].compressor).toBeNull();
  });

  it('carries a three-band EQ when set (#158), null when neutral', () => {
    const equalized = computeAudioPlan({
      ...base,
      clips: [clip({ eqLowDb: 6, eqMidDb: -2, eqHighDb: 3 })],
      playhead: 320,
    });
    expect(equalized[0].eq).toEqual({ lowDb: 6, midDb: -2, highDb: 3 });

    const neutral = computeAudioPlan({
      ...base,
      clips: [clip({ eqLowDb: 0, eqMidDb: 0, eqHighDb: 0 })],
      playhead: 320,
    });
    expect(neutral[0].eq).toBeNull();
  });

  it('excludes muted clips, muted tracks, and offline sources', () => {
    const clips = [
      clip({ id: 'c-muted', muted: true }), // clip mute
      clip({ id: 'c-track-muted', trackId: 'a0' }), // on an audible-off track
      clip({ id: 'c-offline', assetId: 'gone' }), // file missing
      clip({ id: 'c-ok', assetId: 'x' }),
    ];
    const entries = computeAudioPlan({
      tracks: [
        { id: 'a1', visible: true },
        { id: 'a0', visible: false },
      ],
      assets: [
        { id: 'a', path: 'C:/a.mp3' },
        { id: 'b', path: 'C:/b.mp3' },
        { id: 'gone', path: 'D:/gone.mp3' },
        { id: 'x', path: 'C:/x.mp3' },
      ],
      offlinePaths: new Set(['D:/gone.mp3']),
      clips,
      playbackRate: 1,
      fps,
      playhead: 350,
    });
    expect(entries.map((e) => e.path)).toEqual(['C:/x.mp3']);
  });

  it('is silent during shuttle rates and outside clip spans', () => {
    const input = { ...base, clips: [clip()], playhead: 320 };
    expect(computeAudioPlan({ ...input, playbackRate: 2 })).toEqual([]);
    expect(computeAudioPlan({ ...input, playhead: 200 })).toEqual([]); // before
    expect(computeAudioPlan({ ...input, playhead: 500 })).toEqual([]); // after
  });

  it('clamps volume into [0,1]', () => {
    const entries = computeAudioPlan({
      ...base,
      clips: [clip({ volume: 7 })],
      playhead: 320,
    });
    expect(entries[0].volume).toBe(1);
  });

  it('uses an active volumeDb track instead of the static field (#535/#539-#541)', () => {
    const entries = computeAudioPlan({
      ...base,
      clips: [clip({
        volume: 0.1, // must be ignored while the track is active
        volumeDb: [{ frame: 300, value: 0 }, { frame: 330, value: -60 }],
      })],
      playhead: 300, // clip's own startFrame — first keyframe, 0 dB = unity gain
    });
    expect(entries[0].volume).toBeCloseTo(1, 5);
  });

  it('applies head and tail fades to an active clip at absolute timeline frames', () => {
    const faded = clip({ inPoint: 30, outPoint: 130, volume: 0.8, fadeInFrames: 20, fadeOutFrames: 20 });
    const at = (playhead: number) => computeAudioPlan({ ...base, clips: [faded], playhead });
    expect(at(299)).toEqual([]);
    expect(at(300)[0].volume).toBe(0);
    expect(at(300)[0].sourceTimeSec).toBe(1);
    expect(at(310)[0].volume).toBeCloseTo(0.4, 6);
    expect(at(320)[0].volume).toBe(0.8);
    expect(at(380)[0].volume).toBe(0.8);
    expect(at(390)[0].volume).toBeCloseTo(0.4, 6);
    expect(at(399)[0].volume).toBeCloseTo(0.04, 6);
    expect(at(400)).toEqual([]);
  });

  it.each([0.5, 1, 2])('uses the same timeline fade at clip speed %s regardless of source trim', (speed) => {
    const faded = clip({ inPoint: 90, outPoint: 90 + Math.round(100 * speed), speed,
      fadeInFrames: 20, fadeOutFrames: 20 });
    expect(computeAudioPlan({ ...base, clips: [faded], playhead: 310 })[0].volume).toBeCloseTo(0.5, 6);
    expect(computeAudioPlan({ ...base, clips: [faded], playhead: 390 })[0].volume).toBeCloseTo(0.5, 6);
  });

  it('fades the authoritative dB track without clamping a boosted gain or reviving the static field', () => {
    const faded = clip({ volume: 0.1, volumeDb: [{ frame: 300, value: 12 }, { frame: 400, value: 12 }],
      fadeInFrames: 20, fadeOutFrames: 20 });
    const at = (playhead: number) => computeAudioPlan({ ...base, clips: [faded], playhead })[0].volume;
    expect(at(300)).toBe(0);
    expect(at(310)).toBeCloseTo(Math.pow(10, 12 / 20) * 0.5, 6);
    expect(at(310)).toBeGreaterThan(1);
    expect(at(350)).toBeCloseTo(Math.pow(10, 12 / 20), 6);
    expect(at(390)).toBeCloseTo(Math.pow(10, 12 / 20) * 0.5, 6);
  });

  it('multiplies warned legacy overlapping audio fades, matching serial export afade filters', () => {
    const faded = clip({ durationFrames: 30, outPoint: 30, volume: 0.8, fadeInFrames: 24, fadeOutFrames: 24 });
    expect(computeAudioPlan({ ...base, clips: [faded], playhead: 315 })[0].volume).toBeCloseTo(0.3125, 6);
  });

  it('allows the resolved gain to exceed 1 for a positive-dB boost track', () => {
    const entries = computeAudioPlan({
      ...base,
      clips: [clip({ volumeDb: [{ frame: 300, value: 6 }, { frame: 330, value: 6 }] })],
      playhead: 315,
    });
    expect(entries[0].volume).toBeGreaterThan(1);
  });
});
