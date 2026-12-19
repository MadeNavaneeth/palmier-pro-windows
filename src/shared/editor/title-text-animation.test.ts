/**
 * Text animation presets: pure evaluator mirroring upstream
 * TextAnimator/TextFrameRenderer (2a5a3f7) plus stored-field
 * sanitization on flattened clip fields. Upstream shapes:
 * TextAnimation{preset, perWordFrames = 6, highlight} with
 * defaultHighlight (1, 0.85, 0, 1); tokenTimings falls back to
 * evenTokenTimings when no word timings are stored.
 */
import { describe, it, expect } from 'vitest';
import type { Clip } from '../types/project';
import {
  TITLE_TEXT_ANIMATION_PER_LINE_PRESETS,
  TITLE_TEXT_ANIMATION_PER_WORD_PRESETS,
  TITLE_TEXT_ANIMATION_PRESETS,
  applyTitleTextAnimationPatch,
  evenTitleWordTimings,
  hasTitleTextAnimation,
  isAdvancedTitle,
  narrowTitleTextAnimationClip,
  parseTitleTextAnimationColor,
  sanitizeTitleTextAnimationHighlightColor,
  sanitizeTitleTextAnimationPerWordFrames,
  sanitizeTitleTextAnimationPreset,
  textAnimationClipEntry,
  titleTextAnimationOf,
  titleTextAnimationPatchChanges,
  titleTextAnimationUsesHighlight,
  titleTextAnimationExportSegments,
  titleTextAnimationStateKey,
  titleTextAnimationWordState,
  titleTypewriterVisibleText,
  titleWordTokens,
  type TitleTextAnimation,
  type TitleTextAnimationRgba,
} from './title';

const BASE: TitleTextAnimationRgba = { r: 1, g: 1, b: 1, a: 1 };
const BLACK: TitleTextAnimationRgba = { r: 0, g: 0, b: 0, a: 1 };

function anim(preset: TitleTextAnimation['preset'], extra: Partial<TitleTextAnimation> = {}): TitleTextAnimation {
  return { preset, perWordFrames: 6, highlightColor: undefined, ...extra };
}

function titleClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c1', assetId: 'a', type: 'title', trackId: 'v1',
    startFrame: 0, durationFrames: 90, inPoint: 0, outPoint: 90,
    text: 'ONE TWO THREE', x: 0, y: 0, width: 800, height: 200,
    rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0,
    volume: 1, muted: false,
    ...overrides,
  } as Clip;
}

describe('textAnimationClipEntry (upstream clipEntry)', () => {
  it('popIn midpoint: smoothstep opacity and scale 0.6 -> 1', () => {
    expect(textAnimationClipEntry('popIn', 6, 0)).toEqual({ opacity: 0, scale: 0.6, dy: 0 });
    const mid = textAnimationClipEntry('popIn', 6, 3);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    expect(mid.scale).toBeCloseTo(0.8, 10);
    expect(mid.dy).toBe(0);
  });

  it('popIn eases with smoothstep, not linear', () => {
    // linear 1/6 -> smoothstep t*t*(3-2t) = 0.074074...
    expect(textAnimationClipEntry('popIn', 6, 1).opacity).toBeCloseTo(2 / 27, 10);
  });

  it('popIn settles to exact identity at/after the ramp', () => {
    expect(textAnimationClipEntry('popIn', 6, 6)).toEqual({ opacity: 1, scale: 1, dy: 0 });
    expect(textAnimationClipEntry('popIn', 6, 60)).toEqual({ opacity: 1, scale: 1, dy: 0 });
  });

  it('slideUp midpoint: opacity plus dy 0.05 of render height, halved', () => {
    const mid = textAnimationClipEntry('slideUp', 6, 3);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    expect(mid.dy).toBeCloseTo(0.025, 10);
    expect(mid.scale).toBe(1);
    expect(textAnimationClipEntry('slideUp', 6, 0).dy).toBeCloseTo(0.05, 10);
    expect(textAnimationClipEntry('slideUp', 6, 6).dy).toBe(0);
  });

  it('non-entrance presets and absent preset are identity', () => {
    for (const preset of ['typewriter', 'wordReveal', 'highlightBlock'] as const) {
      expect(textAnimationClipEntry(preset, 6, 0)).toEqual({ opacity: 1, scale: 1, dy: 0 });
    }
    expect(textAnimationClipEntry(null, 6, 0)).toEqual({ opacity: 1, scale: 1, dy: 0 });
  });

  it('perWordFrames below 1 clamps to a 1-frame ramp (upstream max(1, ...))', () => {
    expect(textAnimationClipEntry('popIn', 0, 0)).toEqual({ opacity: 0, scale: 0.6, dy: 0 });
    expect(textAnimationClipEntry('popIn', 0, 1)).toEqual({ opacity: 1, scale: 1, dy: 0 });
  });
});

