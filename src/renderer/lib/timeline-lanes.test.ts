/**
 * Geometry and row assembly for the timeline's keyframe lane stacks.
 *
 * The load-bearing part is the marquee mapping: expanded tracks make row
 * heights unequal, so `trackIndexAtY` must walk cumulative offsets rather than
 * divide by the fixed clip row. Also pinned: which clip/lane rows are built for
 * a selection, and that a lane's pixel rect is the timeline's own frame->x
 * mapping.
 */

import { describe, expect, it } from 'vitest';
import type { Clip } from '../../shared/types/project';
import {
  dragKeyframeTargetFrame,
  frameToLaneFraction,
  laneXToFrame,
} from './keyframe-lane';
import { planInsertLaneKeyframeAtPlayhead } from './keyframe-lane-edit';
import {
  KEYFRAME_LANE_ROW_HEIGHT,
  TRACK_ROW_HEIGHT,
  timelineLaneDragSourceExists,
  timelineLaneRect,
  timelineLaneRowKey,
  timelineLaneRowsForTrack,
  timelineTrackBlocks,
  trackIndexAtY,
} from './timeline-lanes';

function clipWith(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    assetId: 'asset-1',
    startFrame: 0,
    durationFrames: 60,
    ...overrides,
  } as Clip;
}

describe('timelineTrackBlocks', () => {
  it('keeps every row at the clip height when nothing is expanded', () => {
    const blocks = timelineTrackBlocks(
      ['t1', 't2'],
      new Set(),
      new Map([['t2', 3]]),
    );
    expect(blocks).toEqual([
      { trackId: 't1', top: 0, clipHeight: 48, laneCount: 0, lanesHeight: 0, height: 48 },
      { trackId: 't2', top: 48, clipHeight: 48, laneCount: 0, lanesHeight: 0, height: 48 },
    ]);
  });

  it('adds one lane row per active lane on an expanded track and shifts later tracks', () => {
    const blocks = timelineTrackBlocks(
      ['t1', 't2', 't3'],
      new Set(['t2']),
      new Map([['t2', 2]]),
    );
    expect(blocks.map((block) => [block.trackId, block.top, block.lanesHeight, block.height]))
      .toEqual([
        ['t1', 0, 0, TRACK_ROW_HEIGHT],
        ['t2', 48, 2 * KEYFRAME_LANE_ROW_HEIGHT, 48 + 2 * KEYFRAME_LANE_ROW_HEIGHT],
        ['t3', 48 + 2 * KEYFRAME_LANE_ROW_HEIGHT + 48, 0, TRACK_ROW_HEIGHT],
      ]);
  });

  it('an expanded track with no lanes keeps the plain clip row', () => {
    const [block] = timelineTrackBlocks(['t1'], new Set(['t1']), new Map());
    expect(block!.laneCount).toBe(0);
    expect(block!.height).toBe(TRACK_ROW_HEIGHT);
  });
});

describe('trackIndexAtY', () => {
  const blocks = timelineTrackBlocks(
    ['t1', 't2', 't3'],
    new Set(['t2']),
    new Map([['t2', 2]]),
  );

  it('maps y through expanded blocks, not by dividing by the clip row', () => {
    // t1: 0-47, t2: 48-135 (48 px clip + 40 px lanes), t3: 136-183.
    expect(trackIndexAtY(blocks, 0)).toBe(0);
    expect(trackIndexAtY(blocks, 47)).toBe(0);
    expect(trackIndexAtY(blocks, 48)).toBe(1);
    expect(trackIndexAtY(blocks, 87)).toBe(1);
    expect(trackIndexAtY(blocks, 135)).toBe(1);
    expect(trackIndexAtY(blocks, 136)).toBe(2);
  });

  it('clamps above and below the stack', () => {
    expect(trackIndexAtY(blocks, -5)).toBe(0);
    expect(trackIndexAtY(blocks, 9999)).toBe(2);
    expect(trackIndexAtY([], 10)).toBe(0);
  });
});

