/**
 * Materialize caption cues (#91 planner output) onto an editor controller
 * as title clips on ONE fresh video track. Shared by the agent executor and
 * the Captions-tab UI flow so both place identically.
 *
 * The placement contract lives here rather than at the call sites, and the
 * SRT/VTT importer places through the same `placeCaptionCue` math, so one
 * rule covers every surface that puts text on the timeline:
 *
 * 1. ANCHOR. A cue's seconds are relative to the SOURCE it was transcribed
 *    from, never to the timeline, so cues are laid out from a base frame:
 *    the source asset's own position on the timeline when it is there, else
 *    the playhead (the importer's default). Without the base, every cue of a
 *    clip that does not begin at frame 0 lands exactly as many frames early
 *    as that clip sits late — 900 frames / 30s for a podcast placed at 30s.
 * 2. CLAMP. The range is clamped into [0, MAX_FRAME] and the duration is
 *    truncated to the room that is left, so a cue can never write a frame
 *    index the rest of the editor cannot represent — including when a
 *    transcription provider reports absurd timings.
 * 3. SANITIZE. Cue text goes through the title sanitizer and a cue that does
 *    not survive is skipped, exactly as the importer skips it; a skipped cue
 *    is not counted.
 * 4. GENERATION TIMING (upstream PR #510). Generated captions extend across
 *    a following gap of at most the close-gaps budget (default 0.5s, frame-
 *    floored like upstream's maximumGapFrames; 0 disables), and the final
 *    generated caption is held for up to that budget past its last word,
 *    capped at the pre-caption timeline end so generation can never create
 *    a black tail. This gap-closing layer is generation-only: the SRT/VTT
 *    importer places through placeCaptionCue and runs only the overlap
 *    half of the pass (upstream #518), never closing a gap or holding the
 *    final cue. Upstream also extends word-cycle word
 *    timing on resize; generated Windows title clips carry no per-word
 *    timings, so that half has no analogue here. Overlaps resolve before
 *    any gap closes (upstream's adjustedCaptionTiming, the pass #476
 *    created and #506 refined): wider overlaps truncate the previous
 *    caption at the next start, a one-frame rounding collision goes to
 *    the shorter original caption, and same-frame starts keep every
 *    caption at one-frame offsets — no caption is dropped. The SRT/VTT
 *    importer runs that same overlap pass with the budget at zero
 *    (upstream #518's build(cues:) with zero-gap settings), so only
 *    overlapping imported cues move; gaps and the final cue stay exact.
 *
 * The whole placement — the new track and every cue — is ONE assignment:
 * one project mutation and one undo step, never a per-clip add.
 */

import type { EditorController } from '../editor/controller';
import { sanitizeTitleText, type TitleTextAnimationSelection } from '../editor/title';
import type { Frame } from '../types/project';
import { clampFrame, MAX_FRAME } from '../utils/safe-number';
import { CAPTION_CLOSE_GAP_DEFAULT_SEC } from './planner';
import type { CaptionCue } from './planner';

export interface AppliedCaptions {
  /** The new track, or '' when no cue survived validation and nothing landed. */
  trackId: string;
  /** Clips actually created; a cue refused by sanitization is not counted. */
  count: number;
}

/** One cue resolved to a clip range on the timeline. */
export interface CaptionPlacement {
  startFrame: Frame;
  durationFrames: Frame;
}

/**
 * Resolve one cue to the clip range it occupies, laid out from `base` and
 * clamped into representable frames. Pure, so the transcriber path and the
 * SRT/VTT importer cannot drift apart.
 */
export function placeCaptionCue(
  base: Frame,
  cue: { startSec: number; endSec: number },
  fps: number,
): CaptionPlacement {
  const startOffset = Math.round(cue.startSec * fps);
  const endOffset = Math.round(cue.endSec * fps);
  // One frame of headroom below the ceiling, so a duration truncated to the
  // remaining room is still at least one frame and the END stays <= MAX_FRAME.
  const startFrame = Math.min(clampFrame(base + startOffset), MAX_FRAME - 1);
  const durationFrames = clampFrame(
    Math.max(1, Math.min(endOffset - startOffset, MAX_FRAME - startFrame)),
    1,
  );
  return { startFrame, durationFrames };
}

/**
 * The frame a cue list for `assetId` is laid out from: the asset's earliest
 * position on the active timeline, or the playhead when the asset is not on
 * it. Earliest is the moment the source's audio first plays, and it stays
 * deterministic when one source is used more than once.
 */
function captionBaseFrame(editor: EditorController, assetId?: string): Frame {
  if (assetId) {
    let earliest: Frame | null = null;
    for (const clip of editor.getClips()) {
      if (clip.assetId !== assetId) continue;
      if (earliest === null || clip.startFrame < earliest) earliest = clip.startFrame;
    }
    if (earliest !== null) return clampFrame(earliest);
  }
  return clampFrame(editor.getPlayhead());
}