describe('titleWordTokens + evenTitleWordTimings (upstream fallback)', () => {
  it('tokenizes on whitespace runs, punctuation attached, offsets kept', () => {
    expect(titleWordTokens('hello,  world\nagain')).toEqual([
      { text: 'hello,', start: 0, end: 6 },
      { text: 'world', start: 8, end: 13 },
      { text: 'again', start: 14, end: 19 },
    ]);
    expect(titleWordTokens('   ')).toEqual([]);
    expect(titleWordTokens('')).toEqual([]);
  });

  it('even split divides the duration by integer division', () => {
    expect(evenTitleWordTimings('ONE TWO THREE', 90)).toEqual([
      { text: 'ONE', startFrame: 0, endFrame: 30 },
      { text: 'TWO', startFrame: 30, endFrame: 60 },
      { text: 'THREE', startFrame: 60, endFrame: 90 },
    ]);
    expect(evenTitleWordTimings('A B C', 10)).toEqual([
      { text: 'A', startFrame: 0, endFrame: 3 },
      { text: 'B', startFrame: 3, endFrame: 6 },
      { text: 'C', startFrame: 6, endFrame: 10 },
    ]);
  });
});

describe('titleTextAnimationWordState (upstream wordState)', () => {
  const word = { text: 'TWO', startFrame: 30, endFrame: 60 };

  it('wordReveal fades in from the word start over perWordFrames', () => {
    const a = anim('wordReveal');
    expect(titleTextAnimationWordState(a, word, null, 29, BASE).opacity).toBe(0);
    expect(titleTextAnimationWordState(a, word, null, 30, BASE).opacity).toBe(0);
    expect(titleTextAnimationWordState(a, word, null, 33, BASE).opacity).toBeCloseTo(0.5, 10);
    expect(titleTextAnimationWordState(a, word, null, 36, BASE).opacity).toBe(1);
  });

  it('wordReveal without a stored highlight keeps the base color', () => {
    const st = titleTextAnimationWordState(anim('wordReveal'), word, null, 45, BASE);
    expect(st.color).toEqual(BASE);
  });

  it('wordReveal with a stored highlight tints the active word halfway at midpoint', () => {
    const a = anim('wordReveal', { highlightColor: '#ff0000ff' });
    const st = titleTextAnimationWordState(a, word, null, 33, BASE);
    expect(st.color.r).toBeCloseTo(1, 10);
    expect(st.color.g).toBeCloseTo(0.5, 10);
    expect(st.color.b).toBeCloseTo(0.5, 10);
    // Outside the active span there is no tint.
    expect(titleTextAnimationWordState(a, word, null, 90, BASE).color).toEqual(BASE);
  });

  it('wordSlide rises half a font size while fading in', () => {
    const a = anim('wordSlide');
    expect(titleTextAnimationWordState(a, word, null, 30, BASE).dy).toBeCloseTo(0.5, 10);
    const mid = titleTextAnimationWordState(a, word, null, 33, BASE);
    expect(mid.dy).toBeCloseTo(0.25, 10);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    expect(titleTextAnimationWordState(a, word, null, 36, BASE).dy).toBe(0);
  });

  it('highlightPop: short-word attack uses the original timing (upstream test)', () => {
    const a = anim('highlightPop', { highlightColor: '#ff0000ff' });
    const w = { text: 'A', startFrame: 10, endFrame: 12 };
    const next = { text: 'pause', startFrame: 30, endFrame: 40 };
    expect(titleTextAnimationWordState(a, w, next, 11, BLACK).color.r).toBe(1);
  });

  it('highlightPop holds across a pause and on the final word (upstream tests)', () => {
    const a = anim('highlightPop', { highlightColor: '#ff0000ff' });
    const w = { text: 'hold', startFrame: 0, endFrame: 2 };
    const next = { text: 'next', startFrame: 20, endFrame: 30 };
    expect(titleTextAnimationWordState(a, w, next, 15, BLACK).color.r).toBe(1);
    const last = { text: 'final', startFrame: 70, endFrame: 72 };
    expect(titleTextAnimationWordState(a, last, null, 89, BLACK).color.r).toBe(1);
  });

  it('highlightPop/Block crossfade adjacent words without a gap (upstream test)', () => {
    const first = { text: 'first', startFrame: 0, endFrame: 2 };
    const next = { text: 'next', startFrame: 20, endFrame: 30 };
    for (const preset of ['highlightPop', 'highlightBlock'] as const) {
      const a = anim(preset, { highlightColor: '#ff0000ff' });
      const amount = (w: typeof first, n: typeof next | null, rel: number): number => {
        const st = titleTextAnimationWordState(a, w, n, rel, BLACK);
        return preset === 'highlightBlock' ? (st.bgColor?.a ?? 0) : st.color.r;
      };
      for (let rel = 20; rel <= 24; rel += 1) {
        const sum = amount(first, next, rel) + amount(next, null, rel);
        expect(Math.abs(sum - 1)).toBeLessThan(0.000001);
      }
    }
  });

  it('highlightBlock paints alpha only, color stays base; default highlight is warm yellow', () => {
    const a = anim('highlightBlock');
    const w = { text: 'word', startFrame: 0, endFrame: 30 };
    const st = titleTextAnimationWordState(a, w, null, 15, BASE);
    expect(st.color).toEqual(BASE);
    expect(st.bgColor?.r).toBeCloseTo(1, 10);
    expect(st.bgColor?.g).toBeCloseTo(0.85, 10);
    expect(st.bgColor?.b).toBe(0);
    expect(st.bgColor?.a).toBeCloseTo(1, 10);
    expect(titleTextAnimationWordState(a, w, null, 0, BASE).bgColor?.a).toBe(0);
  });

  it('highlightPop without a stored highlight uses the upstream default', () => {
    const st = titleTextAnimationWordState(anim('highlightPop'), { text: 'w', startFrame: 0, endFrame: 30 }, null, 15, BLACK);
    expect(st.color.g).toBeCloseTo(0.85, 10);
  });
});

