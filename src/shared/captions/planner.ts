/**
 * Caption planning from word timings (#91).
 *
 * The failure mode upstream reported was captions distributed by character
 * count — text drifting off-sync with speech because cue boundaries ignored
 * where words actually begin and end. This planner takes word-level timings
 * (from ANY transcription source: cloud API, local whisper, manual) and
 * produces cues that:
 *
 *   1. snap start/end to the first/last word's real timestamps;
 *   2. break at natural pauses (inter-word silence above a threshold);
 *   3. respect a per-caption character budget across up to N lines;
 *   4. never split a word.
 *
 * Pure and engine-agnostic: whatever produces `WordTiming[]`, the cue math
 * lives here and is unit-tested against broadcast-style defaults
 * (42 chars/line, 2 lines — the Netflix/CEA-608-inspired norm).
 */

export interface WordTiming {
  /** The word, without surrounding whitespace. */
  word: string;
  startSec: number;
  endSec: number;
}

/** Validate before timeline conversion, which can hide an invalid range. */
export function isValidWordTiming(word: Pick<WordTiming, 'startSec' | 'endSec'>): boolean {
  return Number.isFinite(word.startSec) && Number.isFinite(word.endSec)
    && word.startSec >= 0 && word.endSec >= word.startSec;
}

export interface CaptionCue {
  startSec: number;
  endSec: number;
  /**
   * Cue text with '\n' line breaks already placed at balanced points, ready
   * for a multi-line text overlay.
   */
  text: string;
}

export interface CaptionPlanOptions {
  /** Max characters per line. Default 42. */
  maxCharsPerLine?: number;
  /** Max lines per caption. Default 2. */
  maxLines?: number;
  /** Max words per caption. Default unlimited (unset). */
  maxWordsPerCue?: number;
  /** Inter-word silence (sec) that forces a caption break. Default 0.6. */
  pauseBreakSec?: number;
  /**
   * Close-gaps budget (sec; upstream #510): a caption is extended across a
   * following gap of at most this long, and the final generated caption is
   * held for up to this long past its last word (capped at the timeline
   * end). Default 0.5; 0 disables both. The option is carried here so every
   * generation surface narrows it the same way; the frame-domain adjustment
   * itself lives with placement in apply.ts, where fps and the pre-caption
   * timeline end are known.
   */
  closeGapSec?: number;
}

/** Upstream CaptionGapSettings.default after PR #510 (was 0.25s). */
export const CAPTION_CLOSE_GAP_DEFAULT_SEC = 0.5;

const DEFAULTS = {
  maxCharsPerLine: 42,
  maxLines: 2,
  pauseBreakSec: 0.6,
} as const;

/**
 * Accepted ranges for the user-facing caption controls (#91: "no
 * words-per-caption control"). The Inspector/Agent boundary narrows against
 * these exactly, and the defaults equal broadcast convention (42 chars/line,
 * 2 lines) so an untouched control set produces what the planner always did.
 */
export const CAPTION_PLAN_LIMITS = {
  maxCharsPerLine: { min: 10, max: 80 },
  maxLines: { min: 1, max: 4 },
  maxWordsPerCue: { min: 1, max: 20 },
  pauseBreakSec: { min: 0.1, max: 3 },
  // Upstream CaptionGapSettings.maximumGapRange (0...2 seconds).
  closeGapSec: { min: 0, max: 2 },
} as const;

export type CaptionPlanField = keyof typeof CAPTION_PLAN_LIMITS;

/**
 * Narrow a partial plan request to finite, in-range values.
 *
 * Fields are dropped rather than clamped when unusable, matching the color
 * grade and EQ patches: "present but absurd" must not silently become a
 * boundary value. `planCaptions` then mixes whatever survives over its
 * defaults.
 */
