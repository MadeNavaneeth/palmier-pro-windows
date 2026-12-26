/**
 * TranscriptSession / WordCutPlanner pure contracts (upstream PR #429):
 * the planner's gap-trimming ranges, word-span/match parsing, the snapshot
 * fingerprint's stale rules, and #146's per-clip word mapping reused here.
 */
import { describe, it, expect } from 'vitest';
import {
  CUT_AGGRESSIVENESS_KEPT_GAP_MS,
  hasSameWordMapping,
  mapSourceWordsToClip,
  msToFrames,
  normalizedWordMatch,
  parseWordMatches,
  parseWordSpans,
  buildSessionWords,
  resolveAutomaticTranscriptionTargets,
  snapshotTarget,
  wordCutRanges,
  type TranscriptTargetSnapshot,
} from './transcript-session';
import type { Clip, MediaAsset } from '../types/project';

function clip(partial: Partial<Clip>): Clip {
  return {
    id: 'c1', assetId: 'a1', type: 'audio', trackId: 'a1',
    startFrame: 900, durationFrames: 180, inPoint: 0, outPoint: 180,
    x: 0, y: 0, width: 0, height: 0, rotation: 0, scaleX: 1, scaleY: 1,
    opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false,
    ...partial,
  } as Clip;
}

function asset(partial: Partial<MediaAsset>): MediaAsset {
  return {
    id: 'a1', path: '/x.wav', filename: 'x.wav', type: 'audio',
    duration: 180, fileSize: 1, addedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  } as MediaAsset;
}

describe('wordCutRanges (upstream WordCutPlanner)', () => {
  const base = [
    { startFrame: 0, endFrame: 10 },
    { startFrame: 11, endFrame: 20 },
    { startFrame: 21, endFrame: 30 },
    { startFrame: 31, endFrame: 40 },
  ];
  const words = (selected: Set<number>) => base.map((w, i) => ({ ...w, selected: selected.has(i) }));

  it('cutSingleWord', () => {
    expect(wordCutRanges(words(new Set([1])), 0, 100, 6)).toEqual([{ start: 11, end: 20 }]);
  });

  it('cutContiguousRun', () => {
    expect(wordCutRanges(words(new Set([1, 2])), 0, 100, 6)).toEqual([{ start: 11, end: 30 }]);
  });

  it('cutNonAdjacentYieldsTwoRanges', () => {
    expect(wordCutRanges(words(new Set([0, 2])), 0, 100, 0)).toHaveLength(2);
  });

  it('cutOverlappingTimestamps', () => {
    const overlapping = [
      { startFrame: 0, endFrame: 10, selected: false },
      { startFrame: 9, endFrame: 20, selected: true },
      { startFrame: 19, endFrame: 30, selected: false },
    ];
    expect(wordCutRanges(overlapping, 0, 100, 6)).toEqual([{ start: 9, end: 20 }]);
  });

  it('keeps half the kept gap on each side of a run inside pauses', () => {
    // Selected word spans frames 24..36 with a 12-frame pause each side and
    // keepGap 6: the cut starts 3 frames into the leading pause (after the
    // previous word's end) and ends 3 frames before the next word.
    const run = [
      { startFrame: 0, endFrame: 12, selected: false },
      { startFrame: 24, endFrame: 36, selected: true },
      { startFrame: 48, endFrame: 60, selected: false },
    ];
    expect(wordCutRanges(run, 0, 100, 6)).toEqual([{ start: 15, end: 45 }]);
  });

  it('pause expansion is bounded by the latest preceding speech end', () => {
    // Unselected [0,40) and [10,20) overlap; selected [45,50), keepGap 6:
    // the cut starts 3 frames before the selected word (42), not 17 frames
    // into the earlier unselected word.
    const words = [
      { startFrame: 0, endFrame: 40, selected: false },
      { startFrame: 10, endFrame: 20, selected: false },
      { startFrame: 45, endFrame: 50, selected: true },
      { startFrame: 60, endFrame: 70, selected: false },
    ];
    expect(wordCutRanges(words, 0, 100, 6)).toEqual([{ start: 43, end: 57 }]);
  });

  it('a selected run ends at its maximum end frame', () => {
    // Selected [10,40) and [20,25), next word at 30: the cut must cover
    // frame 40 (the first word's end), not stop at the last row's end.
    const words = [
      { startFrame: 10, endFrame: 40, selected: true },
      { startFrame: 20, endFrame: 25, selected: true },
      { startFrame: 30, endFrame: 35, selected: false },
    ];
    expect(wordCutRanges(words, 10, 100, 0)).toEqual([{ start: 10, end: 40 }]);
  });

  it('alternating selections stay linear and exact', () => {
    // 2000 words, every other selected, keepGap 0: each selected word is
    // its own range. (The prefix-max rescan this replaced was quadratic
    // on exactly this shape; the ranges must be identical either way.)
    const alternating = Array.from({ length: 2000 }, (_, i) => ({
      startFrame: i * 10, endFrame: i * 10 + 5, selected: i % 2 === 0,
    }));
    const ranges = wordCutRanges(alternating, 0, 20000, 0);
    expect(ranges).toHaveLength(1000);
    expect(ranges[0]).toEqual({ start: 0, end: 10 });
    expect(ranges[999]).toEqual({ start: 19975, end: 19990 });
  });

  it('gap conversions follow upstream milliseconds', () => {
    expect(CUT_AGGRESSIVENESS_KEPT_GAP_MS).toEqual({ tight: 60, balanced: 150, loose: 320 });
    expect(msToFrames(150, 30)).toBe(5);
    expect(msToFrames(60, 30)).toBe(2);
  });
});