describe('titleTypewriterVisibleText (upstream renderTypewriter, even timings)', () => {
  it('types the final token before the hold (upstream preview test)', () => {
    // duration 54, even spans of 18; last token reveal shortens to end
    // at 39, so rel 36 shows the first two tokens plus caret.
    expect(titleTypewriterVisibleText('Aa Bb Cc', 54, 36)).toBe('Aa Bb |');
  });

  it('shows the complete text on the final frame and in the hold', () => {
    expect(titleTypewriterVisibleText('ONE TWO THREE', 90, 89)).toBe('ONE TWO THREE');
    expect(titleTypewriterVisibleText('ONE TWO THREE', 90, 75)).toBe('ONE TWO THREE');
  });

  it('reveals a substring mid-token and blinks the caret every 15 frames', () => {
    // rel 60: third token starts, 0 chars of it typed; 60/15 = 4 (even).
    expect(titleTypewriterVisibleText('ONE TWO THREE', 90, 60)).toBe('ONE TWO |');
    // rel 0 shows only the caret; rel 18 (odd phase) shows the first
    // token plus its trailing space and no caret.
    expect(titleTypewriterVisibleText('Aa Bb Cc', 54, 0)).toBe('|');
    expect(titleTypewriterVisibleText('Aa Bb Cc', 54, 18)).toBe('Aa ');
  });

  it('cuts mid-token reveals at grapheme boundaries, never inside a surrogate pair', () => {
    // Token 1 is two emoji graphemes (4 UTF-16 units) spanning [0, 45).
    // Code-unit cutting at rel 11 would leave a lone surrogate; grapheme
    // counting shows zero graphemes there and one at rel 22/33.
    expect(titleTypewriterVisibleText('\uD83D\uDE00\uD83D\uDE00 go', 90, 11)).toBe('|');
    expect(titleTypewriterVisibleText('\uD83D\uDE00\uD83D\uDE00 go', 90, 22)).toBe('\uD83D\uDE00');
    expect(titleTypewriterVisibleText('\uD83D\uDE00\uD83D\uDE00 go', 90, 33)).toBe('\uD83D\uDE00|');
  });

  it('cuts on full-string grapheme boundaries when a token starts inside a cluster', () => {
    // 'A' + space + combining acute + 'B': whitespace tokenization starts the
    // second token at the accent, but the space and accent are one grapheme
    // of the full string, so the cut advances past that cluster.
    expect(titleTypewriterVisibleText('A ́B', 90, 45)).toBe('A ́');
    // The accent on the letter itself is already a valid token boundary.
    expect(titleTypewriterVisibleText('A B́', 90, 45)).toBe('A ');
  });

  it('keeps combining marks with their base character during reveal', () => {
    // 'e' + combining acute is ONE grapheme; a code-unit cut would
    // strand the combining mark. rel 22 of the [0,45) span shows it whole.
    expect(titleTypewriterVisibleText('e\u0301x y', 90, 22)).toBe('e\u0301');
  });
});

