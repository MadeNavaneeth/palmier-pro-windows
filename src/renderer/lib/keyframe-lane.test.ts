/**
 * Geometry and hit-testing coverage for the Inspector's keyframe lanes.
 *
 * The repository has no DOM test setup, so the lane arithmetic the component
 * relies on is pinned here: the shared range (clip span widened by outside
 * keyframes), frame->x and x->frame at several zoom widths, nearest-keyframe
 * hit testing, and arrow stepping.
 */

import { describe, expect, it } from 'vitest';
import {
  LANE_ZOOM_STEPS,
  frameToLaneFraction,
  frameToLaneX,
  laneRange,
  laneSpan,
  laneXToFrame,
  nearestKeyframeFrame,
  nearestKeyframeToX,
  nextLaneZoom,
  stepKeyframeFrame,
} from './keyframe-lane';

const RANGE = { start: 0, end: 100 };
const TRACK = [
  { frame: 0, value: 10 },
  { frame: 30, value: 20 },
  { frame: 60, value: 30 },
  { frame: 90, value: 40 },
];

describe('laneRange', () => {
  it('uses the clip span when every keyframe is inside it', () => {
    const inside = [{ frame: 20, value: 0 }, { frame: 40, value: 1 }];
    expect(laneRange(10, 50, [inside])).toEqual({ start: 10, end: 60 });
  });

  it('widens to include keyframes that fell outside the clip span', () => {
    // Tracks are absolute-timeline frames and survive trims, so a dot before
    // the clip start or after its end must stay visible.
    expect(laneRange(20, 30, [[{ frame: 5, value: 0 }], [{ frame: 80, value: 1 }]]))
      .toEqual({ start: 5, end: 80 });
  });

  it('never returns a zero span for a zero-duration clip', () => {
    const range = laneRange(7, 0, []);
    expect(range).toEqual({ start: 7, end: 8 });
    expect(laneSpan(range)).toBe(1);
  });
});

describe('frameToLaneFraction / frameToLaneX', () => {
  it('maps the range ends to 0 and 1', () => {
    expect(frameToLaneFraction(0, RANGE)).toBe(0);
    expect(frameToLaneFraction(50, RANGE)).toBe(0.5);
    expect(frameToLaneFraction(100, RANGE)).toBe(1);
  });

  it('clamps frames outside the range instead of rendering off-lane', () => {
    expect(frameToLaneFraction(-10, RANGE)).toBe(0);
    expect(frameToLaneFraction(140, RANGE)).toBe(1);
  });

  it('scales with lane width, which is how zoom is applied', () => {
    // Zoom renders the same range into a wider lane: x scales linearly with
    // width, so the 2x lane puts frame 30 twice as far from the left edge.
    const at1x = frameToLaneX(30, RANGE, 200);
    const at2x = frameToLaneX(30, RANGE, 400);
    expect(at1x).toBe(60);
    expect(at2x).toBe(120);
    expect(at2x).toBe(at1x * 2);
  });

  it('treats a negative width as empty rather than mirrored', () => {
    expect(frameToLaneX(50, RANGE, -10)).toBe(0);
  });
});

describe('laneXToFrame', () => {
  it('inverts frameToLaneX, rounded to whole frames', () => {
    for (const frame of [0, 17, 30, 64, 100]) {
      expect(laneXToFrame(frameToLaneX(frame, RANGE, 320), RANGE, 320)).toBe(frame);
    }
  });

  it('clamps x outside the lane and handles a zero width', () => {
    expect(laneXToFrame(-40, RANGE, 200)).toBe(0);
    expect(laneXToFrame(999, RANGE, 200)).toBe(100);
    expect(laneXToFrame(50, RANGE, 0)).toBe(0);
  });

  it('rounds to the nearest frame', () => {
    // 1px at a 200px lane over 100 frames is half a frame.
    expect(laneXToFrame(101, RANGE, 200)).toBe(51);
    expect(laneXToFrame(99, RANGE, 200)).toBe(50);
  });
});

describe('nearestKeyframeFrame / nearestKeyframeToX', () => {
  it('finds the closest keyframe', () => {
    expect(nearestKeyframeFrame(TRACK, 44)).toBe(30);
    expect(nearestKeyframeFrame(TRACK, 46)).toBe(60);
    expect(nearestKeyframeFrame(TRACK, -5)).toBe(0);
    expect(nearestKeyframeFrame(TRACK, 500)).toBe(90);
  });

  it('keeps the earlier point on a tie', () => {
    expect(nearestKeyframeFrame(TRACK, 45)).toBe(30);
  });

  it('is undefined without a track', () => {
    expect(nearestKeyframeFrame(undefined, 10)).toBeUndefined();
    expect(nearestKeyframeFrame([], 10)).toBeUndefined();
    expect(nearestKeyframeToX(undefined, 10, RANGE, 200)).toBeUndefined();
  });

  it('compares distances before rounding the clicked frame', () => {
    // x=90.8 in a 200px lane over 0..100 is frame 45.4: nearer 60 (14.6)
    // than 30 (15.4). Rounding first gives 45, a tie the earlier point wins.
    const track = [{ frame: 30, value: 0 }, { frame: 60, value: 1 }];
    expect(nearestKeyframeToX(track, 90.8, RANGE, 200)).toBe(60);
  });

  it('hit-tests a lane click at zoom', () => {
    // Frame 60 sits at x=120 in a 200px lane, x=240 in the 400px (2x) lane.
    expect(nearestKeyframeToX(TRACK, 118, RANGE, 200)).toBe(60);
    expect(nearestKeyframeToX(TRACK, 238, RANGE, 400)).toBe(60);
    // Far right of the lane is nearest the last dot.
    expect(nearestKeyframeToX(TRACK, 399, RANGE, 400)).toBe(90);
  });
});

describe('stepKeyframeFrame', () => {
  it('steps to the neighbouring keyframe in each direction', () => {
    expect(stepKeyframeFrame(TRACK, 30, 1)).toBe(60);
    expect(stepKeyframeFrame(TRACK, 30, -1)).toBe(0);
  });

  it('stops at the ends instead of wrapping', () => {
    expect(stepKeyframeFrame(TRACK, 90, 1)).toBeUndefined();
    expect(stepKeyframeFrame(TRACK, 0, -1)).toBeUndefined();
    expect(stepKeyframeFrame(undefined, 0, 1)).toBeUndefined();
  });

  it('works from a frame that is not itself a keyframe', () => {
    expect(stepKeyframeFrame(TRACK, 45, 1)).toBe(60);
    expect(stepKeyframeFrame(TRACK, 45, -1)).toBe(30);
  });
});

describe('nextLaneZoom', () => {
  it('walks the zoom stops in both directions and clamps', () => {
    expect(nextLaneZoom(1, 1)).toBe(1.5);
    expect(nextLaneZoom(1.5, 1)).toBe(2);
    expect(nextLaneZoom(3, 1)).toBe(3);
    expect(nextLaneZoom(1, -1)).toBe(1);
    expect(nextLaneZoom(2, -1)).toBe(1.5);
  });

  it('has 1x as the fit-to-width stop', () => {
    expect(LANE_ZOOM_STEPS[0]).toBe(1);
  });
});
