/**
 * Caption planner coverage (#91): word-timestamp snapping, pause-aware
 * breaks, char budgets across lines, sentence-punctuation soft breaks, and
 * defensive input handling. These rules are the #91 lesson — cue boundaries
 * come from real word times, never character-count distribution.
 */
import { describe, it, expect } from 'vitest';
import {
  CAPTION_PLAN_LIMITS,
  normalizeCaptionPlanOptions,
  planCaptions,
  type WordTiming,
} from './planner';

function words(...entries: Array<[string, number, number]>): WordTiming[] {
  return entries.map(([word, startSec, endSec]) => ({ word, startSec, endSec }));
}

describe('planCaptions (#91)', () => {
  it('snaps cue boundaries to real word timestamps', () => {
    const cues = planCaptions(words(
      ['Hello', 0.0, 0.4],
      ['world', 0.5, 1.0],
    ), { maxCharsPerLine: 42, maxLines: 2 });

    expect(cues).toHaveLength(1);
    expect(cues[0]).toEqual({ startSec: 0.0, endSec: 1.0, text: 'Hello world' });
  });

  it('breaks at natural pauses above the threshold', () => {
    const cues = planCaptions(words(
      ['Welcome', 0.0, 0.5],
      ['back', 0.6, 1.0],
      ['Anyway', 5.0, 5.5], // 4s pause before this word
      ['again', 5.6, 6.0],
    ));

    expect(cues).toHaveLength(2);
    expect(cues[0]!.text).toBe('Welcome back');
    expect(cues[0]!.endSec).toBe(1.0);
    expect(cues[1]!.startSec).toBe(5.0);
  });

  it('enforces the per-caption char budget across lines', () => {
    const cues = planCaptions(words(
      ['one', 0.0, 0.2],
      ['two', 0.3, 0.5],
      ['three', 0.6, 0.8],
      ['four', 0.9, 1.1],
      ['five', 1.2, 1.4],
      ['six', 1.5, 1.7],
      ['seven', 1.8, 2.0],
      ['eight', 2.1, 2.3],
    ), { maxCharsPerLine: 10, maxLines: 2 }); // budget: 20 chars per caption

    for (const cue of cues) {
      const withoutBreaks = cue.text.replace('\n', ' ');
      expect(withoutBreaks.length).toBeLessThanOrEqual(20);
      expect(cue.text.split('\n').length).toBeLessThanOrEqual(2);
      for (const line of cue.text.split('\n')) {
        expect(line.length).toBeLessThanOrEqual(10);
      }
    }
    // All eight words survive somewhere.
    const allText = cues.map((c) => c.text.replace('\n', ' ')).join(' ');
    for (const w of ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']) {
      expect(allText).toContain(w);
    }
  });

  it('soft-breaks after sentence punctuation even under budget', () => {
    const cues = planCaptions(words(
      ['Stop.', 0.0, 0.4],
      ['Look.', 0.5, 0.9],
      ['Listen.', 1.0, 1.4],
    ));

    expect(cues).toHaveLength(3);
    expect(cues[0]!.text).toBe('Stop.');
  });

  it('never splits a word across captions', () => {
    const cues = planCaptions(words(
      ['extraordinarily', 0.0, 1.0],
      ['big', 1.1, 1.4],
    ), { maxCharsPerLine: 10, maxLines: 2 });

    expect(cues[0]!.text).toContain('extraordinarily');
    expect(cues.map((c) => c.text).join('|')).not.toMatch(/extraord\n|extraordinar\ny/);
  });

  it('handles empty and hostile input defensively', () => {
    expect(planCaptions([])).toEqual([]);
    expect(planCaptions([
      { word: '', startSec: 0, endSec: 1 },
      { word: 'ok', startSec: Number.NaN, endSec: 1 },
      { word: 'fine', startSec: 1, endSec: 2 },
    ])).toHaveLength(1);
  });

  it('drops negative and reversed word ranges without shifting valid cues', () => {
    expect(planCaptions(words(
      ['negative', -0.5, 0.1],
      ['first', 0.2, 0.4],
      ['reversed', 0.5, 0.3],
      ['second', 0.6, 0.8],
    ))).toEqual([{ startSec: 0.2, endSec: 0.8, text: 'first second' }]);
  });

  it('enforces a words-per-caption ceiling', () => {
    const cues = planCaptions(words(
      ['one', 0.0, 0.2],
      ['two', 0.3, 0.5],
      ['three', 0.6, 0.8],
      ['four', 0.9, 1.1],
      ['five', 1.2, 1.4],
      ['six', 1.5, 1.7],
    ), { maxWordsPerCue: 3 });

    expect(cues).toHaveLength(2);
    expect(cues[0]!.text.split(/\s+/)).toHaveLength(3);
    expect(cues[1]!.text.split(/\s+/)).toHaveLength(3);
    // Character budget still applies — a tiny words-per-cue cannot violate it silently.
    expect(cues[0]!.text).toBe('one two three');
  });

  it('normalizes a plan request: rounds counts, drops absurd values', () => {
    expect(normalizeCaptionPlanOptions({
      maxWordsPerCue: 4.4,
      maxCharsPerLine: 200,
      maxLines: 0,
      pauseBreakSec: 0.75,
    })).toEqual({ maxWordsPerCue: 4, pauseBreakSec: 0.75 });
    expect(normalizeCaptionPlanOptions(undefined)).toEqual({});
    expect(normalizeCaptionPlanOptions({ maxLines: Number.NaN })).toEqual({});
  });

  it('keeps closeGapSec fractional and in range, drops absurd values (#510)', () => {
    // 0 is a real request (disables gap closing and the final hold), and
    // fractional budgets like upstream's old 0.25s default must survive.
    expect(normalizeCaptionPlanOptions({ closeGapSec: 0 })).toEqual({ closeGapSec: 0 });
    expect(normalizeCaptionPlanOptions({ closeGapSec: 0.25 })).toEqual({ closeGapSec: 0.25 });
    expect(normalizeCaptionPlanOptions({ closeGapSec: 2.1 })).toEqual({});
    expect(normalizeCaptionPlanOptions({ closeGapSec: -0.1 })).toEqual({});
  });

  it('normalized options stay inside the documented limits', () => {
    for (const field of Object.keys(CAPTION_PLAN_LIMITS) as Array<keyof typeof CAPTION_PLAN_LIMITS>) {
      const { min, max } = CAPTION_PLAN_LIMITS[field];
      const atMin = normalizeCaptionPlanOptions({ [field]: min });
      const atMax = normalizeCaptionPlanOptions({ [field]: max });
      expect(atMin[field], field).toBe(min);
      expect(atMax[field], field).toBe(max);
    }
  });

  it('words-per-caption composes with pauses and sentence breaks', () => {
    const cues = planCaptions(words(
      ['Hello', 0.0, 0.3],
      ['world.', 0.4, 0.7],
      ['Next', 0.8, 1.0],
      ['sentence', 1.1, 1.4],
    ), { maxWordsPerCue: 10 });

    // Sentence break still fires even though words budget would allow all four together.
    expect(cues).toHaveLength(2);
    expect(cues[0]!.text).toBe('Hello world.');
  });

  it('plans a very large transcript in linear time (#372)', () => {
    // Continuous speech with no sentence punctuation or pauses and a budget
    // large enough to hold the whole transcript in one cue: the bucket then
    // grows with the input, so a per-word re-pack of the bucket (the old
    // fits check) is quadratic here — 20k words took seconds — while the
    // incremental packing-length check stays O(1) per word. The bound is
    // deliberately generous (post-fix runs take single-digit ms), following
    // the timing-guard pattern in visible-clips.test.ts.
    const N = 20000;
    const big: WordTiming[] = Array.from({ length: N }, (_, i) => ({
      word: 'word',
      startSec: i * 0.4,
      endSec: i * 0.4 + 0.3,
    }));

    const started = performance.now();
    const cues = planCaptions(big, { maxCharsPerLine: 100000, maxLines: 100000 });
    const elapsedMs = performance.now() - started;

    expect(cues).toHaveLength(1);
    expect(cues[0]!.startSec).toBe(0);
    expect(cues[0]!.endSec).toBe((N - 1) * 0.4 + 0.3);
    expect(cues[0]!.text.split(' ')).toHaveLength(N);
    expect(elapsedMs).toBeLessThan(1000);
  });
});


