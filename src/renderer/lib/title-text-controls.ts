/**
 * Inspector writes for title text style fields that previously had only
 * Agent surfaces: fill mode (#525/#530), blur radius (#529), perspective
 * tilt (#519), and line spacing / font case / alignment (#330/#509).
 *
 * Mechanical only, like `title-size-track.ts`: the repository has no DOM
 * test setup, so each write rule is pinned here instead of in the
 * component. Every helper makes exactly ONE `applyClipProperties` call -
 * one undo step per gesture - and refuses non-title clips.
 *
 * Ranges and clear-at-default semantics mirror the Agent schema
 * (`src/main/ai/tools.ts`) and the executor's title writes
 * (`src/main/ai/executor.ts`):
 * - blur radius: integer 0-64px, 0 clears the field;
 * - tilt X/Y: -89..89 degrees, 0 clears;
 * - line spacing: integer 0-200px; only values > 0 render (the drawtext
 *   gate in `drawtextStyleParams` and the canvas line height both treat
 *   0/absent as the default), so 0 clears;
 * - font case: 'original' is the default and clears; 'upper'/'lower'
 *   store. (There is no title-case value in `TitleStyle`.)
 * - alignment: 'center' is the default and clears; 'left'/'right' store.
 *   The Inspector keeps the clip box put and lets the text re-anchor
 *   within it - the visible shift is the point of an alignment control.
 *   (The Agent instead preserves the anchor point by moving the box,
 *   which is the right contract for a headless edit.)
 * - fill mode: routed through `applyTitleFillMode` so entering footage
 *   stamps the black matte default into the text color in the same undo
 *   step, a repeated footage write preserves the matte, and returning
 *   to solid clears the mode while leaving the color (now the text
 *   color again) untouched.
 * - letter tracking: integer -20..100 canvas points, 0 clears (#330).
 * - drop shadow: routed through the shared `applyTitleShadowPatch` so
 *   the Inspector cannot drift from the Agent patch semantics - a
 *   six-digit color preserves the current opacity, an eight-digit
 *   color replaces it, and a separate opacity (0..1) overrides either;
 *   offsets clamp to -200..200 (defaults 0 and -2 clear) and blur
 *   clamps to 0..100 (default 6 clears). Turning the shadow off
 *   clears only the enabled flag, so re-enabling restores the stored
 *   color, offsets, and blur.
 * - text animation: routed through the shared Agent patch
 *   `applyTitleTextAnimationPatch`, so picking a preset preserves a
 *   stored highlight and per-word frame count, Off clears all three
 *   fields, and a six-digit highlight keeps the stored alpha byte.
 *   Both animation writes expand to the clip's caption group
 *   (`captionGroupTargets`, upstream TextAnimateTab's
 *   `captionGroupTextClipIds(expanding:)`), because a generated caption is
 *   one clip of a batch that edits as a unit; a clip outside a group is
 *   its own target.
 */

import type { EditorController } from '../../shared/editor/controller';
import { captionGroupTargets } from '../../shared/captions/group';
import {
  TITLE_SHADOW_BLUR_MAX,
  TITLE_SHADOW_BLUR_MIN,
  TITLE_SHADOW_OFFSET_MAX,
  TITLE_SHADOW_OFFSET_MIN,
  TITLE_TRACKING_MAX,
  TITLE_TRACKING_MIN,
  applyTitleFillMode,
  applyTitleShadowPatch,
  applyTitleTextAnimationPatch,
  titleAlignOf,
  titleShadowOf,
  titleTextAnimationOf,
  titleTextAnimationPatchChanges,
  type TitleAlign,
  type TitleFontCase,
  type TitleShadowPatchFields,
  type TitleTextAnimationChoice,
  type TitleTextAnimationLike,
} from '../../shared/editor/title';
import type { Clip } from '../../shared/types/project';

/** Blur radius bounds from the Agent schema (int 0-64, 0 clears). */
export const TITLE_BLUR_RADIUS_MIN = 0;
export const TITLE_BLUR_RADIUS_MAX = 64;
/** Tilt bounds from the Agent schema (-89..89 degrees, 0 clears). */
export const TITLE_TILT_MIN_DEG = -89;
export const TITLE_TILT_MAX_DEG = 89;
/** Line-spacing bounds from the Agent schema (int 0-200, >0 renders). */
export const TITLE_LINE_SPACING_MIN = 0;
export const TITLE_LINE_SPACING_MAX = 200;
/**
 * Tracking and shadow ranges, owned by the shared title rules and
 * re-exported so the Inspector reads every range from this lib, like
 * the blur/tilt/line-spacing bounds above. Defaults (tracking 0,
 * shadow offsets 0 / -2, blur 6, color #00000099) clear through the
 * shared sanitizers and patch, never through a stored value.
 */
