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
 *
 * The whole placement — the new track and every cue — is ONE assignment:
 * one project mutation and one undo step, never a per-clip add.
 */

import type { EditorController } from '../editor/controller';
import { sanitizeTitleText } from '../editor/title';
import type { Frame } from '../types/project';
import { clampFrame, MAX_FRAME } from '../utils/safe-number';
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
    .filter((cue) => sanitizeTitleText(cue.text) !== '')
    .map((cue) => ({ text: cue.text, ...placeCaptionCue(base, cue, fps) }));
}

/**
 * Land pre-resolved placements on ONE fresh video track as one assignment
 * (one undo step). applyCaptionCues is the single-source form; this is the
 * multi-source form the timeline-track scope needs so clips transcribed
 * from several anchors still land together or not at all.
 */
export function applyCaptionPlacements(
  editor: EditorController,
  placements: ReadonlyArray<{ text: string; startFrame: Frame; durationFrames: Frame }>,
): AppliedCaptions {
  const surviving = placements.filter((entry) => sanitizeTitleText(entry.text) !== '');
  const { trackId, clipIds } = editor.addTitleClipsOnNewTrack(surviving);
  return { trackId, count: clipIds.length };
}

export interface ApplyCaptionCuesOptions {
  /**
   * Library asset the cues describe. Anchors the cues over that asset's own
   * timeline position; omit it when the source is not on the timeline and
   * the playhead is the intended base.
   */
  assetId?: string;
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
  return applyCaptionPlacements(editor, resolveCaptionPlacements(base, cues, fps));
}
