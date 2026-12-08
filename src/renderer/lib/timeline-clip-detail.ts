/**
 * Which per-clip detail elements are worth rendering at a given clip width
 * (#372 responsiveness remainder).
 *
 * A clip's rendered width is `durationFrames * viewport.pixelsPerFrame`, so at
 * the 0.5 px/frame minimum zoom even a 30-frame clip is 15 px wide. The clip
 * rectangle, selection ring, hit zones and playhead interaction must survive at
 * every width, but the text and overlays drawn inside it are clipped by the
 * body's `overflow-hidden` and still cost layout and paint for every clip on
 * every render. Each threshold here is either the gate the component already
 * used inline or a value derived from an existing constant:
 *
 * - `label` above 40 px: the 10 px `text-2xs` label (styles/index.css) sits in
 *   a box with 6 px of horizontal padding per side (`px-1.5`), leaving 28 px
 *   of text - about four glyphs.
 * - `timecode` above 80 px: the same font for the longer `frameToTimecode`
 *   string on the second line.
 * - `badges` from 16 px: a `text-[7px]` chip with 2 px padding, drawn 4 px in
 *   from the edge, needs about 12 px; 16 px is the existing narrow-clip
 *   precision floor from #488 (`MIN_PRECISION_CLIP_WIDTH`).
 * - `fades` from 16 px: the fade ramps are edge overlays drawn over the trim
 *   handle zone, so they use that same #488 floor - below it a ramp is a few
 *   dark pixels indistinguishable from the clip border.
 *
 * The two pre-existing gates stay strict (`>`) so no rendered pixel changes at
 * exactly 40 or 80 px; the new floor gates are inclusive, matching
 * `showsTrimHandles`.
 */

import { MIN_PRECISION_CLIP_WIDTH } from './timeline-clip-hit';

/** Width above which the first-line label text can show more than an ellipsis. */
export const MIN_LABEL_CLIP_WIDTH = 40;

/** Width above which the second-line duration timecode fits. */
export const MIN_TIMECODE_CLIP_WIDTH = 80;

/** Width from which an edit-state badge chip fits inside the clip body. */
export const MIN_BADGE_CLIP_WIDTH = MIN_PRECISION_CLIP_WIDTH;

/** Width from which a fade ramp reads as a ramp rather than a dark edge. */
export const MIN_FADE_CLIP_WIDTH = MIN_PRECISION_CLIP_WIDTH;

export interface ClipDetailVisibility {
  /** First-line label (clip name / title text). */
  label: boolean;
  /** Second-line duration timecode. */
  timecode: boolean;
  /** Speed / pan / color-grade badge row. */
  badges: boolean;
  /** Fade-in / fade-out ramp overlays. */
  fades: boolean;
}

/**
 * Purely width-driven: the same clip at the same zoom always reports the same
 * detail set, independent of selection, hover or playhead.
 */
export function visibleClipDetail(widthPx: number): ClipDetailVisibility {
  return {
    label: widthPx > MIN_LABEL_CLIP_WIDTH,
    timecode: widthPx > MIN_TIMECODE_CLIP_WIDTH,
    badges: widthPx >= MIN_BADGE_CLIP_WIDTH,
    fades: widthPx >= MIN_FADE_CLIP_WIDTH,
  };
}