export {
  TITLE_TRACKING_MIN,
  TITLE_TRACKING_MAX,
  TITLE_SHADOW_OFFSET_MIN,
  TITLE_SHADOW_OFFSET_MAX,
  TITLE_SHADOW_BLUR_MIN,
  TITLE_SHADOW_BLUR_MAX,
};
/** Shadow opacity bounds (0..1, mapped to the #rrggbbaa alpha byte). */
export const TITLE_SHADOW_OPACITY_MIN = 0;
export const TITLE_SHADOW_OPACITY_MAX = 1;

/** The fill choice the segmented control shows: solid is stored as absent. */
export type TitleFillChoice = 'color' | 'footage' | 'inverted';

/** The clip's stored fill choice, with absent meaning solid color. */
export function titleFillChoiceOf(clip: Pick<Clip, 'titleFillMode'>): TitleFillChoice {
  return clip.titleFillMode ?? 'color';
}

/** The clip's stored font case, with absent meaning original. */
export function titleFontCaseOf(clip: Pick<Clip, 'titleFontCase'>): TitleFontCase {
  return clip.titleFontCase ?? 'original';
}

/** The clip's alignment (shared `titleAlignOf`: absent/invalid is center). */
export { titleAlignOf };

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** The clip being edited, or null when it is not a title (writes refuse). */
function titleClipOf(controller: EditorController, clipId: string): Clip | null {
  const clip = controller.getClips().find((candidate) => candidate.id === clipId);
  return clip && clip.type === 'title' ? clip : null;
}

/**
 * Set the fill mode in one undoable write via the shared
 * `applyTitleFillMode` transition (footage entry stamps the matte black
 * default, repeated footage keeps the matte, solid clears the mode).
 * A no-change pick makes no call, so re-clicking the active segment
 * never records a redundant command.
 */
export function writeTitleFillMode(
  controller: EditorController,
  clipId: string,
  mode: TitleFillChoice,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip || titleFillChoiceOf(clip) === mode) return;
  controller.applyClipProperties([clipId], 'Title fill mode', (draft) => {
    if (draft.type !== 'title') return false;
    applyTitleFillMode(draft, mode);
    return true;
  });
}

/** Set (or, at 0, clear) the blur radius, clamped to the Agent range. */
export function writeTitleBlurRadius(
  controller: EditorController,
  clipId: string,
  value: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clean = clampInt(value, TITLE_BLUR_RADIUS_MIN, TITLE_BLUR_RADIUS_MAX);
  if ((clip.titleBlurRadius ?? 0) === clean) return;
  controller.applyClipProperties([clipId], 'Title blur', (draft) => {
    if (draft.type !== 'title') return false;
    if (clean === 0) delete draft.titleBlurRadius;
    else draft.titleBlurRadius = clean;
    return true;
  });
}

/** Set (or, at 0, clear) one tilt axis, clamped to the Agent range. */
export function writeTitleTilt(
  controller: EditorController,
  clipId: string,
  axis: 'x' | 'y',
  value: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clean = clampInt(value, TITLE_TILT_MIN_DEG, TITLE_TILT_MAX_DEG);
  const field = axis === 'x' ? 'titleTiltXDeg' : 'titleTiltYDeg';
  if ((clip[field] ?? 0) === clean) return;
  controller.applyClipProperties([clipId], axis === 'x' ? 'Title tilt X' : 'Title tilt Y', (draft) => {
    if (draft.type !== 'title') return false;
    if (clean === 0) delete draft[field];
    else draft[field] = clean;
    return true;
  });
}

/**
 * Set (or, at 0, clear) the line spacing. Zero is the render default on
 * both paths - drawtext only emits `line_spacing` above 0 and the canvas
 * adds the value to its 1.2em line height - so 0 stores nothing.
 */
