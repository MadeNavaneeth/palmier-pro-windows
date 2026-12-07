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
  KEYFRAME_GRAB_RADIUS_PX,
  LANE_ZOOM_STEPS,
  clampKeyframeFrame,
  dragKeyframeTargetFrame,
  frameToLaneFraction,
  frameToLaneX,
  grabKeyframeAtX,
  laneRange,
  laneSpan,
  laneXToFrame,
  moveKeyframeInTrack,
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
