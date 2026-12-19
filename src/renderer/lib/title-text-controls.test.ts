/**
 * Inspector writes for title text style (fill mode, blur, tilt, line
 * spacing, tracking, font case, alignment, drop shadow) and text
 * animation presets (gallery selection plus per-word highlight color).
 *
 * The rule under test: every control gesture is exactly ONE
 * `applyClipProperties` call carrying one field patch, with the Agent
 * ranges (blur 0-64, tilt ±89, line spacing 0-200, tracking -20..100,
 * shadow offsets ±200, shadow blur 0..100) and clear-at-default
 * semantics - the same contract the Agent/executor writes already pin,
 * so the Inspector surface cannot drift from the headless surfaces.
 * Fill-mode transitions ride the shared `applyTitleFillMode` (#530):
 * entering footage stamps the black matte default, a repeated footage
 * write preserves the matte, and solid clears only the mode.
 */

import { describe, expect, it } from 'vitest';
import type { EditorController } from '../../shared/editor/controller';
import type { Clip } from '../../shared/types/project';
import {
  writeTitleAlign,
  writeTitleBlurRadius,
  writeTitleFillMode,
  writeTitleFontCase,
  writeTitleLineSpacing,
  writeTitleShadowBlur,
  writeTitleShadowColor,
  writeTitleShadowEnabled,
  writeTitleShadowOffset,
  writeTitleShadowOpacity,
  writeTitleTextAnimation,
  writeTitleTextAnimationHighlightColor,
  writeTitleTilt,
  writeTitleTracking,
} from './title-text-controls';

interface RecordedCall {
  ids: string[];
  label: string;
  draft: Clip;
}

function harness(clipOverrides: Partial<Clip> = {}) {
  const clip = {
    id: 'clip-1',
    type: 'title',
    startFrame: 0,
    durationFrames: 90,
    scaleX: 1,
    scaleY: 1,
    text: 'Hello',
    ...clipOverrides,
  } as Clip;
  const calls: RecordedCall[] = [];
  const controller = {
    getClips: () => [clip],
    applyClipProperties: (ids: string[], label: string, mutate: (draft: Clip) => boolean) => {
      const draft = structuredClone(clip);
      const accepted = mutate(draft);
      calls.push({ ids, label, draft });
      return { accepted };
    },
  } as unknown as EditorController;
  return { clip, calls, controller };
}

describe('title fill mode writes', () => {
  it('entering footage stamps the black matte default in the text color', () => {
    const { calls, controller } = harness({ titleColor: '#ffffff' });
    writeTitleFillMode(controller, 'clip-1', 'footage');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ids).toEqual(['clip-1']);
    expect(calls[0]!.label).toBe('Title fill mode');
    expect(calls[0]!.draft.titleFillMode).toBe('footage');
    expect(calls[0]!.draft.titleColor).toBe('#000000');
  });

  it('a repeated footage write preserves the existing matte and makes no call', () => {
    const { calls, controller } = harness({ titleColor: '#ff0000', titleFillMode: 'footage' });
    writeTitleFillMode(controller, 'clip-1', 'footage');
    expect(calls).toHaveLength(0);
  });

  it('entering inverted sets the mode and leaves the text color untouched', () => {
    const { calls, controller } = harness({ titleColor: '#00ff00' });
    writeTitleFillMode(controller, 'clip-1', 'inverted');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleFillMode).toBe('inverted');
    expect(calls[0]!.draft.titleColor).toBe('#00ff00');
  });

  it('returning to solid clears the mode and leaves the color untouched', () => {
    const { calls, controller } = harness({ titleColor: '#123456', titleFillMode: 'footage' });
    writeTitleFillMode(controller, 'clip-1', 'color');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleFillMode).toBeUndefined();
    expect(calls[0]!.draft.titleColor).toBe('#123456');
  });

  it('re-picking the active solid mode makes no call', () => {
    const { calls, controller } = harness({});
    writeTitleFillMode(controller, 'clip-1', 'color');
    expect(calls).toHaveLength(0);
  });
});

