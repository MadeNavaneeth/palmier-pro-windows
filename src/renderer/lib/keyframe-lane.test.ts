/**
 * Geometry and hit-testing coverage for the Inspector's keyframe lanes.
 *
 * The repository has no DOM test setup, so the lane arithmetic the component
 * relies on is pinned here: the shared range (clip span widened by outside
 * keyframes), frame->x and x->frame at several zoom widths, nearest-keyframe
 * hit testing, and arrow stepping.
 */

import { describe, expect, it } from 'vitest';
import { evaluateMotion, sanitizeMotion } from '../../shared/media/motion';
import type { Clip } from '../../shared/types/project';
import {
  KEYFRAME_GRAB_RADIUS_PX,
  addKeyframeToTrack,
  LANE_CURVE_HEIGHT_PX,
  LANE_CURVE_INSET_PX,
  LANE_CURVE_SAMPLES_PER_SEGMENT,
  LANE_DRAG_VALUE_DECIMALS,
  LANE_ZOOM_STEPS,
  clampKeyframeFrame,
  dragCurveKeyframeTarget,
  dragKeyframeInTrack,
  dragKeyframeTargetFrame,
  frameToLaneFraction,
  frameToLaneX,
  grabCurveKeyframeAt,
  grabKeyframeAtX,
  laneCurvePolyline,
  laneDragValueRange,
  laneRange,
  lanesForClip,
  laneSpan,
  laneValueAtFrame,
  laneValueRange,
  laneXToFrame,
  laneYToValue,
  moveKeyframeInTrack,
  nearestKeyframeFrame,
  nearestKeyframeToX,
  nextLaneZoom,
  quantizeLaneValue,
  removeKeyframeFromTrack,
  sampleLaneCurve,
  stepKeyframeFrame,
  valueToLaneFraction,
  valueToLaneY,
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

describe('grabKeyframeAtX', () => {
  // 200px lane over 0..100: two pixels per frame.
  const WIDTH = 200;

  it('grabs the nearest dot within the radius', () => {
    expect(grabKeyframeAtX(TRACK, 61, RANGE, WIDTH)).toBe(30);
    expect(grabKeyframeAtX(TRACK, 119, RANGE, WIDTH)).toBe(60);
    expect(grabKeyframeAtX(TRACK, 181, RANGE, WIDTH)).toBe(90);
  });

  it('returns nothing when the nearest dot is outside the radius', () => {
    // Frame 30's dot sits at x=60; x=50 is ten pixels away.
    expect(grabKeyframeAtX(TRACK, 50, RANGE, WIDTH)).toBeUndefined();
    expect(grabKeyframeAtX(TRACK, 100, RANGE, WIDTH)).toBeUndefined();
  });

  it('keeps the earlier dot on a tie', () => {
    const tied = [{ frame: 10, value: 0 }, { frame: 20, value: 1 }];
    // Dots at x=20 and x=40; x=30 is equidistant, so the earlier frame wins.
    expect(grabKeyframeAtX(tied, 30, RANGE, WIDTH, 12)).toBe(10);
  });

  it('has a grab radius wider than the 8px dot and no track hint', () => {
    expect(KEYFRAME_GRAB_RADIUS_PX).toBeGreaterThanOrEqual(8);
    expect(grabKeyframeAtX(undefined, 0, RANGE, WIDTH)).toBeUndefined();
    expect(grabKeyframeAtX([], 0, RANGE, WIDTH)).toBeUndefined();
  });
});

describe('dragKeyframeTargetFrame', () => {
  const WIDTH = 200;

  it('snaps the pointer to a whole frame', () => {
    // x=90.8 is frame 45.4 at 2px/frame, which snaps to 45.
    expect(dragKeyframeTargetFrame(TRACK, 30, 90.8, RANGE, WIDTH)).toBe(45);
  });

  it('clamps between the neighbours instead of crossing them', () => {
    // Dragging 30 rightwards may not reach or pass 60.
    expect(dragKeyframeTargetFrame(TRACK, 30, 190, RANGE, WIDTH)).toBe(59);
    // Dragging 30 leftwards may not reach or pass 0.
    expect(dragKeyframeTargetFrame(TRACK, 30, 0, RANGE, WIDTH)).toBe(1);
  });

  it('clamps to the shared range at the ends and without neighbours', () => {
    expect(dragKeyframeTargetFrame(TRACK, 0, -50, RANGE, WIDTH)).toBe(0);
    // The last point has no next neighbour, so the range end is the bound.
    expect(dragKeyframeTargetFrame(TRACK, 90, 400, RANGE, WIDTH)).toBe(100);
    // A one-point track has no neighbours, so only the range bounds it.
    const single = [{ frame: 30, value: 0 }];
    expect(dragKeyframeTargetFrame(single, 30, -50, RANGE, WIDTH)).toBe(0);
    expect(dragKeyframeTargetFrame(single, 30, 400, RANGE, WIDTH)).toBe(100);
  });

  it('is a no-op at the frame the dot already occupies', () => {
    expect(dragKeyframeTargetFrame(TRACK, 30, 60, RANGE, WIDTH)).toBe(30);
  });

  it('falls back to the pointer frame for an unknown source', () => {
    expect(dragKeyframeTargetFrame(TRACK, 45, 120, RANGE, WIDTH)).toBe(60);
  });
});

describe('clampKeyframeFrame', () => {
  it('re-clamps a stored destination against neighbours that moved mid-drag', () => {
    // The drag was clamped to 59 while the next point sat at 60; an external
    // edit then moved that neighbour to 40 before pointerup.
    const changed = [{ frame: 0, value: 0 }, { frame: 30, value: 1 }, { frame: 40, value: 2 }];
    expect(clampKeyframeFrame(changed, 30, 59, RANGE)).toBe(39);
  });

  it('clamps to the range when the source no longer exists', () => {
    expect(clampKeyframeFrame(TRACK, 45, 500, RANGE)).toBe(100);
    expect(clampKeyframeFrame(TRACK, 45, -5, RANGE)).toBe(0);
  });

  it('leaves a still-valid destination alone', () => {
    expect(clampKeyframeFrame(TRACK, 30, 45, RANGE)).toBe(45);
  });
});

describe('moveKeyframeInTrack', () => {
  it('moves one point and keeps its value and easing', () => {
    const track = [
      { frame: 0, value: 10 },
      { frame: 30, value: 20, easing: 'easeIn' as const },
      { frame: 60, value: 30 },
    ];
    const moved = moveKeyframeInTrack(track, 30, 45);
    expect(moved).toEqual([
      { frame: 0, value: 10 },
      { frame: 45, value: 20, easing: 'easeIn' },
      { frame: 60, value: 30 },
    ]);
    // The input track is untouched.
    expect(track[1]!.frame).toBe(30);
  });

  it('returns nothing for a no-op, an unknown source or an occupied target', () => {
    expect(moveKeyframeInTrack(TRACK, 30, 30)).toBeUndefined();
    expect(moveKeyframeInTrack(TRACK, 45, 50)).toBeUndefined();
    expect(moveKeyframeInTrack(TRACK, 30, 60)).toBeUndefined();
  });

  it('keeps the result sorted even if a caller crosses points', () => {
    // The drag clamps before calling this, but the helper must never hand a
    // track writer an unsorted track.
    expect(moveKeyframeInTrack(TRACK, 60, 5)?.map((point) => point.frame))
      .toEqual([0, 5, 30, 90]);
  });
});

describe('laneValueAtFrame', () => {
  it('captures the evaluated value, so an added point sits on the curve', () => {
    // Same evaluator playback uses, including eased segments: at frame 45 the
    // track is halfway between 20 (frame 30) and 30 (frame 60).
    expect(laneValueAtFrame(TRACK, 45)).toBe(evaluateMotion(TRACK, 45));
    expect(laneValueAtFrame(TRACK, 45)).toBe(25);
    const eased = [{ frame: 0, value: 0, easing: 'easeIn' as const }, { frame: 10, value: 100 }];
    expect(laneValueAtFrame(eased, 5)).toBe(evaluateMotion(eased, 5));
    expect(laneValueAtFrame(eased, 5)).toBe(25);
  });

  it('clamps outside the ends exactly like playback', () => {
    expect(laneValueAtFrame(TRACK, -50)).toBe(10);
    expect(laneValueAtFrame(TRACK, 0)).toBe(10);
    expect(laneValueAtFrame(TRACK, 500)).toBe(40);
    expect(laneValueAtFrame(TRACK, 90)).toBe(40);
  });

  it('falls back to the static value when there is no track', () => {
    expect(laneValueAtFrame(undefined, 30, 12)).toBe(12);
    expect(laneValueAtFrame([], 30, -3)).toBe(-3);
    expect(laneValueAtFrame(undefined, 30)).toBe(0);
  });
});

describe('addKeyframeToTrack', () => {
  it('inserts the captured point in frame order and keeps the others', () => {
    const added = addKeyframeToTrack(TRACK, 45, 25);
    expect(added.map((point) => point.frame)).toEqual([0, 30, 45, 60, 90]);
    expect(added.find((point) => point.frame === 45)).toEqual({ frame: 45, value: 25 });
    // Existing points, easing included, are untouched.
    const eased = [
      { frame: 0, value: 1, easing: 'easeIn' as const },
      { frame: 10, value: 2 },
    ];
    expect(addKeyframeToTrack(eased, 5, 1.5)).toEqual([
      { frame: 0, value: 1, easing: 'easeIn' },
      { frame: 5, value: 1.5 },
      { frame: 10, value: 2 },
    ]);
    // The input track is not mutated.
    expect(TRACK).toHaveLength(4);
  });

  it('creates a one-point track when the track is absent or empty', () => {
    expect(addKeyframeToTrack(undefined, 12, 7)).toEqual([{ frame: 12, value: 7 }]);
    expect(addKeyframeToTrack([], 12, 7)).toEqual([{ frame: 12, value: 7 }]);
  });

  it('leaves duplicate frames to the sanitizer, which keeps the new point', () => {
    // The component only adds on empty lane space, so this is the defensive
    // path: the motion sanitizer collapses same-frame points last-wins.
    const duplicated = addKeyframeToTrack(TRACK, 30, 99);
    expect(duplicated).toHaveLength(5);
    expect(sanitizeMotion(duplicated)).toEqual([
      { frame: 0, value: 10 },
      { frame: 30, value: 99 },
      { frame: 60, value: 30 },
      { frame: 90, value: 40 },
    ]);
  });

  it('keeps a two-point track valid and a one-point track legal', () => {
    const single = [{ frame: 10, value: 4 }];
    const two = addKeyframeToTrack(single, 20, 4);
    expect(sanitizeMotion(two)).toEqual(two);
    // One point is legal in the Inspector even though the sanitizer refuses
    // it; the component keeps it as-is, the same rule drag uses.
    expect(sanitizeMotion(single)).toBeUndefined();
  });
});

describe('removeKeyframeFromTrack', () => {
  it('removes only the requested frame and keeps values and easing', () => {
    const track = [
      { frame: 0, value: 10 },
      { frame: 30, value: 20, easing: 'easeOut' as const },
      { frame: 60, value: 30 },
    ];
    expect(removeKeyframeFromTrack(track, 30)).toEqual([
      { frame: 0, value: 10 },
      { frame: 60, value: 30 },
    ]);
    expect(track).toHaveLength(3);
  });

  it('is undefined when there is nothing to remove', () => {
    expect(removeKeyframeFromTrack(undefined, 0)).toBeUndefined();
    expect(removeKeyframeFromTrack([], 0)).toBeUndefined();
    expect(removeKeyframeFromTrack(TRACK, 45)).toBeUndefined();
  });

  it('returns an empty track for the last point, which callers clear', () => {
    expect(removeKeyframeFromTrack([{ frame: 7, value: 3 }], 7)).toEqual([]);
    // Nothing is left for the selection to point at.
    expect(nearestKeyframeFrame([], 7)).toBeUndefined();
  });

  it('hands short remainders back to the writer rules', () => {
    // Motion/volume accept one point; the opacity writer requires two, so the
    // component clears instead of submitting a one-point opacity track.
    const two = [{ frame: 0, value: 0 }, { frame: 10, value: 1 }];
    const one = removeKeyframeFromTrack(two, 0);
    expect(one).toEqual([{ frame: 10, value: 1 }]);
    // The shared sanitizer refuses a one-point remainder: that is why the
    // opacity writer clears, while motion/volume keep it via `?? next`.
    expect(sanitizeMotion(one)).toBeUndefined();
  });
});

describe('laneValueRange / valueToLaneFraction / valueToLaneY', () => {
  it('spans the min and max keyframe value', () => {
    expect(laneValueRange([
      { frame: 0, value: 30 },
      { frame: 10, value: -5 },
      { frame: 20, value: 12 },
    ])).toEqual({ min: -5, max: 30 });
  });

  it('collapses to the single value of a one-point track', () => {
    expect(laneValueRange([{ frame: 7, value: 42 }])).toEqual({ min: 42, max: 42 });
    expect(laneValueRange([])).toEqual({ min: 0, max: 0 });
  });

  it('normalizes min to 0, max to 1 and clamps outside the range', () => {
    const range = { min: 10, max: 20 };
    expect(valueToLaneFraction(10, range)).toBe(0);
    expect(valueToLaneFraction(15, range)).toBe(0.5);
    expect(valueToLaneFraction(20, range)).toBe(1);
    expect(valueToLaneFraction(5, range)).toBe(0);
    expect(valueToLaneFraction(25, range)).toBe(1);
  });

  it('puts a degenerate range on the middle line instead of dividing by zero', () => {
    const flat = { min: 5, max: 5 };
    expect(valueToLaneFraction(5, flat)).toBe(0.5);
    expect(valueToLaneY(5, flat)).toBe(50);
    expect(valueToLaneY(5, flat, 20)).toBe(10);
  });

  it('inverts y so the maximum sits at the top', () => {
    const range = { min: 0, max: 100 };
    expect(valueToLaneY(0, range)).toBe(100);
    expect(valueToLaneY(100, range)).toBe(0);
    expect(valueToLaneY(25, range)).toBe(75);
    expect(valueToLaneY(100, range, 20)).toBe(0);
  });
});

describe('sampleLaneCurve', () => {
  const TRACK_2 = [{ frame: 0, value: 0 }, { frame: 100, value: 100 }];
  const RANGE_2 = { start: 0, end: 100 };

  it('samples each easing through the shared playback curve', () => {
    const expectedMidpoint = { linear: 50, easeIn: 25, easeOut: 75, easeInOut: 50 };
    for (const easing of ['linear', 'easeIn', 'easeOut', 'easeInOut'] as const) {
      const samples = sampleLaneCurve([{ ...TRACK_2[0]!, easing }, TRACK_2[1]!], RANGE_2, 8);
      // The first keyframe plus 8 samples per segment.
      expect(samples).toHaveLength(1 + 8);
      expect(samples[0]).toEqual({ frame: 0, value: 0 });
      expect(samples[samples.length - 1]).toEqual({ frame: 100, value: 100 });
      // u = 0.5 is sample 4 of 8.
      const midpoint = samples[4]!;
      expect(midpoint.frame).toBe(50);
      expect(midpoint.value).toBeCloseTo(expectedMidpoint[easing], 6);
    }
  });

  it('distinguishes easeInOut from linear away from the midpoint', () => {
    const track = [{ frame: 0, value: 0, easing: 'easeInOut' as const }, { frame: 100, value: 100 }];
    const samples = sampleLaneCurve(track, RANGE_2, 8);
    expect(samples[2]!.value).toBeCloseTo(12.5, 6); // u = 0.25
    expect(samples[6]!.value).toBeCloseTo(87.5, 6); // u = 0.75
  });

  it('keeps the curve flat outside the first and last keyframe', () => {
    const track = [{ frame: 20, value: 5 }, { frame: 40, value: 15 }];
    const samples = sampleLaneCurve(track, { start: 0, end: 60 }, 4);
    // Flat start + first keyframe + 4 samples + flat end.
    expect(samples).toHaveLength(7);
    expect(samples[0]).toEqual({ frame: 0, value: 5 });
    expect(samples[samples.length - 1]).toEqual({ frame: 60, value: 15 });
    expect(samples.filter((sample) => sample.frame < 20).every((sample) => sample.value === 5)).toBe(true);
    expect(samples.filter((sample) => sample.frame > 40).every((sample) => sample.value === 15)).toBe(true);
  });

  it('draws a single-point track as one flat line', () => {
    expect(sampleLaneCurve([{ frame: 30, value: 7 }], { start: 0, end: 60 })).toEqual([
      { frame: 0, value: 7 },
      { frame: 30, value: 7 },
      { frame: 60, value: 7 },
    ]);
  });

  it('has a default sample density and never returns zero samples per segment', () => {
    const track = [{ frame: 0, value: 0 }, { frame: 10, value: 10 }];
    expect(sampleLaneCurve(track, { start: 0, end: 10 }))
      .toHaveLength(1 + LANE_CURVE_SAMPLES_PER_SEGMENT);
    expect(sampleLaneCurve(track, { start: 0, end: 10 }, 0)).toHaveLength(2);
    expect(sampleLaneCurve([], { start: 0, end: 10 })).toEqual([]);
  });
});

describe('laneCurvePolyline', () => {
  const TRACK = [{ frame: 0, value: 0 }, { frame: 100, value: 100 }];
  const RANGE = { start: 0, end: 100 };

  it('maps frames through frameToLaneFraction and values through the value span', () => {
    // Two samples: frames 0, 50, 100 -> x 0, 50, 100; values 0, 50, 100 -> y 100, 50, 0.
    expect(laneCurvePolyline(TRACK, RANGE, laneValueRange(TRACK), 2))
      .toBe('0.00,100.00 50.00,50.00 100.00,0.00');
  });

  it('reuses the same x mapping as the dots', () => {
    const xs = laneCurvePolyline(TRACK, RANGE, laneValueRange(TRACK), 2)
      .split(' ')
      .map((pair) => Number(pair.split(',')[0]));
    expect(xs).toEqual([0, 50, 100].map((frame) => frameToLaneFraction(frame, RANGE) * 100));
  });
});

describe('laneYToValue', () => {
  it('inverts valueToLaneY at the same fraction', () => {
    const range = { min: 10, max: 20 };
    for (const value of [10, 12.5, 15, 20]) {
      expect(laneYToValue(valueToLaneY(value, range), range)).toBeCloseTo(value, 6);
      expect(laneYToValue(valueToLaneY(value, range, 20), range, 20)).toBeCloseTo(value, 6);
    }
  });

  it('clamps y outside the box instead of returning values outside the range', () => {
    const range = { min: 0, max: 100 };
    // Above the top is the maximum: y is inverted.
    expect(laneYToValue(-50, range)).toBe(100);
    expect(laneYToValue(500, range)).toBe(0);
  });

  it('returns the single value of a degenerate range and handles a zero height', () => {
    expect(laneYToValue(0, { min: 5, max: 5 })).toBe(5);
    expect(laneYToValue(50, { min: 5, max: 5 }, 20)).toBe(5);
    expect(laneYToValue(5, { min: 0, max: 10 }, 0)).toBe(0);
    expect(laneYToValue(Number.NaN, { min: 0, max: 10 })).toBe(0);
  });
});

describe('quantizeLaneValue', () => {
  it('rounds to four decimals by default', () => {
    expect(LANE_DRAG_VALUE_DECIMALS).toBe(4);
    expect(quantizeLaneValue(0.123456)).toBe(0.1235);
    expect(quantizeLaneValue(-2.000049)).toBe(-2);
    expect(quantizeLaneValue(10)).toBe(10);
  });

  it('accepts a custom precision and never returns NaN', () => {
    expect(quantizeLaneValue(1.23456, 2)).toBe(1.23);
    expect(quantizeLaneValue(Number.NaN)).toBe(0);
    expect(quantizeLaneValue(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('laneDragValueRange', () => {
  it('uses the track span when it has one', () => {
    expect(laneDragValueRange(TRACK)).toEqual({ min: 10, max: 40 });
  });

  it('expands a flat track so vertical dragging has height', () => {
    expect(laneDragValueRange([{ frame: 0, value: 42 }])).toEqual({ min: 41, max: 43 });
    expect(laneDragValueRange([{ frame: 0, value: 5 }, { frame: 10, value: 5 }]))
      .toEqual({ min: 4, max: 6 });
  });

  it('stays inside the lane domain when it has one', () => {
    // One opacity point at 0.5: a +/-1 window would overshoot 0..1.
    expect(laneDragValueRange([{ frame: 0, value: 0.5 }], { min: 0, max: 1 }))
      .toEqual({ min: 0, max: 1 });
    // At a domain edge the window is one-sided rather than empty.
    expect(laneDragValueRange([{ frame: 0, value: 1 }], { min: 0, max: 1 }))
      .toEqual({ min: 0, max: 1 });
    expect(laneDragValueRange([{ frame: 0, value: -60 }], { min: -60, max: 15 }))
      .toEqual({ min: -60, max: -59 });
    // A one-sided domain: title text size has only a positive floor.
    expect(laneDragValueRange([{ frame: 0, value: 1 }], { min: 0.01 }))
      .toEqual({ min: 0.01, max: 2 });
  });

  it('never rewrites an existing span with the lane bounds', () => {
    // A title scale of 0.005 is below the Size input's 0.01 floor but valid in
    // a stored track; a frame-only drag must be able to keep it.
    expect(laneDragValueRange(
      [{ frame: 0, value: 0.005 }, { frame: 10, value: 1 }],
      { min: 0.01 },
    )).toEqual({ min: 0.005, max: 1 });
  });
});

describe('lanesForClip value bounds', () => {
  const clip = (overrides: Record<string, unknown>) => ({
    id: 'clip-1',
    startFrame: 0,
    durationFrames: 30,
    ...overrides,
  }) as unknown as Clip;

  it("floors a title's scale lanes above zero but leaves media scale signed", () => {
    const scale = [{ frame: 0, value: 1 }, { frame: 10, value: 2 }];
    const title = lanesForClip(clip({ type: 'title', motionScaleX: scale }));
    expect(title.find((lane) => lane.id === 'sx')?.valueBounds).toEqual({ min: 0.01 });
    // A negative media scale is a flip, so it keeps its sign.
    const media = lanesForClip(clip({ type: 'video', motionScaleX: scale }));
    expect(media.find((lane) => lane.id === 'sx')?.valueBounds).toBeUndefined();
  });

  it('gives opacity and volume their domains', () => {
    const lanes = lanesForClip(clip({
      opacityTrack: [{ frame: 0, value: 0 }, { frame: 10, value: 1 }],
      volumeDb: [{ frame: 0, value: -6 }, { frame: 10, value: 0 }],
    }));
    expect(lanes.find((lane) => lane.id === 'opacity')?.valueBounds).toEqual({ min: 0, max: 1 });
    expect(lanes.find((lane) => lane.id === 'volume')?.valueBounds).toEqual({ min: -60, max: 15 });
  });
});

describe('dragCurveKeyframeTarget', () => {
  const WIDTH = 200;
  const VALUE_RANGE = { min: 10, max: 40 };
  const origin = (overrides: Partial<{ frame: number; y: number }> = {}) => ({
    frame: 30,
    y: 6,
    ...overrides,
  });

  it('plans frame and value together', () => {
    // x=90 is frame 45 at 2px/frame; from the middle (y=6) to the top (y=0)
    // is half the 12px box: +15 across the 30-wide range on top of the
    // point's value, 20.
    const target = dragCurveKeyframeTarget(TRACK, origin(), 90, 0, RANGE, WIDTH, VALUE_RANGE);
    expect(target?.frame).toBe(45);
    expect(target?.value).toBe(35);
    expect(target?.valueMoved).toBe(true);
  });

  it('keeps the current value on a horizontal-only drag, without quantizing it', () => {
    // 0.123456 has more decimals than the drag precision; a press that never
    // moved vertically must not round it into an edit, and a value changed
    // under the pointer (undo) is what a frame-only move must keep.
    const track = [
      { frame: 0, value: 0 },
      { frame: 30, value: 0.123456 },
      { frame: 60, value: 1 },
    ];
    const target = dragCurveKeyframeTarget(
      track, origin({ y: 4 }), 90, 4, RANGE, WIDTH, { min: 0, max: 1 },
    );
    expect(target?.frame).toBe(45);
    expect(target?.value).toBe(0.123456);
    // The sticky flag, not value equality, is what the commit keys off.
    expect(target?.valueMoved).toBe(false);
  });

  it('keeps an off-centre grab offset instead of snapping to the pointer', () => {
    // Grabbed 4px above the dot: holding that y leaves the value alone, and
    // moving down maps the delta from there, not the absolute pointer y.
    expect(dragCurveKeyframeTarget(TRACK, origin({ y: 2 }), 60, 2, RANGE, WIDTH, VALUE_RANGE)?.value)
      .toBe(20);
    expect(dragCurveKeyframeTarget(TRACK, origin({ y: 2 }), 60, 5, RANGE, WIDTH, VALUE_RANGE)?.value)
      .toBe(12.5);
  });

  it('clamps the frame between neighbours and a moved value to the range', () => {
    // Dragging 30 rightwards may not reach or pass 60.
    const target = dragCurveKeyframeTarget(TRACK, origin(), 190, -100, RANGE, WIDTH, VALUE_RANGE);
    expect(target?.frame).toBe(59);
    // y above the box clamps to the maximum value, y below to the minimum.
    expect(target?.value).toBe(40);
    expect(dragCurveKeyframeTarget(TRACK, origin(), 60, 500, RANGE, WIDTH, VALUE_RANGE)?.value)
      .toBe(10);
  });

  it('quantizes a moved value to four decimals', () => {
    const track = [
      { frame: 0, value: 0 },
      { frame: 30, value: 0.5 },
      { frame: 60, value: 1 },
    ];
    const target = dragCurveKeyframeTarget(
      track, origin({ y: 6 }), 60, 7.3, RANGE, WIDTH, { min: 0, max: 1 },
    );
    // 1.3px down of the 12px box over a unit span: 0.5 - 0.108333... = 0.39166...
    expect(String(target?.value)).toBe('0.3917');
  });

  it('is undefined when the source point is gone', () => {
    expect(dragCurveKeyframeTarget(
      TRACK, origin({ frame: 45 }), 90, 8, RANGE, WIDTH, VALUE_RANGE,
    )).toBeUndefined();
  });
});

describe('grabCurveKeyframeAt', () => {
  const WIDTH = 200;
  const VALUE_RANGE = { min: 10, max: 40 };
  const dotY = (value: number, valueRange: { min: number; max: number } = VALUE_RANGE) =>
    LANE_CURVE_INSET_PX + valueToLaneY(value, valueRange, LANE_CURVE_HEIGHT_PX);

  it('grabs the nearest dot in both axes', () => {
    expect(grabCurveKeyframeAt(TRACK, 61, dotY(20), RANGE, WIDTH, VALUE_RANGE)).toBe(30);
    expect(grabCurveKeyframeAt(TRACK, 119, dotY(30), RANGE, WIDTH, VALUE_RANGE)).toBe(60);
  });

  it('does not grab a dot whose value is far away even when the frame is close', () => {
    // Frame 0's dot is at x=0, value 10 at the bottom of the 12px box; the
    // pointer is at x=0 but at the maximum's y, 12px away - past the radius.
    expect(grabCurveKeyframeAt(TRACK, 0, dotY(40), RANGE, WIDTH, VALUE_RANGE)).toBeUndefined();
  });

  it('respects the radius and keeps the earlier dot on a tie', () => {
    expect(grabCurveKeyframeAt(TRACK, 80, dotY(20), RANGE, WIDTH, VALUE_RANGE)).toBeUndefined();
    const tied = [{ frame: 10, value: 10 }, { frame: 20, value: 10 }];
    // Dots at x=20 and x=40; x=30 is equidistant, so the earlier frame wins.
    expect(grabCurveKeyframeAt(
      tied, 30, dotY(10, { min: 0, max: 20 }), RANGE, WIDTH, { min: 0, max: 20 },
      LANE_CURVE_HEIGHT_PX, 12,
    )).toBe(10);
  });

  it('is undefined without a track', () => {
    expect(grabCurveKeyframeAt(undefined, 0, 0, RANGE, WIDTH, VALUE_RANGE)).toBeUndefined();
    expect(grabCurveKeyframeAt([], 0, 0, RANGE, WIDTH, VALUE_RANGE)).toBeUndefined();
  });
});

describe('dragKeyframeInTrack', () => {
  it('moves a point and edits its value in one step, keeping easing', () => {
    const track = [
      { frame: 0, value: 10 },
      { frame: 30, value: 20, easing: 'easeIn' as const },
      { frame: 60, value: 30 },
    ];
    expect(dragKeyframeInTrack(track, 30, 45, 25)).toEqual([
      { frame: 0, value: 10 },
      { frame: 45, value: 25, easing: 'easeIn' },
      { frame: 60, value: 30 },
    ]);
    // The input track is untouched.
    expect(track[1]).toEqual({ frame: 30, value: 20, easing: 'easeIn' });
  });

  it('edits the value in place when the frame did not change', () => {
    expect(dragKeyframeInTrack(TRACK, 30, 30, 21)).toEqual([
      { frame: 0, value: 10 },
      { frame: 30, value: 21 },
      { frame: 60, value: 30 },
      { frame: 90, value: 40 },
    ]);
  });

  it('returns nothing for a no-op, an unknown source or an occupied target', () => {
    expect(dragKeyframeInTrack(TRACK, 30, 30, 20)).toBeUndefined();
    expect(dragKeyframeInTrack(TRACK, 45, 45, 1)).toBeUndefined();
    expect(dragKeyframeInTrack(TRACK, 30, 60, 99)).toBeUndefined();
  });

  it('keeps the result sorted even if a caller crosses points', () => {
    expect(dragKeyframeInTrack(TRACK, 60, 5, 99)?.map((point) => point.frame))
      .toEqual([0, 5, 30, 90]);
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
