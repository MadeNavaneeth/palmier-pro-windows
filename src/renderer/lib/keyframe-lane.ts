/**
 * Geometry and hit-testing rules for the Inspector's keyframe lanes.
 *
 * The lanes are a compact visual summary of a clip's active keyframe tracks
 * (upstream #535-541 "visual lane editor", slices 1-3). All lanes of one clip
 * share a single frame range so the tracks line up vertically, and that range
 * is the clip's own span widened to include any keyframe that sits outside it
 * (tracks are absolute-timeline frames and survive trims, so a dot must never
 * be silently hidden just because it fell off the clip).
 *
 * Zoom is expressed as a wider lane, not a separate coordinate system: the
 * component renders the lane at `width * zoom` and every mapping here stays
 * linear in width. That keeps frame->x and x->frame exact inverses at any zoom.
 *
 * Slice 3 adds the per-lane curve view: a polyline over the same frame->x
 * mapping, with values normalized to the track's own min/max and segments
 * sampled through the shared playback easing (`easedProgress`), so the drawn
 * shape and the evaluated one cannot diverge. Before the first and after the
 * last keyframe the curve is flat, matching the evaluator's clamp.
 *
 * Pure by design: the repository has no DOM test setup, so the load-bearing
 * arithmetic is pinned here instead of in the component.
 */

import { VOLUME_DB_CEILING, VOLUME_DB_FLOOR } from '../../shared/audio/volume-keyframes';
import { easedProgress, evaluateMotion, type MotionTrack } from '../../shared/media/motion';
import type { Clip } from '../../shared/types/project';

export interface LaneRange {
  /** First frame visible in every lane (inclusive). */
  start: number;
  /** Last frame visible in every lane (inclusive). */
  end: number;
}

/** Zoom stops for the lane view. 1 fits the clip range to the lane width. */
export const LANE_ZOOM_STEPS: readonly number[] = [1, 1.5, 2, 3];

/**
 * The lane row is h-5 (20 px) and a dot is h-2 (8 px). The curve and the dots
 * are inset by half a dot so an extreme value cannot centre a dot on the row
 * boundary, where the neighbouring lane's dot would cover it and steal clicks.
 *
 * Shared with the timeline's read-only lane stack so both surfaces draw dots
 * at the same vertical positions inside a row of the same height.
 */
export const LANE_HEIGHT_PX = 20;
export const LANE_DOT_SIZE_PX = 8;
export const LANE_CURVE_INSET_PX = LANE_DOT_SIZE_PX / 2;
export const LANE_CURVE_HEIGHT_PX = LANE_HEIGHT_PX - 2 * LANE_CURVE_INSET_PX;

/** One keyframe track of a clip, with the presentation the lanes render. */
export interface LaneSpec {
  id: string;
  label: string;
  track: MotionTrack;
  formatValue: (value: number) => string;
  /**
   * Domain the track's values must stay inside, when it has one: opacity is
   * 0..1, volume is the dB floor/ceiling, and a title's text-size scale must
   * stay positive. A curve drag clamps to it, so a previewed value can never
   * be one the track writer would refuse or drop at commit.
   */
  valueBounds?: Partial<LaneValueRange>;
}

/** Every keyframe track the clip carries, in a stable top-to-bottom order. */
export function lanesForClip(clip: Clip): LaneSpec[] {
  const candidates: Array<LaneSpec | undefined> = [
    clip.motionX && {
      id: 'x', label: 'X', track: clip.motionX,
      formatValue: (value) => `${Math.round(value)} px`,
    },
    clip.motionY && {
      id: 'y', label: 'Y', track: clip.motionY,
      formatValue: (value) => `${Math.round(value)} px`,
    },
    clip.motionRot && {
      id: 'r', label: 'Rotation', track: clip.motionRot,
      formatValue: (value) => `${Math.round(value * 10) / 10}°`,
    },
    clip.motionScaleX && {
      id: 'sx', label: 'Scale X', track: clip.motionScaleX,
      formatValue: (value) => `×${value.toFixed(2)}`,
      // Titles animate text size through the scale tracks and refuse
      // non-positive factors (the Inspector's own size input floors at 0.01);
      // media scale keeps its sign because a negative factor flips the picture.
      ...(clip.type === 'title' ? { valueBounds: { min: 0.01 } } : {}),
    },
    clip.motionScaleY && {
      id: 'sy', label: 'Scale Y', track: clip.motionScaleY,
      formatValue: (value) => `×${value.toFixed(2)}`,
      ...(clip.type === 'title' ? { valueBounds: { min: 0.01 } } : {}),
    },
    clip.opacityTrack && {
      id: 'opacity', label: 'Opacity', track: clip.opacityTrack,
      formatValue: (value) => `${Math.round(value * 100)}%`,
      valueBounds: { min: 0, max: 1 },
    },
    clip.volumeDb && {
      id: 'volume', label: 'Volume', track: clip.volumeDb,
      formatValue: (value) => `${value.toFixed(1)} dB`,
      valueBounds: { min: VOLUME_DB_FLOOR, max: VOLUME_DB_CEILING },
    },
  ];
  return candidates.filter(
    (lane): lane is LaneSpec => lane !== undefined && lane.track.length > 0,
  );
}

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

