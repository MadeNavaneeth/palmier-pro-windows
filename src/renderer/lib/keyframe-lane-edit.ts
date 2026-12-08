/**
 * Shared edit planning and track-commit rules for keyframe lane surfaces
 * (upstream #535-541).
 *
 * The Inspector's lanes and the timeline's per-track lane stacks edit the same
 * tracks through the same writers. Keeping the plan (what track, label and
 * selection an add/remove/move produces) and the commit (which writer, how a
 * short track is cleared, how a track is sanitized) here means the two
 * surfaces cannot diverge in what a gesture actually does. Each surface keeps
 * its own pointer/keyboard plumbing: the Inspector also has curve view, zoom
 * and a readout, while the timeline has per-row selection across clips.
 *
 * The geometry those gestures map through stays in `keyframe-lane.ts`; this
 * module only turns a planned frame into a project edit.
 */

import type { Clip } from '../../shared/types/project';
import { sanitizeVolumeKeyframes } from '../../shared/audio/volume-keyframes';
import { sanitizeMotion, type MotionTrack } from '../../shared/media/motion';
import {
  addKeyframeToTrack,
  laneValueAtFrame,
  moveKeyframeInTrack,
  nearestKeyframeFrame,
  removeKeyframeFromTrack,
  type LaneRange,
  type LaneSpec,
} from './keyframe-lane';

/**
 * The writer surface a lane edit needs. Structural rather than the concrete
 * `EditorController` so the rules can be tested without a whole editor.
 */
export interface LaneTrackWriter {
  setClipOpacityTrack(clipId: string, points: unknown): boolean;
  applyClipProperties(
    clipIds: string[],
    label: string,
    mutate: (draft: Clip) => boolean,
  ): unknown;
}

/**
 * The points a writer actually commits for `next`: the opacity writer clears
 * anything shorter than two points, so selection has to follow the same rule
 * or it would point at a dot the clear just removed.
 */
export function effectiveLaneTrack(lane: LaneSpec, next: MotionTrack): MotionTrack {
  return lane.id === 'opacity' && next.length < 2 ? [] : next;
}

/**
 * Commit one track edit through the track's existing writer, so the track
 * type is preserved and the whole edit is one undo entry: motion and volume
 * go through `applyClipProperties` (one command per call), opacity through
 * `setClipOpacityTrack` (which sanitizes and refuses no-ops).
 *
 * An empty track means "clear": motion/volume delete the field, while opacity
 * submits [] because its writer refuses tracks shorter than two points. The
 * one-point remainder after removing from a two-point opacity track clears
 * for the same reason.
 */
export function commitLaneTrack(
  writer: LaneTrackWriter,
  clipId: string,
  lane: LaneSpec,
  next: MotionTrack,
  label: string,
): void {
  if (lane.id === 'opacity') {
    writer.setClipOpacityTrack(clipId, effectiveLaneTrack(lane, next));
    return;
  }
  if (next.length === 0) {
    writer.applyClipProperties([clipId], label, (draft) => {
      switch (lane.id) {
        case 'x': delete draft.motionX; break;
        case 'y': delete draft.motionY; break;
        case 'r': delete draft.motionRot; break;
        case 'sx': delete draft.motionScaleX; break;
        case 'sy': delete draft.motionScaleY; break;
        case 'volume': delete draft.volumeDb; break;
      }
      return true;
    });
    return;
  }
  // The sanitizers are the same gate the agent-facing writers use. A
  // one-point track is legal in the Inspector and the sanitizer refuses
  // tracks shorter than two, so keep it in that case.
  const sanitized = lane.id === 'volume'
    ? sanitizeVolumeKeyframes(next) ?? next
    : sanitizeMotion(next) ?? next;
  writer.applyClipProperties([clipId], label, (draft) => {
    switch (lane.id) {
      case 'x': draft.motionX = sanitized; break;
      case 'y': draft.motionY = sanitized; break;
      case 'r': draft.motionRot = sanitized; break;
      case 'sx': draft.motionScaleX = sanitized; break;
      case 'sy': draft.motionScaleY = sanitized; break;
      case 'volume': draft.volumeDb = sanitized; break;
    }
    return true;
  });
}

/** What an add/remove/move gesture should commit, and where selection goes. */
export interface LaneEditPlan {
  next: MotionTrack;
  label: string;
  /** Frame to select after the edit, or undefined when no dot survives. */
  selection: number | undefined;
}

/**
 * Plan for adding a point at `frame` capturing the evaluated value, so the
 * curve does not jump. An occupied frame is a no-op: double-clicking a dot
 * must not silently rewrite its value or easing.
 */
export function planAddLaneKeyframe(lane: LaneSpec, frame: number): LaneEditPlan | undefined {
  if (lane.track.some((point) => point.frame === frame)) return undefined;
  return {
    next: addKeyframeToTrack(lane.track, frame, laneValueAtFrame(lane.track, frame)),
    label: `Add ${lane.label} keyframe`,
    selection: frame,
  };
}

/**
 * Playhead frame clamped into a lane's shared range (rounded first). This is
 * the Inspector's Insert arithmetic, factored out so the timeline lanes insert
 * at exactly the same frame: a playhead outside the range lands on the nearer
 * range edge instead of adding a point the lane cannot draw.
 */
export function clampPlayheadFrameToLaneRange(
  playheadFrame: number,
  range: LaneRange,
): number {
  return Math.min(range.end, Math.max(range.start, Math.round(playheadFrame)));
}

/**
 * Plan for Insert-at-playhead: the same add as double-click, at the playhead
 * clamped into the shared range, capturing the evaluated value there and
 * selecting the new point. An occupied clamped frame is a no-op.
 */
export function planInsertLaneKeyframeAtPlayhead(
  lane: LaneSpec,
  playheadFrame: number,
  range: LaneRange,
): LaneEditPlan | undefined {
  return planAddLaneKeyframe(lane, clampPlayheadFrameToLaneRange(playheadFrame, range));
}

/** Plan for removing the point at `frame`, moving selection to the nearest survivor. */
export function planRemoveLaneKeyframe(lane: LaneSpec, frame: number): LaneEditPlan | undefined {
  const next = removeKeyframeFromTrack(lane.track, frame);
  if (!next) return undefined;
  return {
    next,
    label: `Remove ${lane.label} keyframe`,
    selection: nearestKeyframeFrame(effectiveLaneTrack(lane, next), frame),
  };
}

/** Plan for moving one point to `toFrame`, keeping its value and easing. */
export function planMoveLaneKeyframe(
  lane: LaneSpec,
  fromFrame: number,
  toFrame: number,
): LaneEditPlan | undefined {
  const next = moveKeyframeInTrack(lane.track, fromFrame, toFrame);
  if (!next) return undefined;
  return { next, label: `Move ${lane.label} keyframe`, selection: toFrame };
}

/**
 * Swallow the remaining Delete/Backspace key repeats until keyup after a dot
 * removal. When the removal leaves no dot to focus, the focused button
 * unmounts and the repeats would fall through to the window shortcut
 * handler, which deletes the selected clip. Registered imperatively rather
 * than in an effect because the worst case unmounts the whole lane surface,
 * so an effect cleanup would remove the guard exactly when it is needed.
 */
export function swallowDeleteRepeats(): void {
  let active = true;
  const onKeyDown = (event: KeyboardEvent) => {
    if (!active || (event.key !== 'Delete' && event.key !== 'Backspace')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    active = false;
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
  };
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
}
