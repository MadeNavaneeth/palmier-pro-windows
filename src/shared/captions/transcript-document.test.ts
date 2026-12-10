/**
 * Grouped transcript document derivation (upstream PR #504 primary
 * source, Windows session adaptation): upstream segmentRows rules over
 * SessionWord rows — gap over one second, sentence-end flush, 48-word
 * cap, per-clip runs — plus the stale-session reasons the read-only
 * seam reports instead of serving rows from a moved timeline.
 */
import { describe, expect, it } from 'vitest';
import {
  groupSessionWordsIntoPhrases,
  staleReasonForTranscriptSession,
  TRANSCRIPT_PHRASE_MAX_WORDS,
} from './transcript-document';
import { snapshotTarget, type SessionWord } from './transcript-session';
import type { Clip, MediaAsset } from '../types/project';

function word(partial: Partial<SessionWord>): SessionWord {
  return {
    index: 0,
    clipId: 'clip-1',
    trackId: 'track-1',
    assetId: 'asset-1',
    text: 'word',
    startFrame: 0,
    endFrame: 10,
    sourceStartSec: 0,
    sourceEndSec: 0.3,
    ...partial,
  };
}

function run(start: number, texts: string[], step = 20): SessionWord[] {
  return texts.map((text, i) => word({
    index: i,
    text,
    startFrame: start + i * step,
    endFrame: start + i * step + 10,
  }));
}

describe('groupSessionWordsIntoPhrases (upstream segmentRows)', () => {
  it('keeps one phrase per sentence, rows in timeline order with upstream ids', () => {
    const rows = groupSessionWordsIntoPhrases(
      [...run(0, ['Hello', 'world.']), ...run(40, ['Next', 'line?'], 20).map((w, i) => ({ ...w, index: 2 + i }))],
      30,
    );
    expect(rows).toEqual([
      { id: 'clip-1:0:0', clipId: 'clip-1', text: 'Hello world.', startFrame: 0, endFrame: 30 },
      { id: 'clip-1:1:40', clipId: 'clip-1', text: 'Next line?', startFrame: 40, endFrame: 70 },
    ]);
  });

  it('flushes after ! and ? as well as .', () => {
    const rows = groupSessionWordsIntoPhrases(run(0, ['Stop!', 'Go?', 'Wait']), 30);
    expect(rows.map((r) => r.text)).toEqual(['Stop!', 'Go?', 'Wait']);
  });

  it('breaks on a gap strictly over one second (fps frames), not at exactly one', () => {
    // fps=30: gap of 30 frames (second word starts 40 after first ends at 10)
    // is not over the threshold; 31 frames is.
    const atThreshold = groupSessionWordsIntoPhrases([
      word({ text: 'a', startFrame: 0, endFrame: 10 }),
      word({ index: 1, text: 'b', startFrame: 40, endFrame: 50 }),
    ], 30);
    expect(atThreshold).toHaveLength(1);

    const overThreshold = groupSessionWordsIntoPhrases([
      word({ text: 'a', startFrame: 0, endFrame: 10 }),
      word({ index: 1, text: 'b', startFrame: 41, endFrame: 51 }),
    ], 30);
    expect(overThreshold.map((r) => r.text)).toEqual(['a', 'b']);
  });

  it('does not break on overlapping or adjacent words', () => {
    const rows = groupSessionWordsIntoPhrases([
      word({ text: 'a', startFrame: 0, endFrame: 20 }),
      word({ index: 1, text: 'b', startFrame: 15, endFrame: 30 }),
      word({ index: 2, text: 'c', startFrame: 30, endFrame: 40 }),
    ], 30);
    expect(rows.map((r) => r.text)).toEqual(['a b c']);
  });

  it('caps a run at 48 words', () => {
    const words = Array.from({ length: TRANSCRIPT_PHRASE_MAX_WORDS + 1 }, (_, i) =>
      word({ index: i, text: `w${i}`, startFrame: i * 10, endFrame: i * 10 + 5 }));
    const rows = groupSessionWordsIntoPhrases(words, 30);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text.split(' ')).toHaveLength(48);
    expect(rows[1]).toMatchObject({ id: 'clip-1:1:480', text: 'w48' });
  });

  it('never spans two clips, and the phrase index resets per clip', () => {
    const rows = groupSessionWordsIntoPhrases([
      word({ text: 'First', startFrame: 0, endFrame: 10 }),
      word({ index: 1, clipId: 'clip-2', text: 'Second', startFrame: 15, endFrame: 25 }),
      word({ index: 2, clipId: 'clip-2', text: 'clip.', startFrame: 30, endFrame: 40 }),
    ], 30);
    expect(rows.map((r) => [r.id, r.clipId, r.text])).toEqual([
      ['clip-1:0:0', 'clip-1', 'First'],
      ['clip-2:0:15', 'clip-2', 'Second clip.'],
    ]);
  });

  it('sorts rows by (startFrame, id) across clips', () => {
    const rows = groupSessionWordsIntoPhrases([
      word({ clipId: 'late', text: 'Later', startFrame: 300, endFrame: 310 }),
      word({ index: 1, clipId: 'early', text: 'Earlier', startFrame: 0, endFrame: 10 }),
    ], 30);
    expect(rows.map((r) => r.clipId)).toEqual(['early', 'late']);
  });

  it('skips blank words and returns nothing for none', () => {
    expect(groupSessionWordsIntoPhrases([], 30)).toEqual([]);
    expect(groupSessionWordsIntoPhrases([word({ text: '  ' })], 30)).toEqual([]);
  });
});

describe('staleReasonForTranscriptSession', () => {
  const clip = {
    id: 'clip-1', assetId: 'asset-1', type: 'audio', trackId: 'track-1',
    startFrame: 0, durationFrames: 300, inPoint: 0, outPoint: 300,
  } as Clip;
  const asset = { id: 'asset-1', path: '/a.wav' } as MediaAsset;
  const targets = [snapshotTarget(clip, asset)];
  const session = { documentEpoch: 3, timelineId: null, fps: 30, targets };
  const current = { documentEpoch: 3, timelineId: null, fps: 30, targets };

  it('accepts a session that still matches document, timeline, and mapping', () => {
    expect(staleReasonForTranscriptSession(session, current)).toBeNull();
  });

  it('names a foreign document epoch', () => {
    expect(staleReasonForTranscriptSession(session, { ...current, documentEpoch: 4 }))
      .toBe('stale-document');
  });

  it('names a different timeline', () => {
    expect(staleReasonForTranscriptSession(session, { ...current, timelineId: 'seq-1' }))
      .toBe('stale-timeline');
  });

  it('names moved sources as a stale mapping', () => {
    const moved = snapshotTarget({ ...clip, startFrame: 30 }, asset);
    expect(staleReasonForTranscriptSession(session, { ...current, targets: [moved] }))
      .toBe('stale-mapping');
    expect(staleReasonForTranscriptSession(session, { ...current, fps: 60 }))
      .toBe('stale-mapping');
  });
});
