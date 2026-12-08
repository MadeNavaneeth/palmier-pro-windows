/**
 * Shared edit planning and writer rules for keyframe lane surfaces.
 *
 * Both the Inspector lanes and the timeline lane stacks commit through these
 * functions, so the tests pin the semantics a gesture must have on EITHER
 * surface: an occupied frame is never rewritten by an add, a remove moves
 * selection to a surviving dot (and to nothing when the opacity writer clears
 * a one-point remainder), a move keeps value and easing, and every commit is
 * exactly one writer call with the track's own type preserved.
 */

import { describe, expect, it } from 'vitest';
import type { Clip } from '../../shared/types/project';
import type { LaneSpec } from './keyframe-lane';
import {
  clampPlayheadFrameToLaneRange,
  commitLaneTrack,
  effectiveLaneTrack,
  planAddLaneKeyframe,
  planInsertLaneKeyframeAtPlayhead,
  planMoveLaneKeyframe,
  planRemoveLaneKeyframe,
  type LaneTrackWriter,
} from './keyframe-lane-edit';

function lane(overrides: Partial<LaneSpec> & Pick<LaneSpec, 'id' | 'track'>): LaneSpec {
  return {
    label: overrides.id.toUpperCase(),
    formatValue: (value) => String(value),
    ...overrides,
  };
}

interface PropertyWrite {
  clipIds: string[];
  label: string;
  draft: Clip;
}

function fakeWriter() {
  const opacityWrites: Array<{ clipId: string; points: unknown }> = [];
  const propertyWrites: PropertyWrite[] = [];
  const writer: LaneTrackWriter = {
    setClipOpacityTrack: (clipId, points) => {
      opacityWrites.push({ clipId, points });
      return true;
    },
    applyClipProperties: (clipIds, label, mutate) => {
      const draft = { id: clipIds[0] } as Clip;
      mutate(draft);
      propertyWrites.push({ clipIds, label, draft });
      return { changedClipIds: clipIds, skippedClipIds: [] };
    },
  };
  return { writer, opacityWrites, propertyWrites };
}

const TWO_POINTS = [{ frame: 0, value: 0 }, { frame: 20, value: 1 }];

describe('effectiveLaneTrack', () => {
  it('clears an opacity remainder the writer would refuse', () => {
    const opacity = lane({ id: 'opacity', track: TWO_POINTS });
    expect(effectiveLaneTrack(opacity, [{ frame: 20, value: 1 }])).toEqual([]);
    expect(effectiveLaneTrack(opacity, [])).toEqual([]);
    // Two points are exactly what the opacity writer accepts.
    expect(effectiveLaneTrack(opacity, TWO_POINTS)).toEqual(TWO_POINTS);
  });

  it('keeps a one-point motion or volume track, which those writers accept', () => {
    const motion = lane({ id: 'x', track: [{ frame: 0, value: 10 }] });
    expect(effectiveLaneTrack(motion, [{ frame: 0, value: 10 }]))
      .toEqual([{ frame: 0, value: 10 }]);
  });
});

describe('planAddLaneKeyframe', () => {
  const track = [{ frame: 0, value: 10 }, { frame: 30, value: 20 }, { frame: 60, value: 30 }];

  it('plans the evaluated value at the frame and selects it', () => {
    const plan = planAddLaneKeyframe(lane({ id: 'x', track }), 45);
    // evaluateMotion on a linear segment: halfway between 20 and 30.
    expect(plan?.next).toEqual([
      { frame: 0, value: 10 },
      { frame: 30, value: 20 },
      { frame: 45, value: 25 },
      { frame: 60, value: 30 },
    ]);
    expect(plan?.label).toBe('Add X keyframe');
    expect(plan?.selection).toBe(45);
  });

  it('clamps the captured value beyond the ends exactly like playback', () => {
    expect(planAddLaneKeyframe(lane({ id: 'x', track }), 90)?.next.at(-1))
      .toEqual({ frame: 90, value: 30 });
  });

  it('is a no-op on an occupied frame, so a dot is never rewritten', () => {
    expect(planAddLaneKeyframe(lane({ id: 'x', track }), 30)).toBeUndefined();
  });
});