describe('timelineLaneRect', () => {
  it('maps the shared range through the timeline viewport', () => {
    expect(timelineLaneRect({ start: 10, end: 60 }, 10, 2)).toEqual({ left: 0, width: 100 });
    // Scrolled past the range start: the row clips the negative left edge.
    expect(timelineLaneRect({ start: 10, end: 60 }, 20, 2)).toEqual({ left: -20, width: 100 });
  });

  it('never collapses to a zero-width lane', () => {
    expect(timelineLaneRect({ start: 7, end: 8 }, 0, 0.1).width).toBe(1);
  });
});

describe('timeline lane interaction mapping', () => {
  const VIEWPORT = { scrollFrame: 5, pixelsPerFrame: 2 };
  const row = () => timelineLaneRowsForTrack(
    [clipWith({
      startFrame: 10,
      durationFrames: 50,
      motionX: [
        { frame: 10, value: 0 },
        { frame: 40, value: 5 },
        { frame: 60, value: 10 },
      ],
    })],
    new Set(['clip-1']),
  )[0]!;

  it('maps a pointer x on a lane back to the timeline frame it sits over', () => {
    // The editable lane reuses the timeline's own frame->pixel mapping, so a
    // gesture on a dot must resolve to the frame that dot is drawn at.
    const laneRow = row();
    const rect = timelineLaneRect(laneRow.range, VIEWPORT.scrollFrame, VIEWPORT.pixelsPerFrame);
    for (const frame of [laneRow.range.start, 25, laneRow.range.end]) {
      const x = frameToLaneFraction(frame, laneRow.range) * rect.width;
      expect(laneXToFrame(x, laneRow.range, rect.width)).toBe(frame);
      // Same pixel the clip's ruler position puts that frame at.
      expect(rect.left + x).toBe((frame - VIEWPORT.scrollFrame) * VIEWPORT.pixelsPerFrame);
    }
  });

  it('plans drags with the shared snap and neighbour clamp', () => {
    const laneRow = row();
    const width = timelineLaneRect(laneRow.range, VIEWPORT.scrollFrame, VIEWPORT.pixelsPerFrame).width;
    // Dragging frame 40 rightwards may not reach or pass 60...
    expect(dragKeyframeTargetFrame(laneRow.lane.track, 40, 1000, laneRow.range, width)).toBe(59);
    // ...nor leftwards reach or pass 10.
    expect(dragKeyframeTargetFrame(laneRow.lane.track, 40, -1000, laneRow.range, width)).toBe(11);
    // A pointer over the dot's own pixel is a no-op.
    const ownX = frameToLaneFraction(40, laneRow.range) * width;
    expect(dragKeyframeTargetFrame(laneRow.lane.track, 40, ownX, laneRow.range, width)).toBe(40);
  });
});

describe('timelineLaneDragSourceExists', () => {
  const rows = () => timelineLaneRowsForTrack(
    [clipWith({ motionX: [{ frame: 0, value: 0 }, { frame: 10, value: 1 }] })],
    new Set(['clip-1']),
  );

  it('keeps a drag while its row still carries the grabbed frame', () => {
    const [row] = rows();
    expect(timelineLaneRowKey(row!)).toBe('clip-1:x');
    expect(timelineLaneDragSourceExists(rows(), 'clip-1:x', 10)).toBe(true);
  });

  it('drops a drag whose dot or row disappeared', () => {
    expect(timelineLaneDragSourceExists(rows(), 'clip-1:x', 20)).toBe(false);
    expect(timelineLaneDragSourceExists(rows(), 'clip-1:y', 10)).toBe(false);
    expect(timelineLaneDragSourceExists([], 'clip-1:x', 10)).toBe(false);
  });

  it('ignores neighbour changes: only the source frame keeps the drag', () => {
    const changed = timelineLaneRowsForTrack(
      [clipWith({ motionX: [
        { frame: 0, value: 0 },
        { frame: 10, value: 1 },
        { frame: 20, value: 2 },
      ] })],
      new Set(['clip-1']),
    );
    expect(timelineLaneDragSourceExists(changed, 'clip-1:x', 10)).toBe(true);
  });
});

