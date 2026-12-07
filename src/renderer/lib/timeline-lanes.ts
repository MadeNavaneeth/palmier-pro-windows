/**
 * Row geometry and row assembly for the timeline's keyframe lane stacks
 * (upstream #535-541 remainder, read-only slice).
 *
 * The timeline lays tracks out as a vertical stack of fixed 48 px clip rows.
 * An expanded track adds one 20 px mini-lane per active keyframe track of the
 * selected clips on it, so blocks no longer share a height: the marquee's
 * client-y -> track mapping has to walk cumulative offsets instead of dividing
 * by the row height. Everything here is pure so that mapping is testable
 * without a DOM.
 *
 * Lane x positions are the timeline's own frame -> pixel mapping
 * (`(frame - scrollFrame) * pixelsPerFrame`), not a normalized lane: a dot must
 * sit exactly where the clip's frame sits. Within that span the dots reuse the
 * Inspector's `frameToLaneFraction`, so the two surfaces cannot disagree about
 * where a keyframe sits inside its shared range.
 */

import type { Clip } from '../../shared/types/project';
import {
  LANE_HEIGHT_PX,
  laneRange,
  laneSpan,
  lanesForClip,
  type LaneRange,
  type LaneSpec,
} from './keyframe-lane';

/** Height of one clip row (h-12). */
export const TRACK_ROW_HEIGHT = 48;

/** Height of one keyframe mini-lane; the Inspector lane is the same row. */
export const KEYFRAME_LANE_ROW_HEIGHT = LANE_HEIGHT_PX;

export interface TimelineTrackBlock {
  trackId: string;
  /** Offset of the clip row from the top of the track stack, in px. */
  top: number;
  /** The clip row itself; always TRACK_ROW_HEIGHT. */
  clipHeight: number;
  /** Expanded mini-lanes under the clip row. */
  laneCount: number;
  lanesHeight: number;
  /** clipHeight + lanesHeight. */
  height: number;
}

/**
 * Cumulative row offsets for the display-ordered tracks. A track only gets
 * lane height when it is both expanded and has rows to show, so an expanded
 * track whose selection lost its keyframes collapses to the plain clip row.
 */
export function timelineTrackBlocks(
  trackIds: readonly string[],
  expandedTrackIds: ReadonlySet<string>,
  laneCounts: ReadonlyMap<string, number>,
): TimelineTrackBlock[] {
  let top = 0;
  return trackIds.map((trackId) => {
    const laneCount = expandedTrackIds.has(trackId)
      ? Math.max(0, laneCounts.get(trackId) ?? 0)
      : 0;
    const lanesHeight = laneCount * KEYFRAME_LANE_ROW_HEIGHT;
    const block: TimelineTrackBlock = {
      trackId,
      top,
      clipHeight: TRACK_ROW_HEIGHT,
      laneCount,
      lanesHeight,
      height: TRACK_ROW_HEIGHT + lanesHeight,
    };
    top += block.height;
    return block;
  });
}

/**
 * Index of the track block containing `y` (relative to the stack top).
 * Clamped at both ends: a marquee that starts above or below the stack still
 * selects the first/last track rather than slicing nothing.
 */
export function trackIndexAtY(blocks: readonly TimelineTrackBlock[], y: number): number {
  if (blocks.length === 0) return 0;
  if (y < 0) return 0;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (y < block.top + block.height) return index;
  }
  return blocks.length - 1;
}

export interface TimelineLaneRect {
  left: number;
  width: number;
}

/**
 * Pixel rect of a clip's shared lane range on the timeline. `left` can be
 * negative (the range starts left of the viewport) and the row clips it;
 * `width` never collapses to zero, so a one-frame range still renders a dot.
 */
export function timelineLaneRect(
  range: LaneRange,
  scrollFrame: number,
  pixelsPerFrame: number,
): TimelineLaneRect {
  return {
    left: (range.start - scrollFrame) * pixelsPerFrame,
    width: Math.max(1, laneSpan(range) * pixelsPerFrame),
  };
}

/** One rendered mini-lane: a clip's keyframe track plus its shared range. */
export interface TimelineLaneRow {
  clipId: string;
  clipLabel: string;
  lane: LaneSpec;
  range: LaneRange;
}

/** Stable key of one rendered mini-lane row. */
export function timelineLaneRowKey(row: TimelineLaneRow): string {
  return `${row.clipId}:${row.lane.id}`;
}

/**
 * Whether a live drag's source dot still exists in the current rows.
 *
 * A drag owns its pointer through the grabbed dot. If that dot disappears
 * mid-gesture (undo, an agent edit, a selection change), the unmounted button
 * never delivers a terminal pointer event or lost pointer capture, so the
 * lane stack would keep the stale drag and refuse every later gesture until
 * Escape. Neighbour-only changes keep the source, so they keep the drag.
 */
export function timelineLaneDragSourceExists(
  rows: readonly TimelineLaneRow[],
  rowKey: string,
  frame: number,
): boolean {
  const row = rows.find((candidate) => timelineLaneRowKey(candidate) === rowKey);
  return row?.lane.track.some((point) => point.frame === frame) ?? false;
}

/** Name a lane row announces: label, title text, then the asset id. */
function clipLabelOf(clip: Clip): string {
  return clip.label ?? clip.text ?? clip.assetId;
}

/**
 * Mini-lanes for the selected clips on one track, in display order: selected
 * clips by start frame, then the Inspector's lane order within each clip. The
 * shared range is the clip span widened by its own keyframes, exactly the
 * Inspector's `laneRange`, so a dot outside the clip stays visible here too.
 */
export function timelineLaneRowsForTrack(
  clips: readonly Clip[],
  selectedClipIds: ReadonlySet<string>,
): TimelineLaneRow[] {
  return [...clips]
    .filter((clip) => selectedClipIds.has(clip.id))
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id))
    .flatMap((clip) => {
      const lanes = lanesForClip(clip);
      if (lanes.length === 0) return [];
      const range = laneRange(
        clip.startFrame,
        clip.durationFrames,
        lanes.map((lane) => lane.track),
      );
      const clipLabel = clipLabelOf(clip);
      return lanes.map((lane) => ({ clipId: clip.id, clipLabel, lane, range }));
    });
}