describe('stored text-animation fields', () => {
  it('sanitizes presets strictly (off/none/unknown are not stored presets)', () => {
    expect(sanitizeTitleTextAnimationPreset('popIn')).toBe('popIn');
    expect(sanitizeTitleTextAnimationPreset('highlightBlock')).toBe('highlightBlock');
    expect(sanitizeTitleTextAnimationPreset('off')).toBeUndefined();
    expect(sanitizeTitleTextAnimationPreset('none')).toBeUndefined();
    expect(sanitizeTitleTextAnimationPreset('bogus')).toBeUndefined();
    expect(sanitizeTitleTextAnimationPreset(6)).toBeUndefined();
    expect(sanitizeTitleTextAnimationPreset(undefined)).toBeUndefined();
  });

  it('sanitizes perWordFrames: positive integers, default 6 never stored', () => {
    expect(sanitizeTitleTextAnimationPerWordFrames(12)).toBe(12);
    expect(sanitizeTitleTextAnimationPerWordFrames(6)).toBeUndefined();
    expect(sanitizeTitleTextAnimationPerWordFrames(0)).toBeUndefined();
    expect(sanitizeTitleTextAnimationPerWordFrames(-3)).toBeUndefined();
    expect(sanitizeTitleTextAnimationPerWordFrames(2.5)).toBeUndefined();
    expect(sanitizeTitleTextAnimationPerWordFrames('12')).toBeUndefined();
  });

  it('canonicalizes highlight colors to #rrggbbaa, keeping the default explicit', () => {
    expect(sanitizeTitleTextAnimationHighlightColor('#FF0000')).toBe('#ff0000ff');
    expect(sanitizeTitleTextAnimationHighlightColor('#ff000080')).toBe('#ff000080');
    expect(sanitizeTitleTextAnimationHighlightColor('#f00')).toBe('#ff0000ff');
    // Stored default must survive: explicit yellow tints wordReveal,
    // absent does not (upstream anim.highlight nil vs default).
    expect(sanitizeTitleTextAnimationHighlightColor('#ffd900')).toBe('#ffd900ff');
    expect(sanitizeTitleTextAnimationHighlightColor('red')).toBeUndefined();
    expect(sanitizeTitleTextAnimationHighlightColor('#ff00')).toBeUndefined();
  });

  it('resolves absent fields to off / 6 / no highlight', () => {
    expect(titleTextAnimationOf({})).toEqual({ preset: null, perWordFrames: 6, highlightColor: undefined });
    expect(hasTitleTextAnimation({})).toBe(false);
    expect(hasTitleTextAnimation({ textAnimationPreset: 'popIn' })).toBe(true);
    expect(hasTitleTextAnimation({ textAnimationPreset: 'bogus' })).toBe(false);
  });

  it('narrows hostile stored values on read and keeps valid ones', () => {
    const clean = titleClip({
      textAnimationPreset: 'wordSlide',
      textAnimationPerWordFrames: 12,
      textAnimationHighlightColor: '#00ff00ff',
    });
    expect(narrowTitleTextAnimationClip(clean)).toBe(clean);
    const tainted = titleClip({
      textAnimationPreset: 'bogus' as unknown as Clip['textAnimationPreset'],
      textAnimationPerWordFrames: -1,
      textAnimationHighlightColor: 'nope',
    }) as unknown as Record<string, unknown>;
    expect(narrowTitleTextAnimationClip(tainted)).toEqual({
      id: 'c1', assetId: 'a', type: 'title', trackId: 'v1',
      startFrame: 0, durationFrames: 90, inPoint: 0, outPoint: 90,
      text: 'ONE TWO THREE', x: 0, y: 0, width: 800, height: 200,
      rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0,
      volume: 1, muted: false,
    });
    const video = titleClip({ type: 'video', textAnimationPreset: 'bogus' as unknown as Clip['textAnimationPreset'] });
    expect(narrowTitleTextAnimationClip(video)).toBe(video);
  });

  it('stored fields round-trip through JSON serialization unchanged', () => {
    const clip = titleClip({
      textAnimationPreset: 'highlightPop',
      textAnimationPerWordFrames: 12,
      textAnimationHighlightColor: '#ffd900ff',
    });
    const stored = JSON.parse(JSON.stringify(clip)) as Clip;
    expect(narrowTitleTextAnimationClip(stored)).toBe(stored);
    expect(titleTextAnimationOf(stored)).toEqual({
      preset: 'highlightPop', perWordFrames: 12, highlightColor: '#ffd900ff',
    });
  });

  it('a highlight without a preset is kept but inactive', () => {
    const clip = titleClip({ textAnimationHighlightColor: '#ff0000ff' });
    expect(narrowTitleTextAnimationClip(clip)).toBe(clip);
    expect(titleTextAnimationOf(clip).preset).toBeNull();
    expect(hasTitleTextAnimation(clip)).toBe(false);
  });
});