export function writeTitleLineSpacing(
  controller: EditorController,
  clipId: string,
  value: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clean = clampInt(value, TITLE_LINE_SPACING_MIN, TITLE_LINE_SPACING_MAX);
  if ((clip.titleLineSpacing ?? 0) === clean) return;
  controller.applyClipProperties([clipId], 'Title line spacing', (draft) => {
    if (draft.type !== 'title') return false;
    if (clean === 0) delete draft.titleLineSpacing;
    else draft.titleLineSpacing = clean;
    return true;
  });
}

/** Set the font case; 'original' (the default) clears the field. */
export function writeTitleFontCase(
  controller: EditorController,
  clipId: string,
  fontCase: TitleFontCase,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip || titleFontCaseOf(clip) === fontCase) return;
  controller.applyClipProperties([clipId], 'Title font case', (draft) => {
    if (draft.type !== 'title') return false;
    if (fontCase === 'original') delete draft.titleFontCase;
    else draft.titleFontCase = fontCase;
    return true;
  });
}

/**
 * Set the alignment; 'center' (the default) clears the field. The box
 * stays put - the text re-anchors to the new edge/centre within it.
 */
export function writeTitleAlign(
  controller: EditorController,
  clipId: string,
  align: TitleAlign,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip || titleAlignOf(clip) === align) return;
  controller.applyClipProperties([clipId], 'Title alignment', (draft) => {
    if (draft.type !== 'title') return false;
    if (align === 'center') delete draft.titleAlign;
    else draft.titleAlign = align;
    return true;
  });
}

/** Set (or, at 0, clear) the letter tracking, clamped to -20..100. */
export function writeTitleTracking(
  controller: EditorController,
  clipId: string,
  value: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clean = clampInt(value, TITLE_TRACKING_MIN, TITLE_TRACKING_MAX);
  if ((clip.titleTracking ?? 0) === clean) return;
  controller.applyClipProperties([clipId], 'Title tracking', (draft) => {
    if (draft.type !== 'title') return false;
    if (clean === 0) delete draft.titleTracking;
    else draft.titleTracking = clean;
    return true;
  });
}

/**
 * One routed shadow write: exactly one `applyClipProperties` call whose
 * mutator runs the shared `applyTitleShadowPatch`, so a six-digit color
 * preserves the current alpha, a separate opacity wins over a color
 * alpha, and every default-valued subfield clears instead of storing.
 * Callers clamp first - the patch sanitizers drop out-of-range values
 * rather than clamping them, which is the Agent contract.
 */
function writeTitleShadow(
  controller: EditorController,
  clipId: string,
  label: string,
  patch: TitleShadowPatchFields,
): void {
  controller.applyClipProperties([clipId], label, (draft) => {
    if (draft.type !== 'title') return false;
    applyTitleShadowPatch(draft, patch);
    return true;
  });
}

/**
 * Turn the drop shadow on or off. Off clears only the enabled flag:
 * the stored color, offsets, and blur stay put (inert while disabled),
 * so re-enabling restores the shadow exactly as it was left.
 */
export function writeTitleShadowEnabled(
  controller: EditorController,
  clipId: string,
  enabled: boolean,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip || titleShadowOf(clip).enabled === enabled) return;
  writeTitleShadow(controller, clipId, 'Title drop shadow', { enabled });
}

/**
 * Set the shadow color from the native color input (six digits). The
 * six-digit form is the whole point: the patch preserves the current
 * alpha byte, so picking a color never resets the opacity slider.
 * Picking the resolved default black at the default 60% alpha stores
 * nothing, because the patch sanitizer maps that color to absent.
 */
export function writeTitleShadowColor(
  controller: EditorController,
  clipId: string,
  color: string,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const rgb = color.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(rgb)) return;
  if (titleShadowOf(clip).color.slice(0, 7) === rgb) return;
  writeTitleShadow(controller, clipId, 'Title shadow color', { color: rgb });
}

/**
 * Set the shadow opacity (0..1), clamped, applied after any color in
 * the patch so it wins over the color alpha (applyTitleShadowPatch).
 * The resolved default (60% black) maps back to an absent color field;
 * a zero opacity is a stored transparent shadow color, not a clear -
 * opacity 0 is a real value here, unlike the offset/blur defaults.
 */
export function writeTitleShadowOpacity(
  controller: EditorController,
  clipId: string,
  opacity: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip || !Number.isFinite(opacity)) return;
  const clean = Math.max(TITLE_SHADOW_OPACITY_MIN, Math.min(TITLE_SHADOW_OPACITY_MAX, opacity));
  const currentAlpha = parseInt(titleShadowOf(clip).color.slice(7, 9), 16);
  if (currentAlpha === Math.round(clean * 255)) return;
  writeTitleShadow(controller, clipId, 'Title shadow opacity', { opacity: clean });
}

