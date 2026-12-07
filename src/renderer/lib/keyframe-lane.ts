/**
 * Geometry and hit-testing rules for the Inspector's keyframe lanes.
 *
 * The lanes are a compact visual summary of a clip's active keyframe tracks
 * (upstream #535-541 "visual lane editor", slices 1-2). All lanes of one clip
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

/** Pointer grab radius around a dot, in CSS pixels. */
export const KEYFRAME_GRAB_RADIUS_PX = 8;

/**
 * Nearest keyframe to `x` within `radiusPx`, or undefined when nothing is
 * that close. Dots are 8 px wide, so demanding a direct hit would make a drag
 * nearly impossible to start; this radius is the grab affordance. It is
 * consulted only on pointerdown - click selection on empty lane space still
 * uses `nearestKeyframeToX` with no radius, so the two gestures keep their
 * existing meanings.
 */
export function grabKeyframeAtX(
  track: MotionTrack | undefined,
  x: number,
  range: LaneRange,
  widthPx: number,
  radiusPx: number = KEYFRAME_GRAB_RADIUS_PX,
): number | undefined {
  if (!track || track.length === 0) return undefined;
  let nearest: number | undefined;
  let best = Infinity;
  for (const point of track) {
    const distance = Math.abs(frameToLaneX(point.frame, range, widthPx) - x);
    if (distance <= radiusPx && distance < best) {
      best = distance;
      nearest = point.frame;
    }
  }
  return nearest;
}

/**
 * `frame` clamped to the shared range and strictly between the neighbours of
 * `fromFrame` (when it is still in the track).
 *
 * A keyframe keeps its identity and value while it moves, so it may never
 * cross a neighbour - crossing would silently swap which point owns which
 * value. Clamping is the ordering-preserving choice, and it also keeps the
 * track sorted and duplicate-free, which is what the motion and opacity
 * sanitizers accept.
 *
 * Shared by the drag preview and the commit re-check: the track can change
 * under a held pointer (an agent edit, another Inspector control), so the
 * destination accepted on the last move is re-validated against the track as
 * it stands at pointerup.
 */
export function clampKeyframeFrame(
  track: MotionTrack,
  fromFrame: number,
  frame: number,
  range: LaneRange,
): number {
  const index = track.findIndex((point) => point.frame === fromFrame);
  if (index === -1) return Math.min(range.end, Math.max(range.start, frame));
  const previous = track[index - 1];
  const next = track[index + 1];
  const min = Math.max(range.start, previous ? previous.frame + 1 : range.start);
  const max = Math.min(range.end, next ? next.frame - 1 : range.end);
  return Math.min(max, Math.max(min, frame));
}

/**
 * Frame a dragged keyframe lands on: the pointer's x snapped to a whole frame
 * (`laneXToFrame`) and clamped by `clampKeyframeFrame`.
 */
export function dragKeyframeTargetFrame(
  track: MotionTrack,
  fromFrame: number,
  pointerX: number,
  range: LaneRange,
  widthPx: number,
): number {
  return clampKeyframeFrame(track, fromFrame, laneXToFrame(pointerX, range, widthPx), range);
}

/**
 * `track` with the point at `fromFrame` moved to `toFrame`, or undefined when
 * there is nothing to do: same frame, unknown source, or an occupied target.
 * The moved point keeps its value and easing and the result is re-sorted, so
 * it can be handed straight to the track writers. The input is not mutated.
 */
export function moveKeyframeInTrack(
  track: MotionTrack,
  fromFrame: number,
  toFrame: number,
): MotionTrack | undefined {
  if (fromFrame === toFrame) return undefined;
  const index = track.findIndex((point) => point.frame === fromFrame);
  if (index === -1 || track.some((point) => point.frame === toFrame)) return undefined;
  return track
    .map((point, at) => (at === index ? { ...point, frame: toFrame } : point))
    .sort((a, b) => a.frame - b.frame);
}

/** Next zoom stop in `direction`, clamped at the ends. */
export function nextLaneZoom(zoom: number, direction: -1 | 1): number {
  const steps = LANE_ZOOM_STEPS;
  if (direction === 1) {
    return steps.find((step) => step > zoom) ?? steps[steps.length - 1]!;
  }
  return [...steps].reverse().find((step) => step < zoom) ?? steps[0]!;
}
