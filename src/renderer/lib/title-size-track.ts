/**
 * Paired Size keyframes for title clips (upstream #535-541's Inspector Size
 * row).
 *
 * Upstream animates text size as ONE scalar. This model stores scale per axis
 * (`motionScaleX`/`motionScaleY`) and the title renderer derives the font
 * factor from the minimum sampled/static ratio over the animated axes
 * (`titleTextScaleAt` in shared/editor/title.ts). The Inspector therefore
 * pairs the axes behind a single Size control: one user action writes both
 * tracks inside ONE `applyClipProperties` call, so the user sees one size and
 * gets one undo step. MotionControls keeps its per-axis chips for non-title
 * clips, where the axes are independent.
 *
 * The control's value is the text-size FACTOR (1 = the clip's static size),
 * exactly what the renderer applies, and a write stores that factor times
 * each axis's static scale. Writing the same factor - rather than the same
 * absolute value - to both axes is what keeps the first keyframe from
 * changing the rendered size when the static axes differ: `titleTextScaleAt`
 * divides each sampled value by its own static base, so equal absolute values
 * on `scaleX=1`/`scaleY=2` would render at 0.5x while the field showed 1.
 * With equal ratios it renders at exactly the factor, on any base.
 *
 * Pure by design, like `opacity-track.ts`: the repository has no DOM test
 * setup, so the pairing rules are pinned here instead of in the component.
 */

import type { EditorController } from '../../shared/editor/controller';
import { evaluateMotion, type MotionEasing, type MotionTrack } from '../../shared/media/motion';
import type { Clip } from '../../shared/types/project';

/**
 * The paired scale tracks a title's Size control reads and writes. Named
 * after the clip fields they mirror (`motionScaleX`/`motionScaleY`) so they
 * are never confused with - or spread over - the static `scaleX`/`scaleY`.
 */
export interface TitleSizeTracks {
  motionScaleX?: MotionTrack;
  motionScaleY?: MotionTrack;
}

/** A usable static scale: finite and positive, like the renderer's own guard. */
function positiveBase(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * The title's paired tracks, or null for any other clip type - the single
 * title-detection rule the Inspector's Size control renders on.
 */
export function titleSizeTracksOf(
  clip: Pick<Clip, 'type' | 'motionScaleX' | 'motionScaleY'>,
): TitleSizeTracks | null {
  if (clip.type !== 'title') return null;
  return { motionScaleX: clip.motionScaleX, motionScaleY: clip.motionScaleY };
}

/** Frames carrying a keyframe on either paired axis, ascending. */
export function titleSizeFrames(tracks: TitleSizeTracks): number[] {
  const frames = new Set<number>();
  for (const track of [tracks.motionScaleX, tracks.motionScaleY]) {
    for (const point of track ?? []) frames.add(point.frame);
  }
  return [...frames].sort((a, b) => a - b);
}

/**
 * The text-size factor at `frame`: the smallest sampled/static ratio over the
 * animated axes, 1 when neither axis is animated. The same minimum
 * `titleTextScaleAt` takes, so the control reads the size actually rendered
 * (a non-positive or non-finite ratio degrades to 1 there and here).
 */
export function titleSizeAt(
  tracks: TitleSizeTracks,
  baseX: number,
  baseY: number,
  frame: number,
): number {
  const ratios: number[] = [];
  if (tracks.motionScaleX?.length) {
    // An invalid static base collapses the renderer's factor to 1; showing a
    // ratio against a substituted base would claim a size it never applies.
    if (!(Number.isFinite(baseX) && baseX > 0)) return 1;
    ratios.push((evaluateMotion(tracks.motionScaleX, frame) ?? baseX) / baseX);
  }
  if (tracks.motionScaleY?.length) {
    if (!(Number.isFinite(baseY) && baseY > 0)) return 1;
    ratios.push((evaluateMotion(tracks.motionScaleY, frame) ?? baseY) / baseY);
  }
  if (ratios.length === 0) return 1;
  if (ratios.some((ratio) => !Number.isFinite(ratio) || ratio <= 0)) return 1;
  return Math.min(...ratios);
}

/**
 * Add or update one keyframe on BOTH axes carrying the same size factor,
 * sorted by frame. Each axis stores the factor times its own static scale, and
 * an existing point keeps its easing (updating a value must not silently
 * linearize the segment).
 */
export function withTitleSizeKeyframe(
  tracks: TitleSizeTracks,
  frame: number,
  factor: number,
  baseX: number,
  baseY: number,
): TitleSizeTracks {
  const upsert = (track: MotionTrack | undefined, base: number): MotionTrack => {
    const existing = track?.find((point) => point.frame === frame);
    return [
      ...(track ?? []).filter((point) => point.frame !== frame),
      {
        frame,
        value: factor * positiveBase(base),
        ...(existing?.easing ? { easing: existing.easing } : {}),
      },
    ].sort((a, b) => a.frame - b.frame);
  };
  return {
    motionScaleX: upsert(tracks.motionScaleX, baseX),
    motionScaleY: upsert(tracks.motionScaleY, baseY),
  };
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
  return { motionScaleX: remove(tracks.motionScaleX), motionScaleY: remove(tracks.motionScaleY) };
}

/**
 * The easing the paired selector shows. An axis with a real segment (two or
 * more points) is preferred: a lone point's easing affects no segment and
 * would mask the easing the other axis actually applies.
 */
export function titleSizeEasing(tracks: TitleSizeTracks): MotionEasing {
  const withSegment = [tracks.motionScaleX, tracks.motionScaleY]
    .find((track) => (track?.length ?? 0) >= 2);
  // A segment-bearing axis owns the answer even when it is linear: falling
  // back to a lone point's easing would show a choice no segment applies.
  if (withSegment) return withSegment[0]?.easing ?? 'linear';
  return tracks.motionScaleX?.[0]?.easing
    ?? tracks.motionScaleY?.[0]?.easing
    ?? 'linear';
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
  return { motionScaleX: ease(tracks.motionScaleX), motionScaleY: ease(tracks.motionScaleY) };
}

/** Content equality for one axis, so a paired write that changes nothing is skipped. */
function trackEqual(a: MotionTrack | undefined, b: MotionTrack | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((point, index) => (
    point.frame === b[index]!.frame
    && point.value === b[index]!.value
    && (point.easing ?? 'linear') === (b[index]!.easing ?? 'linear')
  ));
}

/**
 * Write a paired edit to both axes inside ONE `applyClipProperties` call -
 * the one-undo-step guarantee the component relies on.
 *
 * A non-title clip is refused, and a write whose tracks already hold exactly
 * the requested contents returns without touching the controller: the
 * controller compares clips shallowly, so equal-content arrays would still
 * count as a change and record a redundant command (which would also drop
 * the redo stack).
 */
export function writeTitleSizeEdit(
  controller: EditorController,
  clipId: string,
  next: TitleSizeTracks,
  label: string,
): void {
  const clip = controller.getClips().find((candidate) => candidate.id === clipId);
  if (!clip || clip.type !== 'title') return;
  if (
    trackEqual(clip.motionScaleX, next.motionScaleX)
    && trackEqual(clip.motionScaleY, next.motionScaleY)
  ) {
    return;
  }
  controller.applyClipProperties([clipId], label, (draft) => {
    if (draft.type !== 'title') return false;
    if (next.motionScaleX) draft.motionScaleX = next.motionScaleX;
    else delete draft.motionScaleX;
    if (next.motionScaleY) draft.motionScaleY = next.motionScaleY;
    else delete draft.motionScaleY;
    return true;
  });
}