describe('title blur writes', () => {
  it('stores the radius in one call', () => {
    const { calls, controller } = harness({});
    writeTitleBlurRadius(controller, 'clip-1', 6);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title blur');
    expect(calls[0]!.draft.titleBlurRadius).toBe(6);
  });

  it('zero clears the field instead of storing a no-op radius', () => {
    const { calls, controller } = harness({ titleBlurRadius: 6 });
    writeTitleBlurRadius(controller, 'clip-1', 0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleBlurRadius).toBeUndefined();
  });

  it('clamps to the Agent range 0-64', () => {
    const { calls, controller } = harness({});
    writeTitleBlurRadius(controller, 'clip-1', 100);
    expect(calls[0]!.draft.titleBlurRadius).toBe(64);
  });

  it('an unchanged radius makes no call', () => {
    const { calls, controller } = harness({ titleBlurRadius: 6 });
    writeTitleBlurRadius(controller, 'clip-1', 6);
    expect(calls).toHaveLength(0);
  });
});

describe('title tilt writes', () => {
  it('stores each axis independently in one call', () => {
    const { calls, controller } = harness({});
    writeTitleTilt(controller, 'clip-1', 'x', 30);
    writeTitleTilt(controller, 'clip-1', 'y', -20);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.label).toBe('Title tilt X');
    expect(calls[0]!.draft.titleTiltXDeg).toBe(30);
    expect(calls[1]!.label).toBe('Title tilt Y');
    expect(calls[1]!.draft.titleTiltYDeg).toBe(-20);
  });

  it('zero clears only that axis', () => {
    const { calls, controller } = harness({ titleTiltXDeg: 10, titleTiltYDeg: 12 });
    writeTitleTilt(controller, 'clip-1', 'x', 0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleTiltXDeg).toBeUndefined();
    expect(calls[0]!.draft.titleTiltYDeg).toBe(12);
  });

  it('clamps to the Agent range -89..89', () => {
    const { calls, controller } = harness({});
    writeTitleTilt(controller, 'clip-1', 'y', 120);
    expect(calls[0]!.draft.titleTiltYDeg).toBe(89);
  });
});

describe('title line spacing writes', () => {
  it('stores the spacing in one call', () => {
    const { calls, controller } = harness({});
    writeTitleLineSpacing(controller, 'clip-1', 12);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title line spacing');
    expect(calls[0]!.draft.titleLineSpacing).toBe(12);
  });

  it('zero clears, matching the >0 render gate on both paths', () => {
    const { calls, controller } = harness({ titleLineSpacing: 12 });
    writeTitleLineSpacing(controller, 'clip-1', 0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleLineSpacing).toBeUndefined();
  });

  it('clamps to the Agent range 0-200', () => {
    const { calls, controller } = harness({});
    writeTitleLineSpacing(controller, 'clip-1', 300);
    expect(calls[0]!.draft.titleLineSpacing).toBe(200);
  });
});

describe('title font case writes', () => {
  it('stores upper and lower in one call each', () => {
    const { calls, controller } = harness({});
    writeTitleFontCase(controller, 'clip-1', 'upper');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title font case');
    expect(calls[0]!.draft.titleFontCase).toBe('upper');
  });

  it('original clears the field', () => {
    const { calls, controller } = harness({ titleFontCase: 'upper' });
    writeTitleFontCase(controller, 'clip-1', 'original');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleFontCase).toBeUndefined();
  });

  it('re-picking the active case makes no call', () => {
    const { calls, controller } = harness({ titleFontCase: 'lower' });
    writeTitleFontCase(controller, 'clip-1', 'lower');
    expect(calls).toHaveLength(0);
  });
});

describe('title alignment writes', () => {
  it('stores left and right in one call each, box untouched', () => {
    const { calls, controller } = harness({ x: 100, y: 50, width: 400, height: 80 });
    writeTitleAlign(controller, 'clip-1', 'left');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title alignment');
    expect(calls[0]!.draft.titleAlign).toBe('left');
    // The Inspector re-anchors the text within the box; it does not move
    // the box the way the Agent's anchor-preserving write does.
    expect(calls[0]!.draft.x).toBe(100);
    expect(calls[0]!.draft.y).toBe(50);
  });

  it('center clears the field', () => {
    const { calls, controller } = harness({ titleAlign: 'right' });
    writeTitleAlign(controller, 'clip-1', 'center');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleAlign).toBeUndefined();
  });
});