describe('text animation preset groups (upstream perLine/perWord/usesHighlight)', () => {
  it('partitions every stored preset into per-line and per-word groups', () => {
    expect(TITLE_TEXT_ANIMATION_PER_LINE_PRESETS).toEqual(['popIn', 'slideUp', 'typewriter']);
    expect(TITLE_TEXT_ANIMATION_PER_WORD_PRESETS).toEqual([
      'wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock',
    ]);
    expect(TITLE_TEXT_ANIMATION_PRESETS).toEqual([
      ...TITLE_TEXT_ANIMATION_PER_LINE_PRESETS,
      ...TITLE_TEXT_ANIMATION_PER_WORD_PRESETS,
    ]);
    expect(new Set(TITLE_TEXT_ANIMATION_PRESETS).size).toBe(TITLE_TEXT_ANIMATION_PRESETS.length);
  });

  it('uses highlight for every per-word preset and none of the per-line or off ones', () => {
    for (const preset of TITLE_TEXT_ANIMATION_PER_WORD_PRESETS) {
      expect(titleTextAnimationUsesHighlight(preset)).toBe(true);
    }
    for (const preset of TITLE_TEXT_ANIMATION_PER_LINE_PRESETS) {
      expect(titleTextAnimationUsesHighlight(preset)).toBe(false);
    }
    expect(titleTextAnimationUsesHighlight(null)).toBe(false);
    expect(titleTextAnimationUsesHighlight(undefined)).toBe(false);
  });
});

describe('applyTitleTextAnimationPatch (upstream agent semantics)', () => {
  it('setting a preset preserves perWordFrames and highlight', () => {
    const draft = { textAnimationPerWordFrames: 12, textAnimationHighlightColor: '#ff0000ff' };
    applyTitleTextAnimationPatch(draft, { animation: 'wordReveal' });
    expect(draft).toEqual({
      textAnimationPreset: 'wordReveal',
      textAnimationPerWordFrames: 12,
      textAnimationHighlightColor: '#ff0000ff',
    });
  });

  it('off clears every field', () => {
    const draft = {
      textAnimationPreset: 'popIn' as const,
      textAnimationPerWordFrames: 12,
      textAnimationHighlightColor: '#ff0000ff',
    };
    applyTitleTextAnimationPatch(draft, { animation: 'off' });
    expect(draft).toEqual({});
  });

  it('highlightColor alone sets only the highlight; six digits take alpha ff', () => {
    const draft: { textAnimationPreset?: 'popIn'; textAnimationHighlightColor?: string } = {}; 
    applyTitleTextAnimationPatch(draft, { highlightColor: '#00FF00' });
    expect(draft).toEqual({ textAnimationHighlightColor: '#00ff00ff' });
  });

  it('highlightColor with a preset replaces the highlight', () => {
    const draft = { textAnimationPreset: 'wordReveal' as const, textAnimationHighlightColor: '#ff0000ff' };
    applyTitleTextAnimationPatch(draft, { animation: 'highlightPop', highlightColor: '#0000ff' });
    expect(draft.textAnimationHighlightColor).toBe('#0000ffff');
  });
});