/**
 * Resolve cues to placements from one base frame: the shared sanitize +
 * placeCaptionCue rule, for callers anchoring per source clip (the
 * timeline-track scope) rather than per asset. Cues that do not survive
 * sanitization are dropped, exactly as in applyCaptionCues.
 */
export function resolveCaptionPlacements(
  base: Frame,
  cues: readonly CaptionCue[],
  fps: number,
): Array<{ text: string; startFrame: Frame; durationFrames: Frame }> {
  return cues
    .filter((cue) => sanitizeTitleText(cue.text) !== null)
    .map((cue) => ({ text: cue.text, ...placeCaptionCue(base, cue, fps) }));
}

/**
 * Land pre-resolved placements on ONE fresh video track as one assignment
 * (one undo step). applyCaptionCues is the single-source form; this is the
 * multi-source form the timeline-track scope needs so clips transcribed
 * from several anchors still land together or not at all.
 */
export interface CaptionGapAdjustmentOptions {
  /**
   * Close-gaps budget in seconds (upstream #510). Omitted or unusable
   * values use the upstream default (0.5s); generation callers pass the
   * narrowed plan option, so an out-of-range request arrives here as
   * undefined and lands on the same default. 0 disables both extensions.
   */
  closeGapSec?: number;
  fps: number;
  /** Pre-caption timeline end: the hold may not pass it (no black tail). */
  timelineEndFrame: number;
}

/**
 * Shift a placement to a new start while preserving its end frame
 * (upstream's shiftStartPreservingEnd). A shift that would erase the
 * placement falls back to one frame, like upstream.
 */
function shiftPlacementPreservingEnd<T extends { startFrame: Frame; durationFrames: Frame }>(
  placement: T,
  startFrame: Frame,
): void {
  const originalEnd = placement.startFrame + placement.durationFrames;
  const duration = originalEnd - startFrame;
  placement.startFrame = startFrame;
  placement.durationFrames = duration > 0 ? clampFrame(duration, 1) : 1;
}

/**
 * Resolve one overlapping pair the way upstream's adjustedCaptionTiming
 * does (#476's pass, refined by #506): wider overlaps end the previous
 * caption at the next start; a one-frame rounding collision goes to the
 * shorter ORIGINAL caption (the next caption shifts to the previous end,
 * preserving its own end); same-frame starts keep both captions, the
 * previous capped to one frame and the next shifted one frame later.
 * No caption is dropped. Word-timing rebasing has no analogue here
 * because generated placements carry no per-word timings.
 */
function resolvePlacementOverlap<T extends { startFrame: Frame; durationFrames: Frame }>(
  previous: T,
  next: T,
  previousOriginalDuration: Frame,
  nextOriginalDuration: Frame,
): void {
  const previousEnd = previous.startFrame + previous.durationFrames;
  if (!(next.startFrame < previousEnd)) return;
  if (next.startFrame <= previous.startFrame) {
    // Preserve transcript order when starts quantize to the same frame.
    previous.durationFrames = 1;
    shiftPlacementPreservingEnd(next, previous.startFrame + 1);
    return;
  }
  const overlap = previousEnd - next.startFrame;
  if (overlap === 1 && previousOriginalDuration < nextOriginalDuration) {
    // The shorter caption owns a one-frame rounding collision.
    shiftPlacementPreservingEnd(next, previousEnd);
    return;
  }
  // Wider overlaps (and one-frame ties, where the later caption wins)
  // end at the next caption's authoritative start.
  const duration = next.startFrame - previous.startFrame;
  if (duration > 0) {
    previous.durationFrames = clampFrame(duration, 1);
  }
}

/**
 * Upstream's adjustedCaptionTiming (#476, refined by #506 and #510),
 * adapted to frame placements: sort by start (stable), resolve each
 * overlap against its predecessor, extend each caption across a
 * following gap of at most `floor(closeGapSec * fps)` frames
 * (upstream rounds the budget down to whole frames), then hold only the
 * final caption by up to the same budget, capped at
 * `timelineEndFrame`. Overlap resolution runs even at a zero budget
 * (upstream trims overlaps with gap closing disabled); with no overlap,
 * an above-budget gap, and no hold room, every range is byte-identical.
 */
