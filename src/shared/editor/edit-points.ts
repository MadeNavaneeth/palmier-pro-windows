/**
 * Edit-point navigation.
 *
 * An edit point is any clip boundary on the timeline. Jumping the playhead
 * between them is how editors move through a cut without scrubbing, and it is
 * the behaviour behind the up/down arrow bindings requested in upstream issue
 * #164 (Premiere / DaVinci Resolve keyboard parity).
 *
 * Pure functions over clip geometry so the navigation rules can be tested
 * without a timeline view.
 */

import type { Frame } from '../types/project';

/** The clip fields edit-point navigation depends on. */
export interface EditPointClip {
  startFrame: Frame;
  durationFrames: Frame;
  trackId: string;
}

/**
 * Every distinct edit point, ascending.
 *
 * The start of the timeline is always an edit point, so navigating backwards
 * from the first clip lands at 0 instead of refusing to move. Clips with a
 * non-finite or negative geometry are ignored rather than poisoning the list.
 *
 * When `trackIds` is given, only those tracks contribute — that is how
 * navigation stays scoped to the tracks a user has targeted.
 */
export function editPoints(
  clips: readonly EditPointClip[],
  trackIds?: ReadonlySet<string>,
): Frame[] {
  const points = new Set<Frame>([0]);

  for (const clip of clips) {
    if (trackIds && !trackIds.has(clip.trackId)) continue;
    if (!Number.isFinite(clip.startFrame) || !Number.isFinite(clip.durationFrames)) continue;
    if (clip.startFrame < 0 || clip.durationFrames <= 0) continue;
    points.add(Math.round(clip.startFrame));
    points.add(Math.round(clip.startFrame + clip.durationFrames));
  }

  return [...points].sort((a, b) => a - b);
}

/**
 * The first edit point after `frame`, or null when the playhead is already at or
 * past the last one.
 */
export function nextEditPoint(
  clips: readonly EditPointClip[],
  frame: Frame,
  trackIds?: ReadonlySet<string>,
): Frame | null {
  if (!Number.isFinite(frame)) return null;
  for (const point of editPoints(clips, trackIds)) {
    if (point > frame) return point;
  }
  return null;
}

/**
 * The last edit point before `frame`, or null when the playhead is already at
 * the start of the timeline.
 */
export function previousEditPoint(
  clips: readonly EditPointClip[],
  frame: Frame,
  trackIds?: ReadonlySet<string>,
): Frame | null {
  if (!Number.isFinite(frame)) return null;
  const points = editPoints(clips, trackIds);
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (points[index] < frame) return points[index];
  }
  return null;
}

/** Options for {@link timelineExtent}. */
export interface TimelineExtentOptions {
  /**
   * Frames appended after the last clip ends. The interactive timeline pads
   * its scrollable length so there is room to drop clips past the end; the
   * true content end passes nothing.
   */
  pad?: number;
  /**
   * Extent reported for an empty timeline, instead of padding. The editor
   * store keeps a usable default length before the first clip exists; a
   * content extent passes nothing and gets 0.
   */
  empty?: Frame;
}

/**
 * Memoized content end, keyed by the clips array.
 *
 * Project state is immutable: every edit replaces the clips array rather than
 * mutating it, so an unchanged reference means an unchanged extent. That turns
 * the per-tick playback bound into a map lookup instead of a scan over every
 * clip, and undo/redo needs no invalidation hook because a restored project
 * brings its own array back with it.
 */
const contentEndCache = new WeakMap<readonly EditPointClip[], Frame>();

/**
 * Last frame occupied by any clip, plus optional padding.
 *
 * The one authoritative scan for every consumer of the composition's extent:
 * the editor store's padded duration, preview playback bounds, the preview
 * scrubber, the project digest, compound-clip creation, and export. Callers
 * differ only in the options they pass, never in the arithmetic.
 */
export function timelineExtent(
  clips: readonly EditPointClip[],
  options: TimelineExtentOptions = {},
): Frame {
  const { pad = 0, empty = 0 } = options;
  if (clips.length === 0) return empty;

  let end = contentEndCache.get(clips);
  if (end === undefined) {
    end = 0;
    for (const clip of clips) {
      if (!Number.isFinite(clip.startFrame) || !Number.isFinite(clip.durationFrames)) continue;
      end = Math.max(end, clip.startFrame + clip.durationFrames);
    }
    end = Math.max(0, Math.round(end));
    contentEndCache.set(clips, end);
  }
  return end + pad;
}

/**
 * Last frame occupied by any clip — the true end of the edit.
 *
 * Distinct from the timeline's scrollable length, which carries trailing padding
 * so there is room to drop clips past the end. "Go to end" must land on the end
 * of the material, not in that padding.
 */
export function timelineContentEnd(clips: readonly EditPointClip[]): Frame {
  return timelineExtent(clips);
}