describe('title tracking writes', () => {
  it('stores the tracking in one call', () => {
    const { calls, controller } = harness({});
    writeTitleTracking(controller, 'clip-1', 12);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title tracking');
    expect(calls[0]!.draft.titleTracking).toBe(12);
  });

  it('zero clears instead of storing the default', () => {
    const { calls, controller } = harness({ titleTracking: 12 });
    writeTitleTracking(controller, 'clip-1', 0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleTracking).toBeUndefined();
  });

  it('clamps to the Agent range -20..100', () => {
    const high = harness({});
    writeTitleTracking(high.controller, 'clip-1', 500);
    expect(high.calls[0]!.draft.titleTracking).toBe(100);
    const low = harness({});
    writeTitleTracking(low.controller, 'clip-1', -500);
    expect(low.calls[0]!.draft.titleTracking).toBe(-20);
  });

  it('an absent field at the default makes no call', () => {
    const { calls, controller } = harness({});
    writeTitleTracking(controller, 'clip-1', 0);
    expect(calls).toHaveLength(0);
  });
});


describe('title drop shadow writes', () => {
  it('enabling stores only the flag in one call, defaults stay absent', () => {
    const { calls, controller } = harness({});
    writeTitleShadowEnabled(controller, 'clip-1', true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title drop shadow');
    expect(calls[0]!.draft.titleShadowEnabled).toBe(true);
    expect(calls[0]!.draft.titleShadowColor).toBeUndefined();
    expect(calls[0]!.draft.titleShadowOffsetX).toBeUndefined();
    expect(calls[0]!.draft.titleShadowOffsetY).toBeUndefined();
    expect(calls[0]!.draft.titleShadowBlur).toBeUndefined();
  });

  it('disabling clears only the flag and preserves the stored subfields', () => {
    const { calls, controller } = harness({
      titleShadowEnabled: true,
      titleShadowColor: '#11223380',
      titleShadowOffsetX: 10,
      titleShadowOffsetY: 4,
      titleShadowBlur: 12,
    });
    writeTitleShadowEnabled(controller, 'clip-1', false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleShadowEnabled).toBeUndefined();
    expect(calls[0]!.draft.titleShadowColor).toBe('#11223380');
    expect(calls[0]!.draft.titleShadowOffsetX).toBe(10);
    expect(calls[0]!.draft.titleShadowOffsetY).toBe(4);
    expect(calls[0]!.draft.titleShadowBlur).toBe(12);
  });

  it('a six-digit color preserves the current opacity alpha', () => {
    const { calls, controller } = harness({ titleShadowColor: '#11223380' });
    writeTitleShadowColor(controller, 'clip-1', '#445566');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title shadow color');
    expect(calls[0]!.draft.titleShadowColor).toBe('#44556680');
  });

  it('a six-digit color on an unstored shadow takes the default 60% alpha', () => {
    const { calls, controller } = harness({});
    writeTitleShadowColor(controller, 'clip-1', '#ff0000');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleShadowColor).toBe('#ff000099');
  });

  it('picking the resolved default color, or re-picking the same color, makes no call', () => {
    const absent = harness({});
    writeTitleShadowColor(absent.controller, 'clip-1', '#000000');
    expect(absent.calls).toHaveLength(0);
    const stored = harness({ titleShadowColor: '#11223380' });
    writeTitleShadowColor(stored.controller, 'clip-1', '#112233');
    expect(stored.calls).toHaveLength(0);
  });

  it('opacity maps to the alpha byte and wins over the color alpha', () => {
    const { calls, controller } = harness({ titleShadowColor: '#11223380' });
    writeTitleShadowOpacity(controller, 'clip-1', 0.25);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title shadow opacity');
    // round(0.25 * 255) = 64 = 0x40, replacing the stored 0x80 alpha.
    expect(calls[0]!.draft.titleShadowColor).toBe('#11223340');
  });

  it('restoring the default opacity on the default color stores nothing', () => {
    const { calls, controller } = harness({ titleShadowColor: '#00000080' });
    writeTitleShadowOpacity(controller, 'clip-1', 0.6);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.titleShadowColor).toBeUndefined();
  });

  it('opacity clamps to 0..1, and 0 is a stored transparent shadow', () => {
    const high = harness({ titleShadowColor: '#11223380' });
    writeTitleShadowOpacity(high.controller, 'clip-1', 2);
    expect(high.calls[0]!.draft.titleShadowColor).toBe('#112233ff');
    const zero = harness({ titleShadowColor: '#11223380' });
    writeTitleShadowOpacity(zero.controller, 'clip-1', -1);
    expect(zero.calls[0]!.draft.titleShadowColor).toBe('#11223300');
  });

  it('an unchanged opacity, or a non-finite one, makes no call', () => {
    const { calls, controller } = harness({});
    writeTitleShadowOpacity(controller, 'clip-1', 0.6);
    writeTitleShadowOpacity(controller, 'clip-1', Number.NaN);
    expect(calls).toHaveLength(0);
  });

  it('stores each offset axis independently in one call', () => {
    const { calls, controller } = harness({});
    writeTitleShadowOffset(controller, 'clip-1', 'x', 10);
    writeTitleShadowOffset(controller, 'clip-1', 'y', 4);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.label).toBe('Title shadow offset X');
    expect(calls[0]!.draft.titleShadowOffsetX).toBe(10);
    expect(calls[1]!.label).toBe('Title shadow offset Y');
    expect(calls[1]!.draft.titleShadowOffsetY).toBe(4);
  });

  it('each axis default clears only that axis (0 for X, -2 for Y)', () => {
    const x = harness({ titleShadowOffsetX: 10, titleShadowOffsetY: 4 });
    writeTitleShadowOffset(x.controller, 'clip-1', 'x', 0);
    expect(x.calls).toHaveLength(1);
    expect(x.calls[0]!.draft.titleShadowOffsetX).toBeUndefined();
    expect(x.calls[0]!.draft.titleShadowOffsetY).toBe(4);
    const y = harness({ titleShadowOffsetX: 10, titleShadowOffsetY: 4 });
    writeTitleShadowOffset(y.controller, 'clip-1', 'y', -2);
    expect(y.calls).toHaveLength(1);
    expect(y.calls[0]!.draft.titleShadowOffsetY).toBeUndefined();
    expect(y.calls[0]!.draft.titleShadowOffsetX).toBe(10);
  });

  it('offsets clamp to -200..200 and defaults on an absent field make no call', () => {
    const { calls, controller } = harness({});
    writeTitleShadowOffset(controller, 'clip-1', 'x', 500);
    expect(calls[0]!.draft.titleShadowOffsetX).toBe(200);
    const absent = harness({});
    writeTitleShadowOffset(absent.controller, 'clip-1', 'y', -2);
    expect(absent.calls).toHaveLength(0);
  });

  it('stores the blur in one call and the default 6 clears it', () => {
    const { calls, controller } = harness({});
    writeTitleShadowBlur(controller, 'clip-1', 12);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.label).toBe('Title shadow blur');
    expect(calls[0]!.draft.titleShadowBlur).toBe(12);
    const stored = harness({ titleShadowBlur: 12 });
    writeTitleShadowBlur(stored.controller, 'clip-1', 6);
    expect(stored.calls).toHaveLength(1);
    expect(stored.calls[0]!.draft.titleShadowBlur).toBeUndefined();
  });

  it('blur clamps to 0..100 and an unchanged blur makes no call', () => {
    const { calls, controller } = harness({});
    writeTitleShadowBlur(controller, 'clip-1', 500);
    expect(calls[0]!.draft.titleShadowBlur).toBe(100);
    const absent = harness({});
    writeTitleShadowBlur(absent.controller, 'clip-1', 6);
    expect(absent.calls).toHaveLength(0);
  });
});


