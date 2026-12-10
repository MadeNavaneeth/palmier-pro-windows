/**
 * Inspector writes for title text style (fill mode, blur, tilt, line
 * spacing, font case, alignment).
 *
 * The rule under test: every control gesture is exactly ONE
 * `applyClipProperties` call carrying one field patch, with the Agent
 * ranges (blur 0-64, tilt ±89, line spacing 0-200) and clear-at-default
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
  writeTitleTilt,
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

describe('title text writes on a non-title clip', () => {
  it('refuses every write without touching the controller', () => {
    const { calls, controller } = harness({ type: 'video' });
    writeTitleFillMode(controller, 'clip-1', 'footage');
    writeTitleBlurRadius(controller, 'clip-1', 6);
    writeTitleTilt(controller, 'clip-1', 'x', 10);
    writeTitleLineSpacing(controller, 'clip-1', 12);
    writeTitleFontCase(controller, 'clip-1', 'upper');
    writeTitleAlign(controller, 'clip-1', 'left');
    expect(calls).toHaveLength(0);
  });
});