/** Where a curve-view drag currently puts a keyframe. */
export interface LaneDragTarget {
  frame: number;
  value: number;
  /**
   * Whether the vertical axis produced a value change. The component keeps
   * this sticky for the gesture: comparing values instead would misread a
   * drag that returns to the pointerdown value after an undo.
   */
  valueMoved: boolean;
}

/** Pointerdown state a curve drag maps its vertical movement from. */
export interface LaneDragOrigin {
  frame: number;
  /** Pointer y inside the curve box when the drag started. */
  y: number;
}

/**
 * Frame and value a curve-view drag lands on. x follows the dots-view rules
 * exactly (snap to whole frames, clamp between neighbours and the range).
 *
 * The value maps the pointer's vertical DELTA since pointerdown through the
 * captured range rather than its absolute y: grabbing a dot a few pixels
 * off-centre keeps that offset instead of snapping the value to the pointer,
 * and a horizontal-only drag (zero delta) returns the source value exactly -
 * no quantization - so selecting a dot can never rewrite its value. Non-zero
 * deltas are quantized to LANE_DRAG_VALUE_DECIMALS and clamped to the range.
 * `pointerY` and `origin.y` are relative to the curve box, not the lane row.
 * Undefined when the dragged point no longer exists - the track can change
 * under a held pointer.
 */
export function dragCurveKeyframeTarget(
  track: MotionTrack,
  origin: LaneDragOrigin,
  pointerX: number,
  pointerY: number,
  range: LaneRange,
  widthPx: number,
  valueRange: LaneValueRange,
  heightPx: number = LANE_CURVE_HEIGHT_PX,
): LaneDragTarget | undefined {
  const source = track.find((point) => point.frame === origin.frame);
  if (!source) return undefined;
  const frame = dragKeyframeTargetFrame(track, origin.frame, pointerX, range, widthPx);
  const span = valueRange.max - valueRange.min;
  const delta = heightPx > 0 ? ((origin.y - pointerY) / heightPx) * span : 0;
  // A zero vertical delta is not an edit: return the point's CURRENT value
  // unquantized and unclamped. It can change under the pointer (undo), and a
  // stored value may legitimately sit outside the captured window (a title
  // scale below the flat-track floor), so neither may be rewritten here.
  if (quantizeLaneValue(delta) === 0) return { frame, value: source.value, valueMoved: false };
  return {
    frame,
    value: Math.min(
      valueRange.max,
      Math.max(valueRange.min, quantizeLaneValue(source.value + delta)),
    ),
    valueMoved: true,
  };
}

/**
 * Nearest curve-view dot to a pointer within `radiusPx`, or undefined. Dots
 * on the curve sit at (frame -> x, value -> y), so the distance is 2D: a point
 * whose frame is close but whose value is far is not a grab. `y` is relative
 * to the lane row (the curve inset is applied here). Ties keep the earlier
 * frame, matching grabKeyframeAtX.
 */