export function adjustCaptionPlacements<T extends { startFrame: Frame; durationFrames: Frame }>(
  placements: readonly T[],
  options: CaptionGapAdjustmentOptions,
): T[] {
  const sec = options.closeGapSec !== undefined
    && Number.isFinite(options.closeGapSec)
    && options.closeGapSec >= 0
    && options.closeGapSec <= 2
    ? options.closeGapSec
    : CAPTION_CLOSE_GAP_DEFAULT_SEC;
  const { fps, timelineEndFrame } = options;
  const maximumGapFrames = sec > 0 && Number.isFinite(fps) && fps > 0 && Number.isFinite(timelineEndFrame)
    ? Math.floor(sec * fps)
    : 0;
  if (placements.length === 0) {
    return placements.map((placement) => ({ ...placement }));
  }
  const adjusted = [...placements]
    .sort((a, b) => a.startFrame - b.startFrame)
    .map((placement) => ({ ...placement }));
  // Upstream compares ORIGINAL durations when a one-frame collision is
  // owned; a caption already resized as a predecessor keeps its original.
  const originalDurations = adjusted.map((placement) => placement.durationFrames);
  for (let i = 1; i < adjusted.length; i++) {
    const previous = adjusted[i - 1]!;
    const next = adjusted[i]!;
    resolvePlacementOverlap(
      previous,
      next,
      originalDurations[i - 1]!,
      originalDurations[i]!,
    );
    if (maximumGapFrames > 0) {
      const gap = next.startFrame - (previous.startFrame + previous.durationFrames);
      if (gap > 0 && gap <= maximumGapFrames) {
        previous.durationFrames = clampFrame(next.startFrame - previous.startFrame, 1);
      }
    }
  }
  if (maximumGapFrames > 0) {
    const last = adjusted[adjusted.length - 1]!;
    const lastEnd = last.startFrame + last.durationFrames;
    const hold = Math.min(maximumGapFrames, timelineEndFrame - lastEnd, MAX_FRAME - lastEnd);
    if (hold > 0) {
      last.durationFrames = clampFrame(last.durationFrames + hold, 1);
    }
  }
  return adjusted;
}

/**
 * Import timing (upstream #518): the SRT/VTT importer runs upstream's
 * adjustedCaptionTiming with a zero gap budget and no timeline end, so
 * overlaps resolve exactly as they do for generated captions while gaps
 * are never closed and the final cue is never held. With no overlap every
 * range is byte-identical. The one Windows-only step is the re-clamp at the
 * end: a same-frame shift at the representable ceiling could otherwise
 * push a start past MAX_FRAME - 1 (placeCaptionCue's ceiling), so the
 * resolved range is truncated back into [0, MAX_FRAME] with its end inside
 * it. Generation does not take this step and is unchanged.
 */
export function resolveImportedCaptionPlacements<T extends { startFrame: Frame; durationFrames: Frame }>(
  placements: readonly T[],
  fps: number,
): T[] {
  const adjusted = adjustCaptionPlacements(placements, {
    closeGapSec: 0,
    fps,
    timelineEndFrame: 0,
  });
  return adjusted.map((placement) => {
    const startFrame = Math.min(placement.startFrame, MAX_FRAME - 1);
    return {
      ...placement,
      startFrame,
      durationFrames: clampFrame(Math.min(placement.durationFrames, MAX_FRAME - startFrame), 1),
    };
  });
}

export function applyCaptionPlacements(
  editor: EditorController,
  placements: ReadonlyArray<{ text: string; startFrame: Frame; durationFrames: Frame }>,
  options: { closeGapSec?: number; animation?: TitleTextAnimationSelection } = {},
): AppliedCaptions {
  // sanitizeTitleText returns null (never '') for refused text, so the
  // survival check is !== null: a cue the controller will drop must not
  // participate in gap closing or swallow the final caption's hold.
  const surviving = placements.filter((entry) => sanitizeTitleText(entry.text) !== null);
  // The timeline end is read before anything lands: this is the pre-caption
  // snapshot upstream passes as timelineEndFrame, taken from the same
  // editor state the placements were resolved against.
  const timelineEndFrame = editor.getClips()
    .reduce((end, clip) => Math.max(end, clip.startFrame + clip.durationFrames), 0);
  const adjusted = adjustCaptionPlacements(surviving, {
    closeGapSec: options.closeGapSec,
    fps: editor.getProject().settings.fps,
    timelineEndFrame,
  });
  const { trackId, clipIds } = editor.addTitleClipsOnNewTrack(adjusted, options.animation);
  return { trackId, count: clipIds.length };
}

export interface ApplyCaptionCuesOptions {
  /**
   * Library asset the cues describe. Anchors the cues over that asset's own
   * timeline position; omit it when the source is not on the timeline and
   * the playhead is the intended base.
   */
  assetId?: string;
  /** Close-gaps budget (sec, upstream #510); omitted uses the 0.5s default. */
  closeGapSec?: number;
  /**
   * Text animation stamped onto every placed caption (upstream CaptionTab's
   * animation section feeding generation); omitted leaves the clips plain.
   */
  animation?: TitleTextAnimationSelection;
}

export function applyCaptionCues(
  editor: EditorController,
  cues: readonly CaptionCue[],
  options: ApplyCaptionCuesOptions = {},
): AppliedCaptions {
  const fps = editor.getProject().settings.fps;
  const base = captionBaseFrame(editor, options.assetId);

  // Resolve every cue BEFORE mutating, then hand the whole placement to one
  // controller assignment: the fresh track and every clip land together or
  // not at all (#372 bulk placement). No per-clip add can leave partial state,
  // and the reported count is exactly what the assignment created.
  return applyCaptionPlacements(editor, resolveCaptionPlacements(base, cues, fps), {
    closeGapSec: options.closeGapSec,
    animation: options.animation,
  });
}
