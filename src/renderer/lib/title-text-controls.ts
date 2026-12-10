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
 */

import type { EditorController } from '../../shared/editor/controller';
import {
  applyTitleFillMode,
  titleAlignOf,
  type TitleAlign,
  type TitleFontCase,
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