export function grabCurveKeyframeAt(
  track: MotionTrack | undefined,
  x: number,
  y: number,
  range: LaneRange,
  widthPx: number,
  valueRange: LaneValueRange,
  heightPx: number = LANE_CURVE_HEIGHT_PX,
  radiusPx: number = KEYFRAME_GRAB_RADIUS_PX,
): number | undefined {
  if (!track || track.length === 0) return undefined;
  let nearest: number | undefined;
  let best = Infinity;
  for (const point of track) {
    const dx = frameToLaneX(point.frame, range, widthPx) - x;
    const dy = LANE_CURVE_INSET_PX + valueToLaneY(point.value, valueRange, heightPx) - y;
    const distance = Math.hypot(dx, dy);
    if (distance <= radiusPx && distance < best) {
      best = distance;
      nearest = point.frame;
    }
  }
  return nearest;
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

/**
 * `track` with the point at `fromFrame` moved to `toFrame` and its value set
 * to `value` - the curve-view drag commit combines both axes. Follows
 * moveKeyframeInTrack's rules (the point keeps its easing, an occupied target
 * is refused, the result is sorted) and also edits the value in place when the
 * frame did not change. Undefined when nothing would change. The input is not
 * mutated.
 */
export function dragKeyframeInTrack(
  track: MotionTrack,
  fromFrame: number,
  toFrame: number,
  value: number,
): MotionTrack | undefined {
  const index = track.findIndex((point) => point.frame === fromFrame);
  if (index === -1) return undefined;
  const source = track[index]!;
  if (toFrame !== fromFrame && track.some((point) => point.frame === toFrame)) return undefined;
  if (toFrame === fromFrame && source.value === value) return undefined;
  return track
    .map((point, at) => (at === index ? { ...point, frame: toFrame, value } : point))
    .sort((a, b) => a.frame - b.frame);
}

/**
 * Value a new keyframe would capture at `frame`: the track's evaluated value
 * there, clamped outside the ends exactly like playback (`evaluateMotion`), or
 * `fallback` when the track is absent/empty. Evaluating is what keeps an added
 * point on the existing curve instead of jumping it.
 */
export function laneValueAtFrame(
  track: MotionTrack | undefined,
  frame: number,
  fallback = 0,
): number {
  return evaluateMotion(track, frame) ?? fallback;
}

/**
 * `track` with a keyframe added at `frame` carrying `value`, sorted by frame.
 * An absent track becomes a one-point track. Duplicate frames are left to the
 * track sanitizers, which collapse them last-wins; the component only adds on
 * empty lane space, so a duplicate reaches this helper defensively rather than
 * by design. The input is not mutated.
 */
export function addKeyframeToTrack(
  track: MotionTrack | undefined,
  frame: number,
  value: number,
): MotionTrack {
  return [...(track ?? []), { frame, value }].sort((a, b) => a.frame - b.frame);
}

/**
 * `track` without the point at `frame`, or undefined when there is nothing to
 * remove (absent track or unknown frame). An empty array means "clear the
 * track": the caller deletes the motion/volume field, or submits [] to the
 * opacity writer. The opacity writer refuses tracks shorter than two points,
 * so a caller removing from a two-point opacity track clears instead of
 * submitting the one-point remainder. The input is not mutated.
 */
export function removeKeyframeFromTrack(
  track: MotionTrack | undefined,
  frame: number,
): MotionTrack | undefined {
  if (!track || !track.some((point) => point.frame === frame)) return undefined;
  return track.filter((point) => point.frame !== frame);
}

/** Next zoom stop in `direction`, clamped at the ends. */
export function nextLaneZoom(zoom: number, direction: -1 | 1): number {
  const steps = LANE_ZOOM_STEPS;
  if (direction === 1) {
    return steps.find((step) => step > zoom) ?? steps[steps.length - 1]!;
  }
  return [...steps].reverse().find((step) => step < zoom) ?? steps[0]!;
}

/** Lowest and highest keyframe value in a track. */
export interface LaneValueRange {
  min: number;
  max: number;
}

/** Value span of one track, used to normalize the curve view vertically. */
export function laneValueRange(track: MotionTrack): LaneValueRange {
  if (track.length === 0) return { min: 0, max: 0 };
  let min = track[0]!.value;
  let max = min;
  for (const point of track) {
    if (point.value < min) min = point.value;
    if (point.value > max) max = point.value;
  }
  return { min, max };
}

/**
 * Vertical fraction of `value` in the range: 0 at the minimum, 1 at the
 * maximum. A degenerate range (one point, or every value equal) has no height
 * to normalize against, so it sits on the middle line instead of dividing by
 * zero. Values outside the range clamp rather than render off-lane.
 */
export function valueToLaneFraction(value: number, range: LaneValueRange): number {
  const span = range.max - range.min;
  if (!(span > 0)) return 0.5;
  return Math.min(1, Math.max(0, (value - range.min) / span));
}

/** SVG y for `value` in a `height`-tall box: the maximum value is at the top. */
export function valueToLaneY(value: number, range: LaneValueRange, height = 100): number {
  return (1 - valueToLaneFraction(value, range)) * Math.max(0, height);
}

/**
 * Inverse of valueToLaneY: the value at SVG y in a `height`-tall box, clamped
 * to the range. A degenerate range has no height to invert against, so it
 * returns its single value - the one valueToLaneY draws on the middle line.
 */
export function laneYToValue(y: number, range: LaneValueRange, height = 100): number {
  const span = range.max - range.min;
  if (!(span > 0) || !(height > 0) || !Number.isFinite(y)) return range.min;
  const fraction = 1 - Math.min(1, Math.max(0, y / height));
  return range.min + fraction * span;
}

/**
 * Decimal places for values edited by dragging in curve view. The track
 * sanitizers keep finite values as given, so this is a presentation-scale
 * precision: 4 decimals is finer than a lane pixel can resolve and keeps the
 * stored track readable.
 */
export const LANE_DRAG_VALUE_DECIMALS = 4;

/** Round a dragged lane value to the stored precision. */
export function quantizeLaneValue(
  value: number,
  decimals: number = LANE_DRAG_VALUE_DECIMALS,
): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** Math.max(0, Math.round(decimals));
  return Math.round(value * factor) / factor;
}

