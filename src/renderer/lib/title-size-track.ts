/**
 * Paired Size keyframes for title clips (upstream #535-541's Inspector Size
 * row).
 *
 * Upstream animates text size as ONE scalar. This model stores scale per axis
 * (`motionScaleX`/`motionScaleY`) and the title renderer derives the font
 * factor from the minimum sampled/static ratio over the animated axes
 * (`titleTextScaleAt` in shared/editor/title.ts). The Inspector therefore
 * pairs the axes behind a single Size control: every write carries the same
 * value to both tracks inside ONE `applyClipProperties` call, so the user sees
 * one size and gets one undo step. MotionControls keeps its per-axis chips for
 * non-title clips, where the axes are independent.
 *
 * The paired value is the SMALLEST sampled scale over the axes that carry a
 * track (the smaller static scale when neither does). With the default 1/1
 * static scale that is exactly the effective text-size factor - the same
 * minimum `titleTextScaleAt` takes over ratios - so the control reads the size
 * the title actually renders at, not just one axis of it.
 *
 * Pure by design, like `opacity-track.ts`: the repository has no DOM test
 * setup, so the pairing rules are pinned here instead of in the component.
 */

import type { EditorController } from '../../shared/editor/controller';
import { evaluateMotion, type MotionEasing, type MotionTrack } from '../../shared/media/motion';
import type { Clip } from '../../shared/types/project';

/** The paired scale tracks a title's Size control reads and writes. */
export interface TitleSizeTracks {
  scaleX?: MotionTrack;
  scaleY?: MotionTrack;
}

/**
 * The title's paired tracks, or null for any other clip type - the single
 * title-detection rule the Inspector's Size control renders on.
 */
export function titleSizeTracksOf(
  clip: Pick<Clip, 'type' | 'motionScaleX' | 'motionScaleY'>,
): TitleSizeTracks | null {
  if (clip.type !== 'title') return null;
  return { scaleX: clip.motionScaleX, scaleY: clip.motionScaleY };
}

/** Frames carrying a keyframe on either paired axis, ascending. */
export function titleSizeFrames(tracks: TitleSizeTracks): number[] {
  const frames = new Set<number>();
  for (const track of [tracks.scaleX, tracks.scaleY]) {
    for (const point of track ?? []) frames.add(point.frame);
  }
  return [...frames].sort((a, b) => a - b);
}

/**
 * The paired size at `frame`: the smallest sampled scale over the animated
 * axes, falling back to the smaller static scale when neither is animated.
 */
export function titleSizeAt(
  tracks: TitleSizeTracks,
  baseX: number,
  baseY: number,
  frame: number,
): number {
  const samples: number[] = [];
  if (tracks.scaleX?.length) samples.push(evaluateMotion(tracks.scaleX, frame) ?? baseX);
  if (tracks.scaleY?.length) samples.push(evaluateMotion(tracks.scaleY, frame) ?? baseY);
  return samples.length > 0 ? Math.min(...samples) : Math.min(baseX, baseY);
}

/** The value a chip shows at `frame`: the smallest stored axis value there. */
export function titleSizeValueAtFrame(
  tracks: TitleSizeTracks,
  frame: number,
): number | undefined {
  const values = [
    tracks.scaleX?.find((point) => point.frame === frame)?.value,
    tracks.scaleY?.find((point) => point.frame === frame)?.value,
  ].filter((value): value is number => value !== undefined);
  return values.length > 0 ? Math.min(...values) : undefined;
}

/**
 * Add or update one keyframe on BOTH axes with the same value, sorted by
 * frame. An existing point on that frame is replaced, exactly like the
 * per-axis add in MotionControls.
 */
export function withTitleSizeKeyframe(
  tracks: TitleSizeTracks,
  frame: number,
  value: number,
): TitleSizeTracks {
  const upsert = (track: MotionTrack | undefined): MotionTrack => [
    ...(track ?? []).filter((point) => point.frame !== frame),
    { frame, value },
  ].sort((a, b) => a.frame - b.frame);
  return { scaleX: upsert(tracks.scaleX), scaleY: upsert(tracks.scaleY) };
}

/** Remove the keyframe at `frame` from BOTH axes; an emptied track is undefined. */
export function withoutTitleSizeKeyframe(
  tracks: TitleSizeTracks,
  frame: number,
): TitleSizeTracks {
  const remove = (track: MotionTrack | undefined): MotionTrack | undefined => {
    const next = (track ?? []).filter((point) => point.frame !== frame);
    return next.length > 0 ? next : undefined;
  };
  return { scaleX: remove(tracks.scaleX), scaleY: remove(tracks.scaleY) };
}

/** The easing the paired selector shows: the first segment's easing. */
export function titleSizeEasing(tracks: TitleSizeTracks): MotionEasing {
  return tracks.scaleX?.[0]?.easing ?? tracks.scaleY?.[0]?.easing ?? 'linear';
}

/** Apply one easing to every segment-start point on BOTH axes. */
export function withTitleSizeEasing(
  tracks: TitleSizeTracks,
  easing: MotionEasing,
): TitleSizeTracks {
  const ease = (track: MotionTrack | undefined): MotionTrack | undefined =>
    track?.map((point, index) => (
      index < track.length - 1 ? { ...point, easing } : point
    ));
  return { scaleX: ease(tracks.scaleX), scaleY: ease(tracks.scaleY) };
}

/**
 * Write a paired edit to both axes inside ONE `applyClipProperties` call -
 * the one-undo-step guarantee the component relies on. A non-title draft is
 * refused, and the controller adds no history for a write that changes
 * nothing.
 */
export function writeTitleSizeEdit(
  controller: EditorController,
  clipId: string,
  next: TitleSizeTracks,
  label: string,
): void {
  controller.applyClipProperties([clipId], label, (draft) => {
    if (draft.type !== 'title') return false;
    if (next.scaleX) draft.motionScaleX = next.scaleX;
    else delete draft.motionScaleX;
    if (next.scaleY) draft.motionScaleY = next.scaleY;
    else delete draft.motionScaleY;
    return true;
  });
}