describe('clampPlayheadFrameToLaneRange', () => {
  const range = { start: 10, end: 60 };

  it('keeps a playhead inside the range and rounds fractional frames', () => {
    expect(clampPlayheadFrameToLaneRange(35, range)).toBe(35);
    expect(clampPlayheadFrameToLaneRange(35.4, range)).toBe(35);
    expect(clampPlayheadFrameToLaneRange(35.6, range)).toBe(36);
  });

  it('clamps a playhead outside the range to the nearer edge', () => {
    expect(clampPlayheadFrameToLaneRange(-50, range)).toBe(10);
    expect(clampPlayheadFrameToLaneRange(999, range)).toBe(60);
  });
});

describe('planInsertLaneKeyframeAtPlayhead', () => {
  const track = [{ frame: 0, value: 10 }, { frame: 30, value: 20 }, { frame: 60, value: 30 }];

  it('adds at the playhead with the evaluated value and selects it', () => {
    const plan = planInsertLaneKeyframeAtPlayhead(
      lane({ id: 'x', track }), 45, { start: 0, end: 60 });
    expect(plan?.next).toEqual([
      { frame: 0, value: 10 },
      { frame: 30, value: 20 },
      { frame: 45, value: 25 },
      { frame: 60, value: 30 },
    ]);
    expect(plan?.label).toBe('Add X keyframe');
    expect(plan?.selection).toBe(45);
  });

  it('rounds a fractional playhead before adding', () => {
    const plan = planInsertLaneKeyframeAtPlayhead(
      lane({ id: 'x', track }), 44.6, { start: 0, end: 60 });
    expect(plan?.selection).toBe(45);
    expect(plan?.next).toContainEqual({ frame: 45, value: 25 });
  });

  it('clamps to the range edge, capturing the end-clamped evaluated value', () => {
    const range = { start: 0, end: 100 };
    // Past the last point: clamps to the range end and the evaluator holds the
    // last value, so selection lands on the new point.
    const after = planInsertLaneKeyframeAtPlayhead(lane({ id: 'x', track }), 999, range);
    expect(after?.next.at(-1)).toEqual({ frame: 100, value: 30 });
    expect(after?.selection).toBe(100);
    // Before the first point on a range starting earlier still adds at the
    // range start with the first point's clamped value.
    const sparse = lane({ id: 'x', track: [{ frame: 20, value: 7 }, { frame: 40, value: 9 }] });
    const before = planInsertLaneKeyframeAtPlayhead(sparse, -20, range);
    expect(before?.next.at(0)).toEqual({ frame: 0, value: 7 });
    expect(before?.selection).toBe(0);
  });

  it('is a no-op when the clamped playhead frame is occupied', () => {
    expect(planInsertLaneKeyframeAtPlayhead(
      lane({ id: 'x', track }), 30, { start: 0, end: 60 })).toBeUndefined();
    // A playhead before the range clamps onto the occupied first point.
    expect(planInsertLaneKeyframeAtPlayhead(
      lane({ id: 'x', track }), -10, { start: 0, end: 60 })).toBeUndefined();
  });
});

describe('planRemoveLaneKeyframe', () => {
  const track = [{ frame: 0, value: 0 }, { frame: 30, value: 1 }, { frame: 60, value: 2 }];

  it('plans the removal and selects the nearest survivor', () => {
    const plan = planRemoveLaneKeyframe(lane({ id: 'x', track }), 30);
    expect(plan?.next).toEqual([{ frame: 0, value: 0 }, { frame: 60, value: 2 }]);
    expect(plan?.label).toBe('Remove X keyframe');
    // Frame 0 is 30 away, frame 60 is 30 away: ties keep the earlier point.
    expect(plan?.selection).toBe(0);
  });

  it('selects nothing when the opacity writer clears the remainder', () => {
    const plan = planRemoveLaneKeyframe(lane({ id: 'opacity', track: TWO_POINTS }), 0);
    expect(plan?.next).toEqual([{ frame: 20, value: 1 }]);
    // The writer commits [], so selection must not point at the removed dot's peer.
    expect(plan?.selection).toBeUndefined();
  });

  it('keeps the last motion dot as the selection target when it survives', () => {
    const plan = planRemoveLaneKeyframe(lane({ id: 'x', track: [{ frame: 5, value: 3 }] }), 5);
    expect(plan?.next).toEqual([]);
    expect(plan?.selection).toBeUndefined();
  });

  it('is undefined when there is nothing to remove', () => {
    expect(planRemoveLaneKeyframe(lane({ id: 'x', track }), 45)).toBeUndefined();
  });
});

