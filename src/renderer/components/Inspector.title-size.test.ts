/**
 * The Inspector's paired Size keyframe control for title clips (upstream
 * #535-541's Inspector Size row).
 *
 * Rendered to static markup because the contract is which controls exist and
 * what they announce: one Size row whose chips are the union of both scale
 * axes (not one row per axis), the easing selector only once there are two
 * frames, and nothing at all for a non-title clip. The pairing arithmetic and
 * its one-undo-step write are pinned in `lib/title-size-track.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../shared/types/project';

// The control reads the selected clip and the playhead from the timeline
// store. A stand-in makes the fixture clip the test's input.
const state = vi.hoisted(() => ({
  clip: undefined as Clip | undefined,
  playhead: 45,
}));

vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) => selector({
    getScopeTimeline: () => ({
      clips: state.clip ? [state.clip] : [],
      playheadFrame: state.playhead,
    }),
    controller: { applyClipProperties: () => {} },
  }),
}));

const { TitleSizeKeyframeControls } = await import('./Inspector');

/** Only the fields the control reads matter; the rest of Clip is irrelevant. */
function clipWith(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    type: 'title',
    startFrame: 0,
    durationFrames: 90,
    scaleX: 1,
    scaleY: 1,
    ...overrides,
  } as Clip;
}

const render = () =>
  renderToStaticMarkup(React.createElement(TitleSizeKeyframeControls, { clipId: 'clip-1' }));

const chipCount = (html: string) => (html.match(/data-title-size-chip="/g) ?? []).length;

describe('Inspector title size keyframes', () => {
  beforeEach(() => {
    state.playhead = 45;
  });

  it('renders nothing without a clip', () => {
    state.clip = undefined;
    expect(render()).toBe('');
  });

  it('renders nothing for a non-title clip', () => {
    // Non-title clips keep MotionControls' independent per-axis chips.
    state.clip = clipWith({ type: 'video' });
    expect(render()).toBe('');
  });

  it('renders one Size row whose chips are the union of both axes', () => {
    state.clip = clipWith({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }],
    });
    const html = render();

    expect(html).toContain('data-title-size-keyframes');
    expect(html).toContain('data-add-keyframe="title-size"');
    expect(html).toContain('data-title-size-input');
    // Two frames across the pair, not three points across two rows.
    expect(chipCount(html)).toBe(2);
    expect(html).toContain('data-title-size-chip="0"');
    expect(html).toContain('data-title-size-chip="30"');
  });

  it('hides the easing selector until the pair has two frames', () => {
    state.clip = clipWith({
      motionScaleX: [{ frame: 0, value: 1 }],
      motionScaleY: [{ frame: 0, value: 1 }],
    });
    // One frame is a point, not a segment: nothing to ease yet.
    expect(render()).not.toContain('data-easing="title-size"');
  });

  it('shows the easing selector once the pair has two frames', () => {
    state.clip = clipWith({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }],
    });
    const html = render();
    expect(html).toContain('data-easing="title-size"');
    expect(html).toContain('aria-label="Title size keyframe easing"');
  });

  it('shows the effective size factor at the playhead in the number field', () => {
    state.playhead = 60;
    state.clip = clipWith({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 4 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
    });
    // The smaller axis, matching titleTextScaleAt's minimum over ratios.
    expect(render()).toContain('value="2"');
  });

  it('shows the factor, not the raw axis value, when the static axes differ', () => {
    state.playhead = 60;
    state.clip = clipWith({
      scaleX: 1,
      scaleY: 2,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
      motionScaleY: [{ frame: 0, value: 2 }, { frame: 60, value: 4 }],
    });
    const html = render();
    // Both axes are at 2x their static size; the Y track stores 4.
    expect(html).toContain('value="2"');
    expect(html).not.toContain('value="4"');
  });
});