describe('title text animation writes', () => {
  it('storing a preset is one call and preserves highlight and per-word frames', () => {
    const { calls, controller } = harness({
      textAnimationPerWordFrames: 12,
      textAnimationHighlightColor: '#ff0000ff',
    });
    writeTitleTextAnimation(controller, 'clip-1', 'wordReveal');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ids).toEqual(['clip-1']);
    expect(calls[0]!.label).toBe('Title animation');
    expect(calls[0]!.draft.textAnimationPreset).toBe('wordReveal');
    expect(calls[0]!.draft.textAnimationPerWordFrames).toBe(12);
    expect(calls[0]!.draft.textAnimationHighlightColor).toBe('#ff0000ff');
  });

  it('off clears every animation field, including a stored highlight alone', () => {
    const { calls, controller } = harness({
      textAnimationPreset: 'highlightPop',
      textAnimationPerWordFrames: 12,
      textAnimationHighlightColor: '#ff0000ff',
    });
    writeTitleTextAnimation(controller, 'clip-1', 'off');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.draft.textAnimationPreset).toBeUndefined();
    expect(calls[0]!.draft.textAnimationPerWordFrames).toBeUndefined();
    expect(calls[0]!.draft.textAnimationHighlightColor).toBeUndefined();
    const highlightOnly = harness({ textAnimationHighlightColor: '#ff0000ff' });
    writeTitleTextAnimation(highlightOnly.controller, 'clip-1', 'off');
    expect(highlightOnly.calls).toHaveLength(1);
    expect(highlightOnly.calls[0]!.draft.textAnimationHighlightColor).toBeUndefined();
  });

  it('re-picking the active preset or Off with nothing stored makes no call', () => {
    const active = harness({ textAnimationPreset: 'popIn' });
    writeTitleTextAnimation(active.controller, 'clip-1', 'popIn');
    expect(active.calls).toHaveLength(0);
    const off = harness({});
    writeTitleTextAnimation(off.controller, 'clip-1', 'off');
    expect(off.calls).toHaveLength(0);
  });

  it('stores a six-digit highlight with opaque alpha and keeps a stored alpha byte', () => {
    const absent = harness({ textAnimationPreset: 'wordReveal' });
    writeTitleTextAnimationHighlightColor(absent.controller, 'clip-1', '#00FF00');
    expect(absent.calls).toHaveLength(1);
    expect(absent.calls[0]!.label).toBe('Title highlight color');
    expect(absent.calls[0]!.draft.textAnimationHighlightColor).toBe('#00ff00ff');
    expect(absent.calls[0]!.draft.textAnimationPreset).toBe('wordReveal');
    const translucent = harness({
      textAnimationPreset: 'highlightPop',
      textAnimationHighlightColor: '#ff000080',
    });
    writeTitleTextAnimationHighlightColor(translucent.controller, 'clip-1', '#0000ff');
    expect(translucent.calls).toHaveLength(1);
    expect(translucent.calls[0]!.draft.textAnimationHighlightColor).toBe('#0000ff80');
  });

  it('stores the explicit default yellow on an absent highlight and skips repeats or invalid input', () => {
    const absent = harness({ textAnimationPreset: 'wordReveal' });
    writeTitleTextAnimationHighlightColor(absent.controller, 'clip-1', '#ffd900');
    expect(absent.calls).toHaveLength(1);
    expect(absent.calls[0]!.draft.textAnimationHighlightColor).toBe('#ffd900ff');
    const stored = harness({ textAnimationHighlightColor: '#ffd90080' });
    writeTitleTextAnimationHighlightColor(stored.controller, 'clip-1', '#FFD900');
    expect(stored.calls).toHaveLength(0);
    const invalid = harness({});
    writeTitleTextAnimationHighlightColor(invalid.controller, 'clip-1', 'red');
    writeTitleTextAnimationHighlightColor(invalid.controller, 'clip-1', '#ff00');
    expect(invalid.calls).toHaveLength(0);
  });
});