describe('planMoveLaneKeyframe', () => {
  const track = [{ frame: 0, value: 10 }, { frame: 30, value: 20 }, { frame: 60, value: 30 }];

  it('moves the point, keeping its value, and selects the destination', () => {
    const plan = planMoveLaneKeyframe(lane({ id: 'x', track }), 30, 45);
    expect(plan?.next).toEqual([
      { frame: 0, value: 10 },
      { frame: 45, value: 20 },
      { frame: 60, value: 30 },
    ]);
    expect(plan?.label).toBe('Move X keyframe');
    expect(plan?.selection).toBe(45);
  });

  it('is undefined for a no-op or an occupied destination', () => {
    expect(planMoveLaneKeyframe(lane({ id: 'x', track }), 30, 30)).toBeUndefined();
    expect(planMoveLaneKeyframe(lane({ id: 'x', track }), 30, 60)).toBeUndefined();
  });
});

describe('commitLaneTrack', () => {
  it('routes opacity through its dedicated writer with the effective track', () => {
    const { writer, opacityWrites, propertyWrites } = fakeWriter();
    commitLaneTrack(
      writer,
      'clip-1',
      lane({ id: 'opacity', track: TWO_POINTS }),
      [{ frame: 20, value: 1 }],
      'Remove Opacity keyframe',
    );
    expect(opacityWrites).toEqual([{ clipId: 'clip-1', points: [] }]);
    expect(propertyWrites).toEqual([]);
  });

  it('writes a motion track through one property edit, sanitized', () => {
    const { writer, opacityWrites, propertyWrites } = fakeWriter();
    commitLaneTrack(
      writer,
      'clip-1',
      lane({ id: 'x', track: [] }),
      [{ frame: 10, value: 5 }, { frame: 20, value: 6 }],
      'Move X keyframe',
    );
    expect(opacityWrites).toEqual([]);
    expect(propertyWrites).toHaveLength(1);
    expect(propertyWrites[0]!.clipIds).toEqual(['clip-1']);
    expect(propertyWrites[0]!.label).toBe('Move X keyframe');
    expect(propertyWrites[0]!.draft.motionX).toEqual([{ frame: 10, value: 5 }, { frame: 20, value: 6 }]);
  });

  it('clears a motion field when the last point is removed', () => {
    const { writer, propertyWrites } = fakeWriter();
    commitLaneTrack(
      writer,
      'clip-1',
      lane({ id: 'y', track: [{ frame: 5, value: 1 }] }),
      [],
      'Remove Y keyframe',
    );
    expect(propertyWrites[0]!.draft.motionY).toBeUndefined();
  });

  it('clamps a committed volume value through the volume sanitizer', () => {
    const { writer, propertyWrites } = fakeWriter();
    commitLaneTrack(
      writer,
      'clip-1',
      lane({ id: 'volume', track: [] }),
      [{ frame: 10, value: 999 }, { frame: 20, value: 0 }],
      'Add Volume keyframe',
    );
    expect(propertyWrites[0]!.draft.volumeDb).toEqual([
      { frame: 10, value: 15 },
      { frame: 20, value: 0 },
    ]);
  });

  it('clears a volume field when the last point is removed', () => {
    const { writer, propertyWrites } = fakeWriter();
    commitLaneTrack(
      writer,
      'clip-1',
      lane({ id: 'volume', track: [{ frame: 10, value: 15 }] }),
      [],
      'Remove Volume keyframe',
    );
    expect(propertyWrites[0]!.draft.volumeDb).toBeUndefined();
  });

  it('keeps a one-point motion track instead of dropping it', () => {
    // The shared sanitizer refuses tracks shorter than two; the Inspectors
    // keep the one-point remainder, so the writer must receive it as-is.
    const { writer, propertyWrites } = fakeWriter();
    commitLaneTrack(
      writer,
      'clip-1',
      lane({ id: 'r', track: TWO_POINTS }),
      [{ frame: 5, value: 2 }],
      'Remove Rotation keyframe',
    );
    expect(propertyWrites[0]!.draft.motionRot).toEqual([{ frame: 5, value: 2 }]);
  });
});