/**
 * Value range a curve drag maps against, captured once at drag start so the
 * lane cannot re-normalize under the pointer (the curve rescales on the next
 * render after the commit). The track's own span when it has one - `bounds`
 * never rewrites stored values, so a title scale of 0.005 survives a
 * frame-only drag even though the Size input floors at 0.01. A flat track
 * (one point, or every value equal) gets a +/-1 window around its value so
 * vertical dragging has something to move through, with `bounds` - the
 * lane's domain, when it has one - keeping that window inside opacity 0..1,
 * the volume dB range, or above zero for a title's text size.
 */
export function laneDragValueRange(
  track: MotionTrack,
  bounds?: Partial<LaneValueRange>,
): LaneValueRange {
  const range = laneValueRange(track);
  if (range.max > range.min) return range;
  let min = range.min - 1;
  let max = range.min + 1;
  if (bounds?.min !== undefined) min = Math.max(bounds.min, min);
  if (bounds?.max !== undefined) max = Math.min(bounds.max, max);
  return max > min ? { min, max } : { min: range.min, max: range.min };
}

/** Samples per eased segment in the curve view polyline. */
export const LANE_CURVE_SAMPLES_PER_SEGMENT = 8;

export interface LaneCurveSample {
  frame: number;
  value: number;
}

/**
 * Polyline samples for one track: the exact keyframes plus
 * `samplesPerSegment` eased samples inside each segment, with the flat clamped
 * runs before the first and after the last keyframe when `range` extends past
 * them. Values go through the same `easedProgress` playback uses, so the
 * curve view cannot drift from the evaluated track.
 */
export function sampleLaneCurve(
  track: MotionTrack,
  range: LaneRange,
  samplesPerSegment: number = LANE_CURVE_SAMPLES_PER_SEGMENT,
): LaneCurveSample[] {
  if (track.length === 0) return [];
  const samples = Math.max(1, Math.round(samplesPerSegment));
  const first = track[0]!;
  const last = track[track.length - 1]!;
  const points: LaneCurveSample[] = [];
  if (range.start < first.frame) points.push({ frame: range.start, value: first.value });
  points.push({ frame: first.frame, value: first.value });
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1]!;
    const b = track[i]!;
    for (let step = 1; step <= samples; step++) {
      const u = step / samples;
      points.push({
        frame: a.frame + (b.frame - a.frame) * u,
        value: a.value + (b.value - a.value) * easedProgress(u, a.easing),
      });
    }
  }
  if (range.end > last.frame) points.push({ frame: range.end, value: last.value });
  return points;
}

/**
 * SVG `points` attribute for the curve view: samples mapped through the same
 * frame->x fraction as the dots and normalized by the track's value span.
 */
export function laneCurvePolyline(
  track: MotionTrack,
  range: LaneRange,
  valueRange: LaneValueRange = laneValueRange(track),
  samplesPerSegment: number = LANE_CURVE_SAMPLES_PER_SEGMENT,
): string {
  return sampleLaneCurve(track, range, samplesPerSegment)
    .map((sample) => `${(frameToLaneFraction(sample.frame, range) * 100).toFixed(2)},${valueToLaneY(sample.value, valueRange).toFixed(2)}`)
    .join(' ');
}