describe('titleTextAnimationPatchChanges', () => {
  it('reports only real changes and never mutates the input', () => {
    const fields = { textAnimationPreset: 'popIn' as const };
    expect(titleTextAnimationPatchChanges(fields, { animation: 'popIn' })).toBe(false);
    expect(titleTextAnimationPatchChanges(fields, { animation: 'off' })).toBe(true);
    expect(fields).toEqual({ textAnimationPreset: 'popIn' });
    expect(titleTextAnimationPatchChanges({}, { animation: 'off' })).toBe(false);
    expect(titleTextAnimationPatchChanges(
      { textAnimationHighlightColor: '#ff000080' },
      { highlightColor: '#ff0000' },
    )).toBe(true);
  });
});

describe('titleTextAnimationStateKey (raster cache signature)', () => {
  it('is empty without a preset or frame (legacy key untouched)', () => {
    expect(titleTextAnimationStateKey(titleClip(), 3)).toBe('');
    expect(titleTextAnimationStateKey(titleClip({ textAnimationPreset: 'popIn' }), undefined)).toBe('');
  });

  it('entrance keys differ mid-ramp and coincide once settled', () => {
    const clip = titleClip({ textAnimationPreset: 'popIn' });
    const k0 = titleTextAnimationStateKey(clip, 0);
    const kMid = titleTextAnimationStateKey(clip, 3);
    const kLate = titleTextAnimationStateKey(clip, 10);
    const kLater = titleTextAnimationStateKey(clip, 80);
    expect(k0).not.toBe(kMid);
    expect(kLate).toBe(kLater);
  });

  it('typewriter keys carry the visible substring', () => {
    const clip = titleClip({ textAnimationPreset: 'typewriter', text: 'Aa Bb Cc', durationFrames: 54 });
    expect(titleTextAnimationStateKey(clip, 36)).toContain('Aa Bb |');
  });

  it('a preset alone does not make a title advanced (export bake gate)', () => {
    // The bake is one static raster: presets must not route there and
    // silently flatten; export reports them unsupported instead.
    expect(isAdvancedTitle(titleClip({ textAnimationPreset: 'popIn' }))).toBe(false);
    expect(isAdvancedTitle(titleClip({ textAnimationPreset: 'wordReveal', textAnimationHighlightColor: '#ff0000ff' }))).toBe(false);
  });
});

