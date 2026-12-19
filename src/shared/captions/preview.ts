/**
 * Caption style preview placement (upstream PR #511).
 *
 * Upstream moved the caption preview out of the Captions tab and onto a
 * draggable overlay over the timeline viewer: one synthetic sample caption
 * ("Captions will look like this") rendered in the draft style at a
 * normalized center, draggable with center snapping, shown only while the
 * Captions tab publishes it, and turned off after a successful generate.
 * The placement math here is a translation of upstream's
 * CaptionPreviewPlacement (AppTheme.Caption.centerSnapValue /
 * centerSnapThreshold), including its two deliberate edges:
 *
 * - snapping is strict: a coordinate lands exactly on the center only when
 *   it is within 0.02 of it, and a non-finite coordinate reads as the center;
 * - there is no clamping: off-canvas placement is allowed (upstream's own
 *   tests place the center at 1.4 / -0.4), and an unusable drag size or
 *   translation leaves the center unchanged.
 *
 * The center is normalized canvas coordinates (0.5, 0.5 is the frame
 * center), matching upstream's CGPoint center. It is preview state only:
 * nothing here persists, mutates the timeline, or reaches the exporter.
 */

import {
  evenTitleWordTimings,
  sanitizeTitleTextAnimationHighlightColor,
  textAnimationClipEntry,
  titleTextAnimationRgbaCss,
  titleTextAnimationWordState,
  titleTypewriterVisibleText,
  type TitleTextAnimation,
  type TitleTextAnimationPreset,
  type TitleTextAnimationRgba,
} from '../editor/title';

export interface CaptionPreviewCenter {
  x: number;
  y: number;
}

export interface CaptionPreviewSize {
  width: number;
  height: number;
}

/** Sample text upstream renders in the overlay (its L10n preview string). */
export const CAPTION_PREVIEW_SAMPLE_TEXT = 'Captions will look like this';

/** Normalized coordinate both axes snap to (upstream centerSnapValue). */
export const CAPTION_PREVIEW_CENTER_SNAP = 0.5;

/** Snap distance around the center (upstream centerSnapThreshold). */
export const CAPTION_PREVIEW_CENTER_SNAP_THRESHOLD = 0.02;

/**
 * Upstream's default caption center: horizontally centered, near the bottom
 * (AppTheme.Caption.defaultCenterY). The Windows panel has no caption style
 * editor yet, so the overlay previews the default title style generation
 * actually writes (DEFAULT_TITLE_STYLE) at this default position.
 */
export const CAPTION_PREVIEW_DEFAULT_CENTER: CaptionPreviewCenter = { x: 0.5, y: 0.9 };

/**
 * Arrow-key step in normalized coordinates; Shift multiplies it by four.
 * The step is deliberately larger than the snap threshold: a 0.01 step from
 * the snapped center would land inside the threshold and snap straight back,
 * so repeated presses could never leave the center. At 0.025 one press
 * escapes the snap region, and presses that approach the center still land
 * within the threshold and snap onto it.
 */
export const CAPTION_PREVIEW_KEYBOARD_STEP = 0.025;

/** Snap one normalized coordinate to the center when within the threshold. */
export function snappedCaptionPreviewCoordinate(value: number): number {
  if (!Number.isFinite(value)) return CAPTION_PREVIEW_CENTER_SNAP;
  return Math.abs(value - CAPTION_PREVIEW_CENTER_SNAP) < CAPTION_PREVIEW_CENTER_SNAP_THRESHOLD
    ? CAPTION_PREVIEW_CENTER_SNAP
    : value;
}

/** Snap both axes of a center. */
export function snappedCaptionPreviewCenter(center: CaptionPreviewCenter): CaptionPreviewCenter {
  return {
    x: snappedCaptionPreviewCoordinate(center.x),
    y: snappedCaptionPreviewCoordinate(center.y),
  };
}

/**
 * The center after a drag: the start center plus the pointer translation
 * expressed in normalized canvas coordinates, snapped per axis. An
 * unusable size or translation (zero, negative, or non-finite) leaves the
 * start center untouched, exactly as upstream's movedCenter guards.
 */
export function movedCaptionPreviewCenter(
  from: CaptionPreviewCenter,
  translation: { width: number; height: number },
  size: CaptionPreviewSize,
): CaptionPreviewCenter {
  if (
    !Number.isFinite(size.width) || !Number.isFinite(size.height)
    || size.width <= 0 || size.height <= 0
    || !Number.isFinite(translation.width) || !Number.isFinite(translation.height)
  ) {
    return from;
  }
  return {
    x: snappedCaptionPreviewCoordinate(from.x + translation.width / size.width),
    y: snappedCaptionPreviewCoordinate(from.y + translation.height / size.height),
  };
}

/**
 * Pixel offset of a center from the frame center, for a layer that rasterizes
 * the caption centered and then shifts it into place (upstream's viewOffset).
 * Non-finite input reads as no offset.
 */