describe('word span/match parsing (upstream)', () => {
  it('parsesMixedSpans', () => {
    expect(parseWordSpans([3, [12, 18], 40])).toEqual([[3, 3], [12, 18], [40, 40]]);
  });

  it('parsesWordMatches', () => {
    expect(parseWordMatches(['Um,', ' uh ', 'HMM'])).toEqual(new Set(['um', 'uh', 'hmm']));
  });

  it('rejectsEmptyMatches', () => {
    expect(() => parseWordMatches(['...'])).toThrow('expected a non-empty word');
  });

  it('normalizes match tokens', () => {
    expect(normalizedWordMatch('  "Um." ')).toBe('um');
  });

  it('preserves interior punctuation on a long token (linear scan)', () => {
    const token = 'a' + ','.repeat(10000) + 'b';
    expect(normalizedWordMatch(token)).toBe(token);
    expect(normalizedWordMatch('..' + token + ',, ')).toBe(token);
  });
});

describe('word mapping snapshot (TranscriptSession fingerprint)', () => {
  const target = (partial: Partial<Clip> = {}): TranscriptTargetSnapshot =>
    snapshotTarget(clip(partial), asset({}));
  const session = (targets: TranscriptTargetSnapshot[], over: Partial<{ timelineId: string | null; fps: number }> = {}) => ({
    timelineId: null as string | null,
    fps: 30,
    targets,
    ...over,
  });

  it('ignores unrelated clip properties but not trim/speed/placement', () => {
    const base = session([target()]);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ volume: 0.5, opacity: 0.25 })] })).toBe(true);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ inPoint: 1 })] })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ outPoint: 179 })] })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ startFrame: 901 })] })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ durationFrames: 181 })] })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ speed: 2 })] })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [target({ assetId: 'a2' })] })).toBe(false);
    // A relinked source file (same asset id, new path) stales the mapping.
    expect(hasSameWordMapping(base, {
      timelineId: null, fps: 30,
      targets: [snapshotTarget(clip({}), asset({ path: '/other.wav' }))],
    })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 30, targets: [] })).toBe(false);
  });

  it('stales on fps or timeline change', () => {
    const base = session([target()]);
    expect(hasSameWordMapping(base, { timelineId: null, fps: 60, targets: [target()] })).toBe(false);
    expect(hasSameWordMapping(base, { timelineId: 'second', fps: 30, targets: [target()] })).toBe(false);
  });

  it('default speed snapshots as 1', () => {
    expect(target()).toMatchObject({ speed: 1, inPoint: 0, outPoint: 180 });
  });
});

