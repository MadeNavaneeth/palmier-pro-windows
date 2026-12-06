/**
 * Geometry and hit-testing rules for the Inspector's keyframe lanes.
 *
 * The lanes are a compact visual summary of a clip's active keyframe tracks
 * (upstream #535-541 "visual lane editor", slice 1). All lanes of one clip
 * share a single frame range so the tracks line up vertically, and that range
 * is the clip's own span widened to include any keyframe that sits outside it
 * (tracks are absolute-timeline frames and survive trims, so a dot must never
 * be silently hidden just because it fell off the clip).
 *
 * Zoom is expressed as a wider lane, not a separate coordinate system: the
 * component renders the lane at `width * zoom` and every mapping here stays
 * linear in width. That keeps frame->x and x->frame exact inverses at any zoom.
 *
 * Pure by design: the repository has no DOM test setup, so the load-bearing
 * arithmetic is pinned here instead of in the component.
 */

import type { MotionTrack } from '../../shared/media/motion';

export interface LaneRange {
  /** First frame visible in every lane (inclusive). */
  start: number;
  /** Last frame visible in every lane (inclusive). */
  end: number;
}

/** Zoom stops for the lane view. 1 fits the clip range to the lane width. */
export const LANE_ZOOM_STEPS: readonly number[] = [1, 1.5, 2, 3];

/**
 * The shared frame range for a clip's lanes: the clip span, widened by every
 * keyframe in `tracks` so no dot is ever out of view.
 */
export function laneRange(
  clipStart: number,
  clipDurationFrames: number,
  tracks: ReadonlyArray<MotionTrack | undefined>,
): LaneRange {
  let start = clipStart;
  let end = clipStart + Math.max(1, clipDurationFrames);
  for (const track of tracks) {
    if (!track) continue;
    for (const point of track) {
      if (point.frame < start) start = point.frame;
      if (point.frame > end) end = point.frame;
    }
  }
  if (end <= start) end = start + 1;
  return { start, end };
}

/** Frame span of a range, never zero so mappings cannot divide by zero. */
export function laneSpan(range: LaneRange): number {
  return Math.max(1, range.end - range.start);
}

/** Normalized position of `frame` in the range, clamped to 0..1. */
export function frameToLaneFraction(frame: number, range: LaneRange): number {
  const fraction = (frame - range.start) / laneSpan(range);
  return Math.min(1, Math.max(0, fraction));
}

/**
 * Pixel x for `frame` in a lane `widthPx` wide. Zoom is a wider lane: pass
 * `width * zoom` (the component does exactly that via CSS width).
 */
export function frameToLaneX(frame: number, range: LaneRange, widthPx: number): number {
  return frameToLaneFraction(frame, range) * Math.max(0, widthPx);
}

/** Inverse of frameToLaneX: nearest whole frame for an x inside the lane. */
export function laneXToFrame(x: number, range: LaneRange, widthPx: number): number {
  if (!(widthPx > 0)) return range.start;
  const frame = range.start + (x / widthPx) * laneSpan(range);
  return Math.min(range.end, Math.max(range.start, Math.round(frame)));
}

/** The keyframe frame closest to `frame` (ties keep the earlier point). */
export function nearestKeyframeFrame(
  track: MotionTrack | undefined,
  frame: number,
): number | undefined {
  if (!track || track.length === 0) return undefined;
  let nearest = track[0]!.frame;
  let distance = Math.abs(nearest - frame);
  for (const point of track) {
    const candidate = Math.abs(point.frame - frame);
    if (candidate < distance) {
      nearest = point.frame;
      distance = candidate;
    }
  }
  return nearest;
}

/**
 * Unrounded frame for an x, used only for distance comparison: rounding first
 * would hand a click nearer to the next keyframe to the earlier one on a tie.
 */
function laneXToFrameExact(x: number, range: LaneRange, widthPx: number): number {
  if (!(widthPx > 0)) return range.start;
  const frame = range.start + (x / widthPx) * laneSpan(range);
  return Math.min(range.end, Math.max(range.start, frame));
}

/** Nearest keyframe to a click at `x` in a lane `widthPx` wide. */
export function nearestKeyframeToX(
  track: MotionTrack | undefined,
  x: number,
  range: LaneRange,
  widthPx: number,
): number | undefined {
  return nearestKeyframeFrame(track, laneXToFrameExact(x, range, widthPx));
}

/**
 * The next keyframe in `direction` after `frame`, for arrow-key stepping.
 * Undefined at the ends so focus does not wrap around unexpectedly.
 */
export function stepKeyframeFrame(
  track: MotionTrack | undefined,
  frame: number,
  direction: -1 | 1,
): number | undefined {
  if (!track || track.length === 0) return undefined;
  const frames = track.map((point) => point.frame).sort((a, b) => a - b);
  if (direction === 1) return frames.find((candidate) => candidate > frame);
  return [...frames].reverse().find((candidate) => candidate < frame);
}

/** Next zoom stop in `direction`, clamped at the ends. */
export function nextLaneZoom(zoom: number, direction: -1 | 1): number {
  const steps = LANE_ZOOM_STEPS;
  if (direction === 1) {
    return steps.find((step) => step > zoom) ?? steps[steps.length - 1]!;
  }
  return [...steps].reverse().find((step) => step < zoom) ?? steps[0]!;
}
