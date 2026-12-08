/**
 * The Inspector's keyframe lanes (upstream #535-541, slice 1): one mini-lane
 * per active track, dots at their frames, playhead marker, shared range.
 *
 * Rendered to static markup because the lane is a display surface: the
 * contract is which lanes and dots exist, what each dot announces to a screen
 * reader, and when the whole block disappears. Click/keyboard behaviour is
 * event-level and stays uncovered here; the geometry it depends on is pinned
 * in `lib/keyframe-lane.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../shared/types/project';

// The lanes read the selected clip and the playhead from the timeline store.
// A stand-in makes the fixture clip the test's input instead of a whole seeded
// project.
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
  }),
}));

const { KeyframeLanes } = await import('./KeyframeLanes');

/** Only the fields the lanes read matter; the rest of Clip is irrelevant here. */
function clipWith(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    startFrame: 0,
    durationFrames: 90,
    ...overrides,
  } as Clip;
}

const render = () => renderToStaticMarkup(React.createElement(KeyframeLanes, { clipId: 'clip-1' }));

const countLanes = (html: string) => (html.match(/data-keyframe-lane="/g) ?? []).length;

describe('Inspector keyframe lanes', () => {
  it('renders nothing when the clip has no keyframe tracks', () => {
    state.clip = clipWith({});
    expect(render()).toBe('');
  });

  it('renders one lane for one active track, with a dot per keyframe', () => {
    state.clip = clipWith({
      motionX: [
        { frame: 0, value: 10 },
        { frame: 30, value: 20 },
        { frame: 90, value: 30 },
      ],
    });
    const html = render();

    expect(html).toContain('data-keyframe-lanes');
    expect(countLanes(html)).toBe(1);
    expect(html).toContain('data-keyframe-lane="x"');
    expect(html).toContain('data-keyframe-dot="x:0"');
    expect(html).toContain('data-keyframe-dot="x:30"');
    expect(html).toContain('data-keyframe-dot="x:90"');
    // The dot is a focusable button that announces frame and value.
    expect(html).toContain('aria-label="X keyframe at frame 30, 20 px"');
    expect(html).toContain('aria-pressed="false"');
    // The shared range is labelled at both ends.
    expect(html).toContain('f0');
    expect(html).toContain('f90');
    // Playhead 45 is inside the range, so each lane carries its marker.
    expect(html).toContain('data-lane-playhead');
  });

  it('renders one lane per active track across motion, opacity and volume', () => {
    state.clip = clipWith({
      motionRot: [{ frame: 0, value: 0 }, { frame: 60, value: 45 }],
      opacityTrack: [{ frame: 0, value: 0 }, { frame: 60, value: 1 }],
      volumeDb: [{ frame: 0, value: -6 }, { frame: 60, value: 0 }],
    });
    const html = render();

    expect(countLanes(html)).toBe(3);
    expect(html).toContain('data-keyframe-lane="r"');
    expect(html).toContain('data-keyframe-lane="opacity"');
    expect(html).toContain('data-keyframe-lane="volume"');
    expect(html).toContain('aria-label="Opacity keyframe at frame 60, 100%"');
    expect(html).toContain('aria-label="Volume keyframe at frame 0, -6.0 dB"');
  });

  it('shows a title clip\'s scale tracks as sx/sy lanes', () => {
    // Titles animate text size through the ordinary scale tracks, so the
    // lanes must list them like any other clip's - a type filter here would
    // hide the only tracks a title can carry.
    state.clip = clipWith({
      type: 'title',
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 45, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 45, value: 2 }],
    });
    const html = render();

    expect(countLanes(html)).toBe(2);
    expect(html).toContain('data-keyframe-lane="sx"');
    expect(html).toContain('data-keyframe-lane="sy"');
    expect(html).toContain('aria-label="Scale X keyframe at frame 45, ×2.00"');
  });

  it('widens the shared range to keep keyframes outside the clip span visible', () => {
    state.clip = clipWith({
      startFrame: 20,
      durationFrames: 30,
      motionY: [{ frame: 5, value: 0 }, { frame: 80, value: 100 }],
    });
    const html = render();

    expect(html).toContain('f5');
    expect(html).toContain('f80');
  });

  it('omits the playhead marker when the playhead is outside the lane range', () => {
    state.playhead = 500;
    state.clip = clipWith({ motionX: [{ frame: 0, value: 0 }, { frame: 60, value: 10 }] });
    expect(render()).not.toContain('data-lane-playhead');
    state.playhead = 45;
  });

  it('renders the zoom controls with 1x as the fit stop', () => {
    state.clip = clipWith({ motionX: [{ frame: 0, value: 0 }, { frame: 60, value: 10 }] });
    const html = render();

    expect(html).toContain('data-lane-zoom-in');
    expect(html).toContain('data-lane-zoom-out');
    // At 1x there is nothing to zoom out to, so that button is disabled.
    // Check the attribute on each button tag: the class strings contain
    // Tailwind's `disabled:` variants, which a bare /disabled/ match hits.
    const buttonTag = (marker: string) =>
      html.match(new RegExp(`<button[^>]*${marker}[^>]*>`))?.[0] ?? '';
    expect(buttonTag('data-lane-zoom-out')).toContain('disabled=""');
    expect(buttonTag('data-lane-zoom-in')).not.toContain('disabled=""');
  });

  it('renders a per-lane curve view toggle, dots by default', () => {
    state.clip = clipWith({ motionX: [{ frame: 0, value: 0 }, { frame: 60, value: 10 }] });
    const html = render();

    expect(html).toContain('data-lane-view-toggle="x"');
    expect(html).toContain('aria-label="X lane curve view"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('data-lane-view="dots"');
    // The curve is opt-in: the default markup keeps the dot spine.
    expect(html).not.toContain('data-lane-curve');
  });

  it('shows the selection hint until a dot is selected', () => {
    state.clip = clipWith({ motionX: [{ frame: 0, value: 0 }, { frame: 60, value: 10 }] });
    const html = render();

    expect(html).toContain('Click a dot to select a keyframe');
    expect(html).not.toContain('data-lane-selection');
  });

  it('documents add and remove gestures on the lane and its dots', () => {
    state.clip = clipWith({ motionX: [{ frame: 0, value: 0 }, { frame: 60, value: 10 }] });
    const html = render();

    // The lane is a labelled group whose description explains the add gesture.
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="X keyframe lane"');
    expect(html).toContain('data-lane-add-hint');
    expect(html).toContain('Double-click to add a keyframe at the clicked frame');
    // Dots expose the remove gesture to assistive tech and in their tooltip.
    expect(html).toContain('aria-keyshortcuts="Delete Backspace Insert"');
    expect(html).toContain('press Delete to remove this keyframe');
    expect(html).toContain('Alt+click or Delete to remove');
    // The visible hint teaches both gestures and the keyboard add.
    expect(html).toContain('double-click a lane adds at that frame');
    expect(html).toContain('Insert adds at the playhead');
  });
});