describe('mapSourceWordsToClip (#146 mapping)', () => {
  it('maps through trim and clamps into the played range', () => {
    const trimmed = clip({ inPoint: 15, outPoint: 195 });
    const mapped = mapSourceWordsToClip(trimmed, [
      { word: 'gone', startSec: 0.0, endSec: 0.4 },
      { word: 'back.', startSec: 0.6, endSec: 1.0 },
    ], 30);
    expect(mapped).toEqual([{
      text: 'back.', startFrame: 903, endFrame: 915, sourceStartSec: 0.6, sourceEndSec: 1.0,
    }]);
  });

  it('rejects malformed source ranges before creating transcript rows', () => {
    const trimmed = clip({ inPoint: 15, outPoint: 195 });
    const mapped = mapSourceWordsToClip(trimmed, [
      { word: 'negative', startSec: -0.5, endSec: 0.6 },
      { word: 'crossing', startSec: 0.4, endSec: 0.7 },
      { word: 'reversed', startSec: 0.502, endSec: 0.501 },
    ], 30);
    expect(mapped).toEqual([{
      text: 'crossing', startFrame: 900, endFrame: 906,
      sourceStartSec: 0.4, sourceEndSec: 0.7,
    }]);
  });

  it('maps through speed', () => {
    const sped = clip({ startFrame: 0, durationFrames: 90, outPoint: 180, speed: 2 });
    const mapped = mapSourceWordsToClip(sped, [{ word: 'fast', startSec: 2.0, endSec: 2.5 }], 30);
    expect(mapped[0]).toMatchObject({ text: 'fast', startFrame: 30, endFrame: 38 });
  });
});

describe('buildSessionWords', () => {
  it('assigns no index to a word that rounds to an empty frame span', () => {
    const words = buildSessionWords(
      [{ clip: clip({ startFrame: 0 }), asset: asset({}) }],
      new Map([['a1', [
        { word: 'blip', startSec: 1.0, endSec: 1.01 },
        { word: 'real', startSec: 2.0, endSec: 2.5 },
      ]]]),
      30,
    );
    expect(words.map((w) => [w.index, w.text])).toEqual([[0, 'real']]);
  });
});

describe('resolveAutomaticTranscriptionTargets', () => {
  it('takes audio clips and unlinked video clips, skips the linked video side', () => {
    const audioAsset = asset({ id: 'aa.wav' });
    const videoAsset = asset({ id: 'vv.mp4', type: 'video', audioCodec: 'aac' });
    const audio = clip({ id: 'a1c', assetId: audioAsset.id, linkGroupId: 'g1' });
    const linkedVideo = clip({ id: 'v1c', assetId: videoAsset.id, type: 'video', trackId: 'v1', linkGroupId: 'g1' });
    const soloVideo = clip({ id: 'v2c', assetId: videoAsset.id, type: 'video', trackId: 'v1', startFrame: 2000 });
    const missing = clip({ id: 'm1', assetId: 'nope', startFrame: 3000 });
    const targets = resolveAutomaticTranscriptionTargets(
      [soloVideo, linkedVideo, audio, missing],
      [audioAsset, videoAsset],
    );
    expect(targets.map((t) => t.clip.id)).toEqual(['a1c', 'v2c']);
  });

  it('excludes a video asset known to have no audio', () => {
    const silentVideo = asset({ id: 'silent.mp4', type: 'video' });
    const clipOnly = clip({ id: 'sv', assetId: silentVideo.id, type: 'video', trackId: 'v1' });
    expect(resolveAutomaticTranscriptionTargets([clipOnly], [silentVideo])).toEqual([]);
  });
});