describe('titleTextAnimationExportSegments (segment-bake planner)', () => {
  function expectContiguousCover(segments: NonNullable<ReturnType<typeof titleTextAnimationExportSegments>>, duration: number): void {
    expect(segments.length).toBeGreaterThan(0);
    expect(segments[0]!.startFrame).toBe(0);
    expect(segments[segments.length - 1]!.endFrame).toBe(duration);
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      expect(seg.sampleFrame).toBe(seg.startFrame);
      expect(seg.endFrame).toBeGreaterThan(seg.startFrame);
      if (i > 0) expect(seg.startFrame).toBe(segments[i - 1]!.endFrame);
    }
  }

  it('entrance presets segment per ramp frame, then one settled segment', () => {
    for (const preset of ['popIn', 'slideUp'] as const) {
      const segments = titleTextAnimationExportSegments(titleClip({ textAnimationPreset: preset }));
      expect(segments).not.toBeNull();
      expectContiguousCover(segments!, 90);
      // Default perWordFrames = 6: frames 0..5 each differ, frame 6 on settles.
      expect(segments!.slice(0, 6).map((s) => [s.startFrame, s.endFrame])).toEqual([
        [0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6],
      ]);
      expect(segments![6]).toEqual({ startFrame: 6, endFrame: 90, sampleFrame: 6 });
      expect(segments).toHaveLength(7);
    }
  });

  it('typewriter segments keep the visible substring constant inside each segment', () => {
    const clip = titleClip({ textAnimationPreset: 'typewriter', text: 'Aa Bb Cc', durationFrames: 54 });
    const segments = titleTextAnimationExportSegments(clip)!;
    expectContiguousCover(segments, 54);
    for (const seg of segments) {
      const sampled = titleTypewriterVisibleText(clip.text!, clip.durationFrames, seg.sampleFrame);
      for (let rel = seg.startFrame; rel < seg.endFrame; rel += 1) {
        expect(titleTypewriterVisibleText(clip.text!, clip.durationFrames, rel)).toBe(sampled);
      }
    }
    // Adjacent segments differ (maximal runs, no redundant bakes).
    for (let i = 1; i < segments.length; i += 1) {
      const prev = titleTypewriterVisibleText(clip.text!, clip.durationFrames, segments[i - 1]!.sampleFrame);
      const here = titleTypewriterVisibleText(clip.text!, clip.durationFrames, segments[i]!.sampleFrame);
      expect(here).not.toBe(prev);
    }
  });

  it('per-word presets segment on word-state changes and stay constant within', () => {
    for (const preset of ['wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock'] as const) {
      const clip = titleClip({ textAnimationPreset: preset, textAnimationHighlightColor: '#ff0000ff' });
      const segments = titleTextAnimationExportSegments(clip)!;
      expectContiguousCover(segments, 90);
      const anim = titleTextAnimationOf(clip);
      const base = parseTitleTextAnimationColor(clip.titleColor ?? '#ffffff') ?? { r: 1, g: 1, b: 1, a: 1 };
      const timings = evenTitleWordTimings(clip.text!, clip.durationFrames);
      const snapshot = (rel: number): string => timings.map((word, i) => {
        const st = titleTextAnimationWordState(anim, word, timings[i + 1] ?? null, rel, base);
        return JSON.stringify(st);
      }).join(';');
      for (const seg of segments) {
        const sampled = snapshot(seg.sampleFrame);
        for (let rel = seg.startFrame; rel < seg.endFrame; rel += 1) {
          expect(snapshot(rel)).toBe(sampled);
        }
      }
    }
  });

  it('declines inverted fill, footage non-entrance presets, and preset-less clips', () => {
    expect(titleTextAnimationExportSegments(titleClip({ textAnimationPreset: 'popIn', titleFillMode: 'inverted' }))).toBeNull();
    expect(titleTextAnimationExportSegments(titleClip({ textAnimationPreset: 'wordReveal', titleFillMode: 'footage' }))).toBeNull();
    expect(titleTextAnimationExportSegments(titleClip({ textAnimationPreset: 'typewriter', titleFillMode: 'footage' }))).toBeNull();
    // Footage entrances compose in drawTitle's layer path, so they segment.
    expect(titleTextAnimationExportSegments(titleClip({ textAnimationPreset: 'popIn', titleFillMode: 'footage' }))).not.toBeNull();
    expect(titleTextAnimationExportSegments(titleClip())).toBeNull();
    expect(titleTextAnimationExportSegments(titleClip({ textAnimationPreset: 'popIn', text: '' }))).toBeNull();
    expect(titleTextAnimationExportSegments(titleClip({ textAnimationPreset: 'popIn', durationFrames: 0 }))).toBeNull();
  });

  it('declines segment runs over the segment cap instead of approximating', () => {
    const clip = titleClip({
      textAnimationPreset: 'popIn',
      textAnimationPerWordFrames: 500,
      durationFrames: 600,
    });
    expect(titleTextAnimationExportSegments(clip)).toBeNull();
  });

  it('animated text size splits segments while the size factor moves', () => {
    const clip = titleClip({
      textAnimationPreset: 'popIn',
      durationFrames: 90,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    });
    const segments = titleTextAnimationExportSegments(clip)!;
    expectContiguousCover(segments, 90);
    // Size factor changes every frame until frame 30, then holds: the
    // settled tail is one segment, earlier frames are not merged across
    // size changes, so no segment raster is reused at the wrong size.
    expect(segments[segments.length - 1]).toEqual({ startFrame: 30, endFrame: 90, sampleFrame: 30 });
    expect(segments.length).toBeGreaterThan(7);
    for (const seg of segments) {
      if (seg.endFrame <= 30) expect(seg.endFrame - seg.startFrame).toBe(1);
    }
  });
});