export function captionPreviewViewOffset(
  center: CaptionPreviewCenter,
  size: CaptionPreviewSize,
): { width: number; height: number } {
  if (
    !Number.isFinite(center.x) || !Number.isFinite(center.y)
    || !Number.isFinite(size.width) || !Number.isFinite(size.height)
  ) {
    return { width: 0, height: 0 };
  }
  return {
    width: (center.x - CAPTION_PREVIEW_CENTER_SNAP) * size.width,
    height: (center.y - CAPTION_PREVIEW_CENTER_SNAP) * size.height,
  };
}

/**
 * Move a center by a keyboard delta in normalized coordinates, snapped per
 * axis so arrowing toward the center lands on it (and shows its guide).
 */
export function nudgedCaptionPreviewCenter(
  center: CaptionPreviewCenter,
  delta: { x: number; y: number },
): CaptionPreviewCenter {
  return {
    x: snappedCaptionPreviewCoordinate(center.x + delta.x),
    y: snappedCaptionPreviewCoordinate(center.y + delta.y),
  };
}

/** Upstream CaptionPreviewRender.loopFrames for the non-entrance sample: 54. */
export const CAPTION_PREVIEW_LOOP_FRAMES = 54;
/** Upstream TextAnimation.perWordFrames default, which the sample uses. */
export const CAPTION_PREVIEW_PER_WORD_FRAMES = 6;

/** One sample token's evaluated state, as CSS-ready values. */
export interface CaptionPreviewWordState {
  text: string;
  opacity: number;
  /** Vertical offset as a fraction of the font size (positive = down). */
  dy: number;
  color: string;
  backgroundColor: string | null;
}

/**
 * The sample caption's state at one frame (upstream CaptionPreviewRender
 * feeding TextFrameRenderer the draft TextAnimation):
 *
 * - entrance presets (popIn/slideUp) drive the whole sample's opacity,
 *   scale and vertical offset;
 * - typewriter exposes the visible substring (with the evaluator's caret);
 * - per-word presets expose one state per token;
 * - off is the identity, so the static sample renders exactly as before.
 */
export interface CaptionPreviewFrameState {
  opacity: number;
  scale: number;
  dy: number;
  typewriterText: string | null;
  words: CaptionPreviewWordState[] | null;
}

const CAPTION_PREVIEW_IDENTITY_FRAME: CaptionPreviewFrameState = {
  opacity: 1,
  scale: 1,
  dy: 0,
  typewriterText: null,
  words: null,
};

const CAPTION_PREVIEW_BASE_COLOR: TitleTextAnimationRgba = { r: 1, g: 1, b: 1, a: 1 };

/**
 * Evaluate the sample at `frame` for a preset (null = off) and an optional
 * stored highlight. Frames wrap over the loop, so any integer is safe.
 */
export function captionPreviewFrameState(
  preset: TitleTextAnimationPreset | null,
  highlightColor: string | undefined,
  frame: number,
): CaptionPreviewFrameState {
  if (preset === null) return CAPTION_PREVIEW_IDENTITY_FRAME;
  const loop = CAPTION_PREVIEW_LOOP_FRAMES;
  const raw = Number.isFinite(frame) ? Math.trunc(frame) : 0;
  const rel = ((raw % loop) + loop) % loop;
  const anim: TitleTextAnimation = {
    preset,
    perWordFrames: CAPTION_PREVIEW_PER_WORD_FRAMES,
    highlightColor: sanitizeTitleTextAnimationHighlightColor(highlightColor),
  };
  switch (preset) {
    case 'popIn':
    case 'slideUp': {
      const entrance = textAnimationClipEntry(preset, CAPTION_PREVIEW_PER_WORD_FRAMES, rel);
      return { ...CAPTION_PREVIEW_IDENTITY_FRAME, ...entrance };
    }
    case 'typewriter':
      return {
        ...CAPTION_PREVIEW_IDENTITY_FRAME,
        typewriterText: titleTypewriterVisibleText(CAPTION_PREVIEW_SAMPLE_TEXT, loop, rel),
      };
    default: {
      const timings = evenTitleWordTimings(CAPTION_PREVIEW_SAMPLE_TEXT, loop);
      return {
        ...CAPTION_PREVIEW_IDENTITY_FRAME,
        words: timings.map((word, index) => {
          const state = titleTextAnimationWordState(
            anim,
            word,
            timings[index + 1] ?? null,
            rel,
            CAPTION_PREVIEW_BASE_COLOR,
          );
          return {
            text: word.text,
            opacity: state.opacity,
            dy: state.dy,
            color: titleTextAnimationRgbaCss(state.color),
            backgroundColor: state.bgColor ? titleTextAnimationRgbaCss(state.bgColor) : null,
          };
        }),
      };
    }
  }
}