export function normalizeCaptionPlanOptions(
  input: Partial<CaptionPlanOptions> | undefined,
): Partial<CaptionPlanOptions> {
  if (!input) return {};
  const out: Partial<CaptionPlanOptions> = {};
  for (const field of Object.keys(CAPTION_PLAN_LIMITS) as CaptionPlanField[]) {
    const value = input[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const { min, max } = CAPTION_PLAN_LIMITS[field];
    if (value < min || value > max) continue;
    // Character/line/word budgets are counts; a fractional count would make
    // the packing math read "2.5 lines", so round to the nearest integer.
    out[field] = field === 'pauseBreakSec' || field === 'closeGapSec' ? value : Math.round(value);
  }
  return out;
}

/** Greedy line packing: fill lines up to maxChars, never splitting words. */
function packLines(words: string[], maxChars: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Plan caption cues from timed words.
 *
 * Words are assumed sorted by startSec; out-of-order entries are sorted here
 * defensively. Non-finite, negative, or reversed timings drop the word
 * rather than corrupting neighbors.
 */
export function planCaptions(
  words: readonly WordTiming[],
  options: CaptionPlanOptions = {},
): CaptionCue[] {
  const { maxCharsPerLine, maxLines, maxWordsPerCue, pauseBreakSec } = { ...DEFAULTS, ...options };

  const clean = words
    .map((w) => ({ ...w, word: w.word.trim() }))
    .filter((w) => w.word.length > 0 && isValidWordTiming(w))
    .sort((a, b) => a.startSec - b.startSec);

  const cues: CaptionCue[] = [];
  let bucket: WordTiming[] = [];

  // Incremental equivalent of deciding `fits(bucket + word)` by re-running
  // packLines over the whole bucket for every word (upstream PR #372: large
  // caption jobs must not re-pack/re-join the bucket per word — that is
  // O(bucket) string building per word, quadratic in bucket size when a
  // caller passes a large budget). Only packing *lengths* are tracked here,
  // applying the same greedy rule packLines uses: a word joins the current
  // line when it fits within maxCharsPerLine, starts a new line otherwise,
  // and a lone word wider than the budget still occupies its own (overlong)
  // line. `packedOverlong` records whether any line already exceeds the
  // budget, mirroring the `every(line.length <= maxCharsPerLine)` half of the
  // old fits check — including for non-finite budgets, where `!(len <= max)`
  // stays false-safe exactly as the length comparison did. flush() still
  // renders the bucket through packLines once, so cue text is unchanged.
  let packedLines = 0;
  let packedLineLen = 0;
  let packedOverlong = false;

  const advancePacked = (wordLen: number): [number, number, boolean] => {
    if (packedLines === 0) return [1, wordLen, !(wordLen <= maxCharsPerLine)];
    const candidate = packedLineLen + 1 + wordLen;
    if (candidate <= maxCharsPerLine) return [packedLines, candidate, packedOverlong];
    return [
      packedLines + 1,
      wordLen,
      packedOverlong || !(packedLineLen <= maxCharsPerLine) || !(wordLen <= maxCharsPerLine),
    ];
  };

  const fitsNext = (wordLen: number): boolean => {
    const [lines, , overlong] = advancePacked(wordLen);
    return lines <= maxLines && !overlong;
  };

  const flush = (): void => {
    if (bucket.length === 0) return;
    const lines = packLines(bucket.map((w) => w.word), maxCharsPerLine);
    cues.push({
      startSec: bucket[0]!.startSec,
      endSec: bucket[bucket.length - 1]!.endSec,
      text: lines.join('\n'),
    });
    bucket = [];
    packedLines = 0;
    packedLineLen = 0;
    packedOverlong = false;
  };

  for (let i = 0; i < clean.length; i++) {
    const word = clean[i]!;
    const prev = bucket[bucket.length - 1];

    // Pause break: silence between words marks a natural caption boundary.
    if (prev && word.startSec - prev.endSec >= pauseBreakSec) flush();

    // Words-per-caption budget (upstream #91: "no words-per-caption control").
    if (maxWordsPerCue !== undefined && Number.isFinite(maxWordsPerCue) && maxWordsPerCue > 0 && bucket.length >= maxWordsPerCue) flush();

    // Budget break decided by simulating the real line packing — a flat char
    // count drifts from greedy wrapping once word boundaries interfere (#91).
    if (bucket.length > 0 && !fitsNext(word.word.length)) flush();

    bucket.push(word);
    [packedLines, packedLineLen, packedOverlong] = advancePacked(word.word.length);

    // Sentence-ending punctuation is a soft break even under budget — reading
    // rhythm beats packing density.
    if (/[.!?]$/.test(word.word) && i < clean.length - 1) flush();
  }
  flush();

  return cues;
}