describe('title text animation group writes (upstream captionGroupTextClipIds)', () => {
  interface GroupCall { ids: string[]; label: string; drafts: Clip[] }
  function groupHarness(clipOverrides: Partial<Clip>[]) {
    const timeline = clipOverrides.map((overrides, index) => ({
      id: `clip-${index + 1}`,
      type: 'title',
      startFrame: index * 30,
      durationFrames: 30,
      scaleX: 1,
      scaleY: 1,
      text: `Cue ${index + 1}`,
      ...overrides,
    } as Clip));
    const calls: GroupCall[] = [];
    const controller = {
      getClips: () => timeline,
      applyClipProperties: (ids: string[], label: string, mutate: (draft: Clip) => boolean) => {
        const drafts = ids
          .map((id) => timeline.find((candidate) => candidate.id === id))
          .filter((candidate): candidate is Clip => candidate !== undefined)
          .map((candidate) => structuredClone(candidate));
        const accepted = drafts.map((draft) => mutate(draft));
        calls.push({ ids, label, drafts });
        return { accepted };
      },
    } as unknown as EditorController;
    return { timeline, calls, controller };
  }

  it('writes one preset to every text clip of the group in one call', () => {
    const { calls, controller } = groupHarness([
      { captionGroupId: 'g1' }, { captionGroupId: 'g1' }, {},
    ]);
    writeTitleTextAnimation(controller, 'clip-1', 'popIn');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ids).toEqual(['clip-1', 'clip-2']);
    expect(calls[0]!.label).toBe('Title animation');
    expect(calls[0]!.drafts.map((draft) => draft.textAnimationPreset)).toEqual(['popIn', 'popIn']);
  });

  it('makes no call when every group member already carries the preset', () => {
    const { calls, controller } = groupHarness([
      { captionGroupId: 'g1', textAnimationPreset: 'popIn' },
      { captionGroupId: 'g1', textAnimationPreset: 'popIn' },
    ]);
    writeTitleTextAnimation(controller, 'clip-1', 'popIn');
    expect(calls).toHaveLength(0);
  });

  it('off clears every member, and a highlight write keeps each clip alpha byte', () => {
    const off = groupHarness([
      { captionGroupId: 'g1', textAnimationPreset: 'wordReveal', textAnimationHighlightColor: '#ff0000ff' },
      { captionGroupId: 'g1', textAnimationPreset: 'wordReveal', textAnimationPerWordFrames: 12 },
    ]);
    writeTitleTextAnimation(off.controller, 'clip-1', 'off');
    expect(off.calls[0]!.drafts.map((draft) => [
      draft.textAnimationPreset, draft.textAnimationPerWordFrames, draft.textAnimationHighlightColor,
    ])).toEqual([[undefined, undefined, undefined], [undefined, undefined, undefined]]);

    const color = groupHarness([
      { captionGroupId: 'g1', textAnimationPreset: 'wordReveal', textAnimationHighlightColor: '#00000080' },
      { captionGroupId: 'g1', textAnimationPreset: 'wordReveal', textAnimationHighlightColor: '#000000ff' },
    ]);
    writeTitleTextAnimationHighlightColor(color.controller, 'clip-1', '#00FF00');
    expect(color.calls[0]!.drafts.map((draft) => draft.textAnimationHighlightColor))
      .toEqual(['#00ff0080', '#00ff00ff']);
  });
});

describe('title text writes on a non-title clip', () => {
  it('refuses every write without touching the controller', () => {
    const { calls, controller } = harness({ type: 'video' });
    writeTitleFillMode(controller, 'clip-1', 'footage');
    writeTitleBlurRadius(controller, 'clip-1', 6);
    writeTitleTilt(controller, 'clip-1', 'x', 10);
    writeTitleLineSpacing(controller, 'clip-1', 12);
    writeTitleFontCase(controller, 'clip-1', 'upper');
    writeTitleAlign(controller, 'clip-1', 'left');
    writeTitleTracking(controller, 'clip-1', 12);
    writeTitleShadowEnabled(controller, 'clip-1', true);
    writeTitleShadowColor(controller, 'clip-1', '#445566');
    writeTitleShadowOpacity(controller, 'clip-1', 0.5);
    writeTitleShadowOffset(controller, 'clip-1', 'x', 10);
    writeTitleShadowBlur(controller, 'clip-1', 12);
    writeTitleTextAnimation(controller, 'clip-1', 'popIn');
    writeTitleTextAnimationHighlightColor(controller, 'clip-1', '#00ff00');
    expect(calls).toHaveLength(0);
  });
});