describe('timeline lane insert-at-playhead', () => {
  it('inserts at the playhead clamped into the row range, with the evaluated value', () => {
    // Row range spans the clip (10..60); its track starts at the clip start.
    const [row] = timelineLaneRowsForTrack(
      [clipWith({
        startFrame: 10,
        durationFrames: 50,
        motionX: [{ frame: 10, value: 0 }, { frame: 40, value: 10 }, { frame: 60, value: 20 }],
      })],
      new Set(['clip-1']),
    );
    expect(row!.range).toEqual({ start: 10, end: 60 });
    // Playhead inside: halfway between frame 10 (0) and 40 (10) is 5.
    const inside = planInsertLaneKeyframeAtPlayhead(row!.lane, 25, row!.range);
    expect(inside?.next).toContainEqual({ frame: 25, value: 5 });
    expect(inside?.selection).toBe(25);
    // Playhead past the range end clamps to the range end (occupied here, so
    // the shared planner correctly refuses to rewrite that dot).
    expect(planInsertLaneKeyframeAtPlayhead(row!.lane, 999, row!.range)).toBeUndefined();
    // Playhead before the range start clamps to the start (also occupied).
    expect(planInsertLaneKeyframeAtPlayhead(row!.lane, -100, row!.range)).toBeUndefined();
  });

  it('clamps to a widened row range when keyframes pass the clip span', () => {
    const [row] = timelineLaneRowsForTrack(
      [clipWith({
        startFrame: 20,
        durationFrames: 30,
        motionY: [{ frame: 5, value: 0 }, { frame: 80, value: 10 }],
      })],
      new Set(['clip-1']),
    );
    expect(row!.range).toEqual({ start: 5, end: 80 });
    // Inside the widened range but outside the clip span: still insertable,
    // evaluated along the segment (5->0, 80->10; frame 35 is 3/7.5... 4).
    const plan = planInsertLaneKeyframeAtPlayhead(row!.lane, 35, row!.range);
    expect(plan?.selection).toBe(35);
    expect(plan?.next).toContainEqual({ frame: 35, value: 4 });
  });
});

describe('timelineLaneRowsForTrack', () => {
  it('lists only selected clips, ordered by start frame, lanes in Inspector order', () => {
    const a = clipWith({
      id: 'a',
      startFrame: 30,
      label: 'Clip A',
      motionX: [{ frame: 30, value: 0 }, { frame: 40, value: 5 }],
      motionY: [{ frame: 30, value: 0 }, { frame: 40, value: 5 }],
    });
    const b = clipWith({
      id: 'b',
      startFrame: 0,
      label: 'Clip B',
      opacityTrack: [{ frame: 0, value: 0 }, { frame: 10, value: 1 }],
    });
    const unselected = clipWith({
      id: 'c',
      startFrame: 10,
      volumeDb: [{ frame: 10, value: -6 }, { frame: 20, value: 0 }],
    });

    const rows = timelineLaneRowsForTrack([a, b, unselected], new Set(['a', 'b']));
    expect(rows.map((row) => `${row.clipId}:${row.lane.id}`))
      .toEqual(['b:opacity', 'a:x', 'a:y']);
  });

  it('shares one range per clip, widened by keyframes outside the clip span', () => {
    const clip = clipWith({
      startFrame: 20,
      durationFrames: 30,
      motionY: [{ frame: 5, value: 0 }, { frame: 80, value: 10 }],
    });
    const [row] = timelineLaneRowsForTrack([clip], new Set([clip.id]));
    expect(row!.range).toEqual({ start: 5, end: 80 });
  });

  it('returns no rows for unselected clips or clips without keyframes', () => {
    const plain = clipWith({});
    expect(timelineLaneRowsForTrack([plain], new Set(['clip-1']))).toEqual([]);
    expect(timelineLaneRowsForTrack([plain], new Set())).toEqual([]);
  });

  it('names a row by label, then title text, then asset id', () => {
    const labelled = clipWith({ label: 'Lower third', motionX: [{ frame: 0, value: 0 }] });
    const titled = clipWith({ label: undefined, text: 'Hello', motionX: [{ frame: 0, value: 0 }] });
    expect(timelineLaneRowsForTrack([labelled], new Set([labelled.id]))[0]!.clipLabel)
      .toBe('Lower third');
    expect(timelineLaneRowsForTrack([titled], new Set([titled.id]))[0]!.clipLabel)
      .toBe('Hello');
  });
});