/** Set (or, at its default, clear) one shadow offset axis, clamped to -200..200. */
export function writeTitleShadowOffset(
  controller: EditorController,
  clipId: string,
  axis: 'x' | 'y',
  value: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clean = clampInt(value, TITLE_SHADOW_OFFSET_MIN, TITLE_SHADOW_OFFSET_MAX);
  const shadow = titleShadowOf(clip);
  if ((axis === 'x' ? shadow.offsetX : shadow.offsetY) === clean) return;
  writeTitleShadow(
    controller,
    clipId,
    axis === 'x' ? 'Title shadow offset X' : 'Title shadow offset Y',
    axis === 'x' ? { offsetX: clean } : { offsetY: clean },
  );
}

/** Set (or, at the default 6, clear) the shadow blur, clamped to 0..100. */
export function writeTitleShadowBlur(
  controller: EditorController,
  clipId: string,
  value: number,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clean = clampInt(value, TITLE_SHADOW_BLUR_MIN, TITLE_SHADOW_BLUR_MAX);
  if (titleShadowOf(clip).blur === clean) return;
  writeTitleShadow(controller, clipId, 'Title shadow blur', { blur: clean });
}

/**
 * Pick a text animation preset (or Off) in one undoable write through
 * the shared Agent patch. Picking a preset keeps a stored highlight and
 * per-word frame count, mirroring upstream TextAnimateTab mutating the
 * existing TextAnimation; Off clears every animation field, matching
 * the shared patch and the upstream nil-the-whole-value write. Off
 * with nothing stored, or the already-active preset, makes no call.
 */
export function writeTitleTextAnimation(
  controller: EditorController,
  clipId: string,
  animation: TitleTextAnimationChoice,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const clips = controller.getClips();
  const targets = captionGroupTargets(clips, clipId);
  const byId = new Map(clips.map((candidate) => [candidate.id, candidate]));
  if (targets.every((id) => {
    const target = byId.get(id);
    return target === undefined || !titleTextAnimationPatchChanges(target, { animation });
  })) {
    return;
  }
  controller.applyClipProperties(targets, 'Title animation', (draft) => {
    if (draft.type !== 'title') return false;
    // Apply only when it changes something: the batch counts a mutator's
    // true as an edit, so an already-matching member must answer false.
    const changed = titleTextAnimationPatchChanges(draft, { animation });
    if (changed) applyTitleTextAnimationPatch(draft, { animation });
    return changed;
  });
}

/**
 * Set the per-word highlight tint from the native color input (six
 * digits). Six digits preserve a stored alpha byte, like the shadow
 * color; an absent highlight takes the default's opaque alpha. The
 * explicit default yellow still stores: upstream keeps
 * TextAnimation.highlight apart from the default, and an explicit tint
 * is what makes wordReveal/wordSlide color the active word. Invalid
 * input, and a repeat of the stored six-digit color, make no call.
 */
export function writeTitleTextAnimationHighlightColor(
  controller: EditorController,
  clipId: string,
  color: string,
): void {
  const clip = titleClipOf(controller, clipId);
  if (!clip) return;
  const rgb = color.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(rgb)) return;
  const clips = controller.getClips();
  const targets = captionGroupTargets(clips, clipId);
  const byId = new Map(clips.map((candidate) => [candidate.id, candidate]));
  // Each clip keeps its own stored alpha byte; the no-op gate is per clip so
  // a group whose members all already show this color records nothing.
  const patchFor = (fields: TitleTextAnimationLike): { highlightColor: string } => {
    const stored = titleTextAnimationOf(fields).highlightColor;
    return { highlightColor: rgb + (stored !== undefined ? stored.slice(7, 9) : 'ff') };
  };
  if (targets.every((id) => {
    const target = byId.get(id);
    return target === undefined || !titleTextAnimationPatchChanges(target, patchFor(target));
  })) {
    return;
  }
  controller.applyClipProperties(targets, 'Title highlight color', (draft) => {
    if (draft.type !== 'title') return false;
    const patch = patchFor(draft);
    const changed = titleTextAnimationPatchChanges(draft, patch);
    if (changed) applyTitleTextAnimationPatch(draft, patch);
    return changed;
  });
}
