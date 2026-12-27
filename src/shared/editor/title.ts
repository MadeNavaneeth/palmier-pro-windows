/**
 * Title clip text rules (roadmap R3 foundation).
 *
 * Titles are stored as plain strings on the clip and rendered twice -- once
 * by the renderer's canvas preview, once by FFmpeg's drawtext filter on
 * export. The two paths must agree, which is why sanitization lives here:
 *
 * - sanitizeTitleText strips control characters (newlines survive) and caps
 *   length, so a 10 MB paste can never reach either renderer;
 * - escapeDrawtext makes a sanitized string safe inside FFmpeg's drawtext
 *   filter, where ':' and "'" are argument/option delimiters, '%' expands
 *   expansion sequences, and '\\' starts escapes.
 */

import type { Clip, TitleTextAnimationPreset } from '../types/project';

export type { TitleTextAnimationPreset };
import { evaluateMotion, motionExpression } from '../media/motion';

export const TITLE_TEXT_MAX_LENGTH = 300;

/** Rendered size of title text, relative to project height (fractions). */
export interface TitleStyle {
  /** Font size as a fraction of the project height, e.g. 0.08 ≈ 86px @1080p. */
  sizeRatio: number;
  /** Hex color without alpha, e.g. '#ffffff'. */
  colorHex: string;
  /** Font family for the title. Default sans-serif. */
  fontFamily?: string;
  /** Bold text. Default false. */
  bold?: boolean;
  /** Horizontal alignment within the clip box. Default center. */
  align?: 'left' | 'center' | 'right';
  /** Background box color with alpha, e.g. '#00000080'. Undefined = none. */
  backgroundColor?: string;
  /** Background box padding in px at project resolution. Default 8. */
  backgroundPaddingPx?: number;
  /** Extra space between wrapped lines, in px at project resolution. */
  lineSpacingPx?: number;
  /** Case applied to the text before rendering. Default original. */
  fontCase?: 'original' | 'upper' | 'lower';
  /** Outline stroke width in px at project resolution. Default 0 = off. */
  strokeWidthPx?: number;
  /** Outline stroke color. */
  strokeColor?: string;
  /** Letter tracking in canvas points at the 1080p reference height (upstream #330). Default 0. */
  tracking?: number;
  /** Drop shadow on/off (upstream #330 shadow.enabled). Default false. */
  shadowEnabled?: boolean;
  /** Drop shadow color as #rrggbbaa. Default #00000099. */
  shadowColor?: string;
  /** Drop shadow X offset in canvas points at 1080p (upstream #330). Default 0. */
  shadowOffsetX?: number;
  /** Drop shadow Y offset in canvas points at 1080p (upstream #330). Default -2. */
  shadowOffsetY?: number;
  /** Drop shadow blur radius in canvas points at 1080p (upstream #330). Default 6. */
  shadowBlur?: number;
}

/** Padding around the text inside the background box, both render paths. */
export const TITLE_BACKGROUND_PADDING_DEFAULT = 8;

export type TitleFontCase = NonNullable<TitleStyle['fontCase']>;

/**
 * Apply the styled case to title text BEFORE it reaches either renderer.
 * Case is a string transform rather than a render feature so canvas and
 * drawtext consume byte-identical glyphs — the strongest form of the
 * two-paths-agree rule.
 */
export function applyTitleFontCase(text: string, mode?: TitleFontCase): string {
  if (mode === 'upper') return text.toUpperCase();
  if (mode === 'lower') return text.toLowerCase();
  return text;
}

export const DEFAULT_TITLE_STYLE: TitleStyle = {
  sizeRatio: 0.09,
  colorHex: '#ffffff',
};

/**
 * Build the FFmpeg drawtext style parameters from a clip's title fields.
 * Only non-default values are emitted so the filter string stays minimal.
 *
 * @param clip - A title-bearing clip with optional style fields.
 * @param _height - Project height in pixels, for font size scaling (currently unused).
 */
export function drawtextStyleParams(
  clip: { titleBold?: boolean; titleFontFamily?: string; titleBackgroundColor?: string; titleBackgroundPadding?: number; titleLineSpacing?: number; titleStrokeWidth?: number; titleStrokeColor?: string },
  _height: number,
): string {
  const parts: string[] = [];
  if (clip.titleBold) parts.push('bold=1');
  if (clip.titleFontFamily) {
    // Windows system fonts are addressed by name via fontconfig's fallback.
    const family = escapeDrawtext(clip.titleFontFamily);
    parts.push(`font='${family}'`);
  }
  if (clip.titleLineSpacing !== undefined && clip.titleLineSpacing > 0) {
    parts.push(`line_spacing=${Math.round(clip.titleLineSpacing)}`);
  }
  if (clip.titleBackgroundColor) {
    const bg = clip.titleBackgroundColor.replace('#', '0x');
    const pad = Math.round(
      clip.titleBackgroundPadding ?? TITLE_BACKGROUND_PADDING_DEFAULT,
    );
    parts.push(`box=1:boxcolor=${bg}:boxborderw=${pad}`);
  }
  if (clip.titleStrokeWidth && clip.titleStrokeWidth > 0 && clip.titleStrokeColor) {
    const sc = clip.titleStrokeColor.replace('#', '0x');
    parts.push(`borderw=${Math.round(clip.titleStrokeWidth)}:bordercolor=${sc}`);
  }
  return parts.length > 0 ? ':' + parts.join(':') : '';
}

/**
 * Alignment-relative title anchors (upstream #509, with the #507 fitted-box
 * agent contract). ONE semantics shared by every title renderer:
 *
 * - The stored clip box is the anchor box. Left-aligned text anchors at the
 *   box's left edge and grows rightward, center-aligned at the box centre,
 *   right-aligned at the box's right edge growing leftward; vertically the
 *   anchor is always the box centre. Canvas preview and the export bake
 *   draw with textAlign at that anchor point (the measured text width is
 *   applied by the renderer), and drawtext export emits the equivalent
 *   text_w-relative expression, so the three paths place glyphs identically.
 * - At the Agent boundary the anchor is normalized 0-1 (upstream's x/y):
 *   x is the anchor edge/centre above, y the vertical centre. Conversions
 *   keep the centre-based pixel box internally (upstream preserves
 *   centre-based transforms and converts only at the boundary too).
 * - Renderers measure and fit the text on every frame (canvas measureText /
 *   drawtext text_w), so there is no stored fitted size to refit: changing
 *   content or style changes the measured block, and the anchor edge stays
 *   put. Agents cannot set a raw box width/height (upstream #507): size is
 *   fitted, glyph stretching rides the style scales.
 */
export type TitleAlign = NonNullable<TitleStyle['align']>;

/** The clip's alignment, defaulting to center for unset/invalid values. */
export function titleAlignOf(clip: { titleAlign?: string }): TitleAlign {
  return clip.titleAlign === 'left' || clip.titleAlign === 'right' ? clip.titleAlign : 'center';
}

/** Horizontal anchor point in canvas pixels: box left edge, centre, or right edge per alignment. */
export function titleAnchorXPx(clip: { x: number; width: number; titleAlign?: string }): number {
  const align = titleAlignOf(clip);
  if (align === 'left') return clip.x;
  if (align === 'right') return clip.x + clip.width;
  return clip.x + clip.width / 2;
}

/** Normalized (0-1) anchor of a stored box: the x/y an agent reads back and writes. */
export function titleAnchorNormalized(
  clip: { x: number; y: number; width: number; height: number; titleAlign?: string },
  canvasW: number,
  canvasH: number,
): { x: number; y: number } {
  return {
    x: canvasW > 0 ? titleAnchorXPx(clip) / canvasW : 0,
    y: canvasH > 0 ? (clip.y + clip.height / 2) / canvasH : 0,
  };
}

/**
 * Box origin (pixels) that places a box of the given size so its anchor
 * lands on the normalized anchor point. Upstream's textCenterX inverse:
 * left adds width/2 to the anchor for the centre, right subtracts it.
 */
export function titleBoxOriginForAnchor(
  box: { width: number; height: number },
  anchor: { x: number; y: number },
  align: TitleAlign,
  canvasW: number,
  canvasH: number,
): { x: number; y: number } {
  const anchorPx = anchor.x * canvasW;
  const x = align === 'left'
    ? anchorPx
    : align === 'right'
      ? anchorPx - box.width
      : anchorPx - box.width / 2;
  return { x, y: anchor.y * canvasH - box.height / 2 };
}

/** Left edge (pixels) of a measured text block drawn at the anchor point. */
export function titleTextLeftPx(anchorXPx: number, align: TitleAlign, measuredWidthPx: number): number {
  if (align === 'left') return anchorXPx;
  if (align === 'right') return anchorXPx - measuredWidthPx;
  return anchorXPx - measuredWidthPx / 2;
}

function formatPxExpr(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/**
 * Drawtext position expressions for the shared anchor semantics: the same
 * anchor point the canvas renderer draws at, expressed with text_w/text_h
 * so FFmpeg applies the measured size identically.
 */
export function drawtextTitlePosition(
  clip: { x: number; y: number; width: number; height: number; titleAlign?: string },
  scaleX = 1,
  scaleY = 1,
): { xExpr: string; yExpr: string } {
  const align = titleAlignOf(clip);
  // Clip geometry lives in project pixels; an export at a different
  // output size must scale the anchor into output pixels (the old
  // canvas-relative expressions did this implicitly via w/h).
  const anchorX = titleAnchorXPx(clip) * scaleX;
  const xExpr = align === 'left'
    ? formatPxExpr(anchorX)
    : align === 'right'
      ? `${formatPxExpr(anchorX)}-text_w`
      : `${formatPxExpr(anchorX)}-text_w/2`;
  const centerY = (clip.y + clip.height / 2) * scaleY;
  return { xExpr, yExpr: `${formatPxExpr(centerY)}-text_h/2` };
}

/** Clean a raw user/agent string into storable title text, or null. */
export function sanitizeTitleText(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .split('\n')
    .map((line) =>
      [...line]
        .filter((ch) => {
          const code = ch.codePointAt(0) ?? 0;
          return code === 0x09 || code >= 0x20; // tabs survive, control chars go
        })
        .join(''),
    )
    .join('\n')
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length > TITLE_TEXT_MAX_LENGTH) return null;
  return cleaned;
}

/**
 * Escape text for FFmpeg drawtext. Preserve literal line feeds when
 * rendering title text; other callers retain their existing escaping.
 */
export function escapeDrawtext(
  text: string,
  { preserveLineBreaks = false }: { preserveLineBreaks?: boolean } = {},
): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');

  return preserveLineBreaks
    ? escaped
    : escaped.replace(/\n/g, '\\n');
}


/**
 * Perspective tilt corner projection for title layers (#519), a faithful
 * port of upstream TextTiltGeometry: X-then-Y tilt around a pivot with a
 * rect-independent focal length, in top-left canvas coordinates.
 */
export interface TiltCorner {
  x: number;
  y: number;
}

export interface TiltCorners {
  topLeft: TiltCorner;
  topRight: TiltCorner;
  bottomRight: TiltCorner;
  bottomLeft: TiltCorner;
}

export function titleTiltCorners(
  rect: { minX: number; minY: number; maxX: number; maxY: number },
  pivot: { x: number; y: number },
  rotationXDeg: number,
  rotationYDeg: number,
  canvasSize: { width: number; height: number },
): TiltCorners {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const sinX = Math.sin(rad(rotationXDeg));
  const cosX = Math.cos(rad(rotationXDeg));
  const sinY = Math.sin(rad(rotationYDeg));
  const cosY = Math.cos(rad(rotationYDeg));

  const canvasExtent = Math.max(canvasSize.width, canvasSize.height);
  if (!Number.isFinite(canvasExtent) || canvasExtent <= 0) {
    return {
      topLeft: { x: rect.minX, y: rect.minY },
      topRight: { x: rect.maxX, y: rect.minY },
      bottomRight: { x: rect.maxX, y: rect.maxY },
      bottomLeft: { x: rect.minX, y: rect.maxY },
    };
  }

  // Focal length is rect-independent so every surface shares one projection.
  const maxHalfWidth = Math.max(
    (canvasSize.width * 1) / 2,
    Math.abs(pivot.x),
    Math.abs(canvasSize.width - pivot.x),
  );
  const maxHalfHeight = Math.max(
    canvasSize.height / 2,
    Math.abs(pivot.y),
    Math.abs(canvasSize.height - pivot.y),
  );
  const maxDepth = maxHalfWidth * Math.abs(sinY) + maxHalfHeight * Math.abs(sinX * cosY);
  const focalLength = Math.max(canvasExtent * 2, maxDepth + canvasExtent / 4);

  const project = (px: number, py: number): TiltCorner => {
    const x = px - pivot.x;
    const y = -(py - pivot.y);
    const tiltedX = x * cosY + y * sinX * sinY;
    const tiltedY = y * cosX;
    const depth = -x * sinY + y * sinX * cosY;
    const scale = focalLength / (focalLength + depth);
    return {
      x: pivot.x + tiltedX * scale,
      y: pivot.y + -tiltedY * scale,
    };
  };

  return {
    topLeft: project(rect.minX, rect.minY),
    topRight: project(rect.maxX, rect.minY),
    bottomRight: project(rect.maxX, rect.maxY),
    bottomLeft: project(rect.minX, rect.maxY),
  };
}

/**
 * Point-in-quad containment for projected tilt corners (#519), a port of
 * upstream TextTiltCorners.contains: same-sign edge cross products, with
 * the boundary inclusive (a zero cross is neither positive nor negative).
 */
export function tiltCornersContainPoint(
  corners: TiltCorners,
  point: { x: number; y: number },
): boolean {
  const quad = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft];
  let hasPositive = false;
  let hasNegative = false;
  for (let index = 0; index < quad.length; index += 1) {
    const start = quad[index]!;
    const end = quad[(index + 1) % quad.length]!;
    const cross = (end.x - start.x) * (point.y - start.y)
      - (end.y - start.y) * (point.x - start.x);
    // Scale-aware tolerance: a point mathematically on an edge can land a
    // few ULPs outside it under projection (observed cross ~ -1.8e-15 for a
    // 1 degree tilt), which must not flip the inclusive boundary to a miss.
    const tolerance = 1e-9
      * Math.hypot(end.x - start.x, end.y - start.y)
      * Math.hypot(point.x - start.x, point.y - start.y);
    hasPositive = hasPositive || cross > tolerance;
    hasNegative = hasNegative || cross < -tolerance;
  }
  return !(hasPositive && hasNegative);
}

/** Whether a clip carries a non-zero perspective tilt on either axis (#519). */
export function isTitleTilted(clip: {
  titleTiltXDeg?: number;
  titleTiltYDeg?: number;
}): boolean {
  return (clip.titleTiltXDeg ?? 0) !== 0 || (clip.titleTiltYDeg ?? 0) !== 0;
}

/**
 * The projected corners of a title clip's own box (#519), expressed
 * through the renderer's own mapping so hit testing and the selection
 * outline land where the glyphs actually draw: the renderer projects
 * the FULL canvas about the box centre and strip-interpolates that quad
 * bilinearly (title-render.ts), so the box corners here are the same
 * bilinear patch sampled at the box's normalized canvas coordinates —
 * not a direct projection of the clip rect (the two disagree measurably
 * away from the pivot, e.g. a 60 degree Y tilt puts the test box's right
 * edge at x=228.5 rendered vs x=215.2 directly projected). Upstream hit
 * tests its fitted text rect directly because its renderer projects that
 * rect; Windows' renderer is bilinear over the canvas, so this is the
 * Windows-faithful equivalent. Untilted, the corners are the box itself.
 */
export function titleClipTiltCorners(
  clip: Pick<Clip, 'x' | 'y' | 'width' | 'height' | 'titleTiltXDeg' | 'titleTiltYDeg'>,
  canvasSize: { width: number; height: number },
): TiltCorners {
  const box = {
    minX: clip.x,
    minY: clip.y,
    maxX: clip.x + clip.width,
    maxY: clip.y + clip.height,
  };
  const pivot = { x: clip.x + clip.width / 2, y: clip.y + clip.height / 2 };
  const tiltX = clip.titleTiltXDeg ?? 0;
  const tiltY = clip.titleTiltYDeg ?? 0;
  if (!isTitleTilted(clip)) {
    return titleTiltCorners(box, pivot, tiltX, tiltY, canvasSize);
  }
  if (!(canvasSize.width > 0) || !(canvasSize.height > 0)) {
    return titleTiltCorners(box, pivot, tiltX, tiltY, canvasSize);
  }
  const full = titleTiltCorners(
    { minX: 0, minY: 0, maxX: canvasSize.width, maxY: canvasSize.height },
    pivot,
    tiltX,
    tiltY,
    canvasSize,
  );
  const at = (u: number, v: number): TiltCorner => {
    const topX = full.topLeft.x + (full.topRight.x - full.topLeft.x) * u;
    const topY = full.topLeft.y + (full.topRight.y - full.topLeft.y) * u;
    const bottomX = full.bottomLeft.x + (full.bottomRight.x - full.bottomLeft.x) * u;
    const bottomY = full.bottomLeft.y + (full.bottomRight.y - full.bottomLeft.y) * u;
    return {
      x: topX + (bottomX - topX) * v,
      y: topY + (bottomY - topY) * v,
    };
  };
  const u0 = clip.x / canvasSize.width;
  const u1 = (clip.x + clip.width) / canvasSize.width;
  const v0 = clip.y / canvasSize.height;
  const v1 = (clip.y + clip.height) / canvasSize.height;
  return {
    topLeft: at(u0, v0),
    topRight: at(u1, v0),
    bottomRight: at(u1, v1),
    bottomLeft: at(u0, v1),
  };
}

/**
 * Whether a canvas-space point lands on a title clip (#519). Untilted this
 * is plain inclusive box containment, identical to the pre-tilt behaviour;
 * tilted it is containment in the projected quad above. A tilted clip with
 * a degenerate box never hits (upstream's positive-size guard).
 */
export function pointInTitleClip(
  point: { x: number; y: number },
  clip: Pick<Clip, 'x' | 'y' | 'width' | 'height' | 'titleTiltXDeg' | 'titleTiltYDeg'>,
  canvasSize: { width: number; height: number },
): boolean {
  if (!isTitleTilted(clip)) {
    return point.x >= clip.x && point.x <= clip.x + clip.width
      && point.y >= clip.y && point.y <= clip.y + clip.height;
  }
  if (!(clip.width > 0 && clip.height > 0)) return false;
  return tiltCornersContainPoint(titleClipTiltCorners(clip, canvasSize), point);
}

// ─── Variable-font axes (upstream issue #50) ─────────────────────────────
// Original design: upstream has no variable-font implementation at b4b1333,
// so the axis set follows CSS `font-variation-settings` reality — the four
// registered axes every variable font may interpolate (wght/wdth/slnt/ital).
//
// The axes ride `fontVariationSettings` in the shared canvas title renderer
// (renderer/engine/title-render.ts), so preview and the export bake see
// identical pixels for free; a non-variable font ignores unknown axes
// harmlessly. FFmpeg drawtext cannot express axes, so a title with
// non-default axes takes the bake pipeline (see isAdvancedTitle); when its
// bake is missing, export degrades to solid drawtext with the axes dropped
// rather than failing.
//
// Like every other title field: sanitize on write, narrow on read, absent =
// default. Defaults are never stored — a default value sanitizes to
// undefined — so field presence alone means "non-default, bake me".

/** Weight axis, OpenType wght 1–1000. Default 400 (regular). */
export const TITLE_VARIATION_WGHT_MIN = 1;
export const TITLE_VARIATION_WGHT_MAX = 1000;
export const TITLE_VARIATION_WGHT_DEFAULT = 400;
/** Width axis, CSS font-stretch 50–200%. Default 100 (normal). */
export const TITLE_VARIATION_WDTH_MIN = 50;
export const TITLE_VARIATION_WDTH_MAX = 200;
export const TITLE_VARIATION_WDTH_DEFAULT = 100;
/** Slant axis, CSS oblique −90–90°. Default 0 (upright). */
export const TITLE_VARIATION_SLNT_MIN = -90;
export const TITLE_VARIATION_SLNT_MAX = 90;
export const TITLE_VARIATION_SLNT_DEFAULT = 0;
/** Italic axis, 0 (roman) to 1 (italic). Default 0. */
export const TITLE_VARIATION_ITAL_MIN = 0;
export const TITLE_VARIATION_ITAL_MAX = 1;
export const TITLE_VARIATION_ITAL_DEFAULT = 0;

/** Weight axis: finite, rounded to an int, in range; default/absent → undefined. */
export function sanitizeTitleVariationWght(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const value = Math.round(raw);
  if (value < TITLE_VARIATION_WGHT_MIN || value > TITLE_VARIATION_WGHT_MAX) return undefined;
  return value === TITLE_VARIATION_WGHT_DEFAULT ? undefined : value;
}

/** Width axis: finite, rounded to an int, in range; default/absent → undefined. */
export function sanitizeTitleVariationWdth(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const value = Math.round(raw);
  if (value < TITLE_VARIATION_WDTH_MIN || value > TITLE_VARIATION_WDTH_MAX) return undefined;
  return value === TITLE_VARIATION_WDTH_DEFAULT ? undefined : value;
}

/** Slant axis: finite, in range; default/absent → undefined. */
export function sanitizeTitleVariationSlnt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < TITLE_VARIATION_SLNT_MIN || raw > TITLE_VARIATION_SLNT_MAX) return undefined;
  return raw === TITLE_VARIATION_SLNT_DEFAULT ? undefined : raw;
}

/** Italic axis: finite, in range; default/absent → undefined. */
export function sanitizeTitleVariationItal(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < TITLE_VARIATION_ITAL_MIN || raw > TITLE_VARIATION_ITAL_MAX) return undefined;
  return raw === TITLE_VARIATION_ITAL_DEFAULT ? undefined : raw;
}

interface TitleVariationLike {
  type?: unknown;
  titleVariationWght?: unknown;
  titleVariationWdth?: unknown;
  titleVariationSlnt?: unknown;
  titleVariationItal?: unknown;
}

/** True when any axis is present and non-default — the bake-routing condition. */
export function hasTitleVariations(clip: TitleVariationLike): boolean {
  return sanitizeTitleVariationWght(clip.titleVariationWght) !== undefined
    || sanitizeTitleVariationWdth(clip.titleVariationWdth) !== undefined
    || sanitizeTitleVariationSlnt(clip.titleVariationSlnt) !== undefined
    || sanitizeTitleVariationItal(clip.titleVariationItal) !== undefined;
}

/**
 * Build the CSS `font-variation-settings` value for a clip (`'"wght" 700,
 * "wdth" 75'`), or '' when no axis is non-default. Only sanitized values
 * are emitted, so preview and bake agree by construction.
 */
export function titleVariationSettings(clip: TitleVariationLike): string {
  const parts: string[] = [];
  const wght = sanitizeTitleVariationWght(clip.titleVariationWght);
  if (wght !== undefined) parts.push(`"wght" ${wght}`);
  const wdth = sanitizeTitleVariationWdth(clip.titleVariationWdth);
  if (wdth !== undefined) parts.push(`"wdth" ${wdth}`);
  const slnt = sanitizeTitleVariationSlnt(clip.titleVariationSlnt);
  if (slnt !== undefined) parts.push(`"slnt" ${slnt}`);
  const ital = sanitizeTitleVariationItal(clip.titleVariationItal);
  if (ital !== undefined) parts.push(`"ital" ${ital}`);
  return parts.join(', ');
}

/**
 * Narrow a stored clip's variation axes on read: hostile, hand-edited, or
 * default-valued entries degrade to absent (the renderers fall back to the
 * font's default axis), and a non-title clip passes through untouched.
 * Returns the input when clean.
 */
export function narrowTitleVariationClip<T extends TitleVariationLike>(clip: T): T {
  if (clip.type !== 'title') return clip;
  let next: TitleVariationLike | null = null;
  const drop = (
    key: 'titleVariationWght' | 'titleVariationWdth' | 'titleVariationSlnt' | 'titleVariationItal',
  ): void => {
    if (!next) next = { ...clip };
    delete next[key];
  };
  if (
    clip.titleVariationWght !== undefined
    && sanitizeTitleVariationWght(clip.titleVariationWght) === undefined
  ) {
    drop('titleVariationWght');
  }
  if (
    clip.titleVariationWdth !== undefined
    && sanitizeTitleVariationWdth(clip.titleVariationWdth) === undefined
  ) {
    drop('titleVariationWdth');
  }
  if (
    clip.titleVariationSlnt !== undefined
    && sanitizeTitleVariationSlnt(clip.titleVariationSlnt) === undefined
  ) {
    drop('titleVariationSlnt');
  }
  if (
    clip.titleVariationItal !== undefined
    && sanitizeTitleVariationItal(clip.titleVariationItal) === undefined
  ) {
    drop('titleVariationItal');
  }
  return (next ?? clip) as T;
}

// ─── Letter tracking + drop shadow (upstream PR #330) ──────────────────────
// Upstream TextStyle.tracking (canvas points, agent range -20..100) and
// TextStyle.Shadow (enabled=false, color black at alpha 0.6, offsetX 0,
// offsetY -2, blur 6, all canvas points scaled by height/1080 at render).
// Windows stores them as flat clip fields like every other title field;
// absent = the upstream default, and defaults are never stored, so a legacy
// project renders byte-identically. Renderers resolve through the helpers
// below, so hostile or hand-edited values degrade to the defaults instead
// of throwing. drawtext has no letter-spacing and no shadow-blur parameter,
// so tracking/shadow titles take the bake pipeline (isAdvancedTitle); the
// shared drawTitle carries both into preview and bake pixels.

/** Tracking range in canvas points at the 1080p reference height (#330). */
export const TITLE_TRACKING_MIN = -20;
export const TITLE_TRACKING_MAX = 100;
export const TITLE_TRACKING_DEFAULT = 0;
/** Shadow offset range in canvas points at 1080p (#330). */
export const TITLE_SHADOW_OFFSET_MIN = -200;
export const TITLE_SHADOW_OFFSET_MAX = 200;
/** Shadow blur range in canvas points at 1080p (#330). */
export const TITLE_SHADOW_BLUR_MIN = 0;
export const TITLE_SHADOW_BLUR_MAX = 100;
/** Upstream Shadow defaults (TextStyle.Shadow): black 60%, (0,-2), blur 6. */
export const TITLE_SHADOW_DEFAULT_COLOR = '#00000099';
export const TITLE_SHADOW_DEFAULT_OFFSET_X = 0;
export const TITLE_SHADOW_DEFAULT_OFFSET_Y = -2;
export const TITLE_SHADOW_DEFAULT_BLUR = 6;

export interface TitleShadow {
  enabled: boolean;
  /** Shadow color as #rrggbbaa. */
  color: string;
  /** Canvas points at the 1080p reference height; renderers scale. */
  offsetX: number;
  offsetY: number;
  blur: number;
}

export const TITLE_SHADOW_DEFAULT: TitleShadow = {
  enabled: false,
  color: TITLE_SHADOW_DEFAULT_COLOR,
  offsetX: TITLE_SHADOW_DEFAULT_OFFSET_X,
  offsetY: TITLE_SHADOW_DEFAULT_OFFSET_Y,
  blur: TITLE_SHADOW_DEFAULT_BLUR,
};

/** Tracking: finite, in range; default/absent → undefined. */
export function sanitizeTitleTracking(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < TITLE_TRACKING_MIN || raw > TITLE_TRACKING_MAX) return undefined;
  return raw === TITLE_TRACKING_DEFAULT ? undefined : raw;
}

/** Shadow X offset: finite, in range; default/absent → undefined. */
export function sanitizeTitleShadowOffsetX(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < TITLE_SHADOW_OFFSET_MIN || raw > TITLE_SHADOW_OFFSET_MAX) return undefined;
  return raw === TITLE_SHADOW_DEFAULT_OFFSET_X ? undefined : raw;
}

/** Shadow Y offset: finite, in range; default/absent → undefined. */
export function sanitizeTitleShadowOffsetY(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < TITLE_SHADOW_OFFSET_MIN || raw > TITLE_SHADOW_OFFSET_MAX) return undefined;
  return raw === TITLE_SHADOW_DEFAULT_OFFSET_Y ? undefined : raw;
}

/** Shadow blur: finite, in range; default/absent → undefined. */
export function sanitizeTitleShadowBlur(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  if (raw < TITLE_SHADOW_BLUR_MIN || raw > TITLE_SHADOW_BLUR_MAX) return undefined;
  return raw === TITLE_SHADOW_DEFAULT_BLUR ? undefined : raw;
}

/**
 * Shadow color: accepts #rrggbb or #rrggbbaa, canonicalizes to lowercase
 * #rrggbbaa (a six-digit value takes the default 60% alpha); the canonical
 * default itself maps to undefined so defaults are never stored.
 */
export function sanitizeTitleShadowColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(raw.trim());
  if (!match) return undefined;
  const canonical = `#${match[1]!.toLowerCase()}${(match[2] ?? '99').toLowerCase()}`;
  return canonical === TITLE_SHADOW_DEFAULT_COLOR ? undefined : canonical;
}

export interface TitleTrackingShadowLike {
  titleTracking?: unknown;
  titleShadowEnabled?: unknown;
  titleShadowColor?: unknown;
  titleShadowOffsetX?: unknown;
  titleShadowOffsetY?: unknown;
  titleShadowBlur?: unknown;
}

/** The clip's tracking in canvas points, defaulting to 0. */
export function titleTrackingOf(clip: TitleTrackingShadowLike): number {
  return sanitizeTitleTracking(clip.titleTracking) ?? TITLE_TRACKING_DEFAULT;
}

/** The clip's resolved shadow: stored subfields over the upstream defaults. */
export function titleShadowOf(clip: TitleTrackingShadowLike): TitleShadow {
  return {
    enabled: clip.titleShadowEnabled === true,
    color: sanitizeTitleShadowColor(clip.titleShadowColor) ?? TITLE_SHADOW_DEFAULT_COLOR,
    offsetX: sanitizeTitleShadowOffsetX(clip.titleShadowOffsetX) ?? TITLE_SHADOW_DEFAULT_OFFSET_X,
    offsetY: sanitizeTitleShadowOffsetY(clip.titleShadowOffsetY) ?? TITLE_SHADOW_DEFAULT_OFFSET_Y,
    blur: sanitizeTitleShadowBlur(clip.titleShadowBlur) ?? TITLE_SHADOW_DEFAULT_BLUR,
  };
}

/** True when the clip carries drop shadow (upstream #330). */
export function hasTitleShadow(clip: TitleTrackingShadowLike): boolean {
  return clip.titleShadowEnabled === true;
}

/** Mutable clip shadow fields, as written by applyTitleShadowPatch. */
export interface TitleShadowFields {
  titleShadowEnabled?: boolean;
  titleShadowColor?: string;
  titleShadowOffsetX?: number;
  titleShadowOffsetY?: number;
  titleShadowBlur?: number;
}

/** Partial shadow patch (upstream #330 agent shape, flattened). */
export interface TitleShadowPatchFields {
  enabled?: boolean;
  /** #rrggbb (preserves current opacity) or #rrggbbaa. */
  color?: string;
  /** 0..1; applied after color, so it wins over a color alpha. */
  opacity?: number;
  offsetX?: number;
  offsetY?: number;
  blur?: number;
}

function storeTitleShadowColor(draft: TitleShadowFields, canonical: string | undefined): void {
  if (canonical === undefined) delete draft.titleShadowColor;
  else draft.titleShadowColor = canonical;
}

/**
 * Apply a partial shadow patch to a clip draft (one undoable operation in
 * the caller). Upstream #330 semantics: a six-digit color preserves the
 * current opacity, an eight-digit color replaces it, and a separate
 * opacity overrides either. Subfield sanitizers map defaults/invalid to
 * absent, so storing a default clears the field.
 */
export function applyTitleShadowPatch(draft: TitleShadowFields, patch: TitleShadowPatchFields): void {
  if (patch.enabled !== undefined) {
    if (patch.enabled) draft.titleShadowEnabled = true;
    else delete draft.titleShadowEnabled;
  }
  if (patch.color !== undefined) {
    const current = sanitizeTitleShadowColor(draft.titleShadowColor) ?? TITLE_SHADOW_DEFAULT_COLOR;
    const match = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(patch.color.trim());
    if (match) {
      const digits = `${match[1]!.toLowerCase()}${(match[2] ?? current.slice(7)).toLowerCase()}`;
      storeTitleShadowColor(draft, sanitizeTitleShadowColor(`#${digits}`));
    }
  }
  if (patch.opacity !== undefined && Number.isFinite(patch.opacity) && patch.opacity >= 0 && patch.opacity <= 1) {
    const current = sanitizeTitleShadowColor(draft.titleShadowColor) ?? TITLE_SHADOW_DEFAULT_COLOR;
    const alpha = Math.round(patch.opacity * 255).toString(16).padStart(2, '0');
    storeTitleShadowColor(draft, sanitizeTitleShadowColor(`${current.slice(0, 7)}${alpha}`));
  }
  if (patch.offsetX !== undefined) {
    const clean = sanitizeTitleShadowOffsetX(patch.offsetX);
    if (clean === undefined) delete draft.titleShadowOffsetX;
    else draft.titleShadowOffsetX = clean;
  }
  if (patch.offsetY !== undefined) {
    const clean = sanitizeTitleShadowOffsetY(patch.offsetY);
    if (clean === undefined) delete draft.titleShadowOffsetY;
    else draft.titleShadowOffsetY = clean;
  }
  if (patch.blur !== undefined) {
    const clean = sanitizeTitleShadowBlur(patch.blur);
    if (clean === undefined) delete draft.titleShadowBlur;
    else draft.titleShadowBlur = clean;
  }
}

/**
 * Narrow a stored clip's tracking + shadow fields on read: hostile,
 * hand-edited, or default-valued entries degrade to absent (the renderers
 * fall back to the upstream defaults), and a non-title clip passes through
 * untouched. Returns the input when clean.
 */
export function narrowTitleTrackingShadowClip<T extends TitleTrackingShadowLike & { type?: unknown }>(clip: T): T {
  if (clip.type !== 'title') return clip;
  let next: TitleTrackingShadowLike & { type?: unknown } | null = null;
  const drop = (key: keyof TitleTrackingShadowLike): void => {
    if (!next) next = { ...clip };
    delete next[key];
  };
  if (clip.titleTracking !== undefined && sanitizeTitleTracking(clip.titleTracking) === undefined) {
    drop('titleTracking');
  }
  if (clip.titleShadowEnabled !== undefined && clip.titleShadowEnabled !== true) {
    drop('titleShadowEnabled');
  }
  if (clip.titleShadowColor !== undefined && sanitizeTitleShadowColor(clip.titleShadowColor) === undefined) {
    drop('titleShadowColor');
  }
  if (clip.titleShadowOffsetX !== undefined && sanitizeTitleShadowOffsetX(clip.titleShadowOffsetX) === undefined) {
    drop('titleShadowOffsetX');
  }
  if (clip.titleShadowOffsetY !== undefined && sanitizeTitleShadowOffsetY(clip.titleShadowOffsetY) === undefined) {
    drop('titleShadowOffsetY');
  }
  if (clip.titleShadowBlur !== undefined && sanitizeTitleShadowBlur(clip.titleShadowBlur) === undefined) {
    drop('titleShadowBlur');
  }
  return (next ?? clip) as T;
}

/**
 * Text animation presets (upstream TextAnimation at 2a5a3f7, PR #524):
 * whole-clip entrances popIn/slideUp, typewriter, and per-word
 * wordReveal/wordSlide/highlightPop/highlightBlock, evaluated per frame
 * by TextAnimator/TextFrameRenderer and stored as
 * TextAnimation{preset, perWordFrames = 6, highlight} plus per-clip
 * wordTimings. Windows stores the flattened clip fields
 * textAnimationPreset / textAnimationPerWordFrames /
 * textAnimationHighlightColor (absent = off, so legacy titles render
 * byte-identically) and evaluates the same pure state functions in the
 * shared drawTitle for preview and bake-init. Word timings are not
 * stored yet, so token timings use upstream's even-split fallback
 * (tokenTimings with no words); planner timings are a later slice.
 * Export plays presets from the delivery panel by segment bake:
 * one PNG per maximal constant-state segment (see
 * titleTextAnimationExportSegments below), drawn with the same
 * drawTitle at the segment sample frame and composited through
 * FFmpeg overlay enable windows. The single static bake and FCPXML
 * still cannot animate, so routes without segment bakes report the
 * preset as unsupported instead of silently flattening it, and
 * presets alone stay out of isAdvancedTitle (the static bake gate).
 */
/** Upstream TextAnimation.Preset.perLine (whole-clip / per-line presets). */
export const TITLE_TEXT_ANIMATION_PER_LINE_PRESETS = [
  'popIn', 'slideUp', 'typewriter',
] as const satisfies readonly TitleTextAnimationPreset[];

/** Upstream TextAnimation.Preset.perWord. */
export const TITLE_TEXT_ANIMATION_PER_WORD_PRESETS = [
  'wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock',
] as const satisfies readonly TitleTextAnimationPreset[];

export const TITLE_TEXT_ANIMATION_PRESETS = [
  ...TITLE_TEXT_ANIMATION_PER_LINE_PRESETS,
  ...TITLE_TEXT_ANIMATION_PER_WORD_PRESETS,
] as const satisfies readonly TitleTextAnimationPreset[];

/** Upstream TextAnimation.Preset.usesHighlight (all per-word presets). */
export function titleTextAnimationUsesHighlight(
  preset: TitleTextAnimationPreset | null | undefined,
): boolean {
  return preset !== null && preset !== undefined
    && (TITLE_TEXT_ANIMATION_PER_WORD_PRESETS as readonly string[]).includes(preset);
}

/** A title animation choice including the Agent's 'off' (no stored preset). */
export type TitleTextAnimationChoice = 'off' | TitleTextAnimationPreset;

/**
 * A chosen preset plus an optional highlight, as the generation surfaces pass
 * it into placement: the preset is stored on every created clip and the
 * highlight only when it survives canonicalization.
 */
export interface TitleTextAnimationSelection {
  preset: TitleTextAnimationPreset;
  highlightColor?: string;
}

/** Upstream TextAnimation.perWordFrames default. */
export const TITLE_TEXT_ANIMATION_PER_WORD_FRAMES_DEFAULT = 6;
/** Upstream TextAnimation.defaultHighlight (1, 0.85, 0, 1) as #rrggbbaa. */
export const TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT = '#ffd900ff';

export function sanitizeTitleTextAnimationPreset(raw: unknown): TitleTextAnimationPreset | undefined {
  if (typeof raw !== 'string') return undefined;
  return (TITLE_TEXT_ANIMATION_PRESETS as readonly string[]).includes(raw)
    ? raw as TitleTextAnimationPreset
    : undefined;
}

/** Per-word frames: a positive integer; the upstream default 6 is never stored. */
export function sanitizeTitleTextAnimationPerWordFrames(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    return undefined;
  }
  return raw === TITLE_TEXT_ANIMATION_PER_WORD_FRAMES_DEFAULT ? undefined : raw;
}

/**
 * Highlight color: accepts #rgb/#rrggbb/#rrggbbaa and canonicalizes to
 * lowercase #rrggbbaa (alpha ff when omitted, upstream RGBA(hex:)
 * semantics). Unlike the shadow color, the upstream default highlight
 * is NOT dropped: an explicitly stored highlight tints wordReveal /
 * wordSlide active words, while absent means no tint there, so the two
 * differ and both round-trip.
 */
export function sanitizeTitleTextAnimationHighlightColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(raw.trim());
  if (!match) return undefined;
  const digits = match[1]!;
  if (digits.length === 3) {
    return '#' + [...digits].map((d) => d + d).join('').toLowerCase() + 'ff';
  }
  return '#' + digits.toLowerCase() + (digits.length === 6 ? 'ff' : '');
}

export interface TitleTextAnimationLike {
  textAnimationPreset?: unknown;
  textAnimationPerWordFrames?: unknown;
  textAnimationHighlightColor?: unknown;
}

export interface TitleTextAnimation {
  preset: TitleTextAnimationPreset | null;
  perWordFrames: number;
  highlightColor: string | undefined;
}

/** The clip's resolved text animation over the upstream defaults. */
export function titleTextAnimationOf(clip: TitleTextAnimationLike): TitleTextAnimation {
  return {
    preset: sanitizeTitleTextAnimationPreset(clip.textAnimationPreset) ?? null,
    perWordFrames: sanitizeTitleTextAnimationPerWordFrames(clip.textAnimationPerWordFrames)
      ?? TITLE_TEXT_ANIMATION_PER_WORD_FRAMES_DEFAULT,
    highlightColor: sanitizeTitleTextAnimationHighlightColor(clip.textAnimationHighlightColor),
  };
}

/** True when the clip carries an active text animation preset. */
export function hasTitleTextAnimation(clip: TitleTextAnimationLike): boolean {
  return sanitizeTitleTextAnimationPreset(clip.textAnimationPreset) !== undefined;
}

/** Mutable clip text-animation fields, as written by the agent patch below. */
export interface TitleTextAnimationFields {
  textAnimationPreset?: TitleTextAnimationPreset;
  textAnimationPerWordFrames?: number;
  textAnimationHighlightColor?: string;
}

/**
 * Apply the upstream agent animation patch (ToolExecutor+Texts
 * parseTextAnimation / update_text semantics): animation 'off' clears
 * the whole animation, a preset replaces only the preset (highlight and
 * perWordFrames are preserved unless highlightColor is given), and a
 * highlightColor on its own sets the highlight on the existing (or a
 * not-yet-active) animation without touching the preset.
 */
export function applyTitleTextAnimationPatch(
  draft: TitleTextAnimationFields,
  patch: { animation?: TitleTextAnimationChoice; highlightColor?: string },
): void {
  if (patch.animation !== undefined) {
    if (patch.animation === 'off') {
      delete draft.textAnimationPreset;
      delete draft.textAnimationPerWordFrames;
      delete draft.textAnimationHighlightColor;
      return;
    }
    draft.textAnimationPreset = patch.animation;
  }
  if (patch.highlightColor !== undefined) {
    const clean = sanitizeTitleTextAnimationHighlightColor(patch.highlightColor);
    if (clean === undefined) delete draft.textAnimationHighlightColor;
    else draft.textAnimationHighlightColor = clean;
  }
}

/**
 * Dry-run the patch on a copy and report whether it changed anything: the
 * no-op gate for Inspector writes, which must not record a history entry
 * when the clip already carries the requested state.
 */
export function titleTextAnimationPatchChanges(
  fields: TitleTextAnimationFields,
  patch: { animation?: TitleTextAnimationChoice; highlightColor?: string },
): boolean {
  const draft = { ...fields };
  applyTitleTextAnimationPatch(draft, patch);
  return draft.textAnimationPreset !== fields.textAnimationPreset
    || draft.textAnimationPerWordFrames !== fields.textAnimationPerWordFrames
    || draft.textAnimationHighlightColor !== fields.textAnimationHighlightColor;
}

/**
 * Narrow a stored clip's text-animation fields on read: unknown presets,
 * non-positive/non-integer frame counts, malformed highlight colors,
 * and the default frame count degrade to absent. A highlight stored
 * without a preset is kept (upstream stores TextAnimation(preset:
 * .none, highlight:) the same way). Non-title clips pass through.
 */
export function narrowTitleTextAnimationClip<T extends TitleTextAnimationLike & { type?: unknown }>(clip: T): T {
  if (clip.type !== 'title') return clip;
  let next: (TitleTextAnimationLike & { type?: unknown }) | null = null;
  const drop = (key: keyof TitleTextAnimationLike): void => {
    if (!next) next = { ...clip };
    delete next[key];
  };
  if (clip.textAnimationPreset !== undefined
    && sanitizeTitleTextAnimationPreset(clip.textAnimationPreset) === undefined) {
    drop('textAnimationPreset');
  }
  if (clip.textAnimationPerWordFrames !== undefined
    && sanitizeTitleTextAnimationPerWordFrames(clip.textAnimationPerWordFrames) === undefined) {
    drop('textAnimationPerWordFrames');
  }
  if (clip.textAnimationHighlightColor !== undefined
    && sanitizeTitleTextAnimationHighlightColor(clip.textAnimationHighlightColor) === undefined) {
    drop('textAnimationHighlightColor');
  }
  return (next ?? clip) as T;
}

// --- Text animation evaluator (upstream TextAnimator, pure) ---

export interface TitleTextAnimationRgba { r: number; g: number; b: number; a: number }

/** Upstream TextAnimation.defaultHighlight as an RGBA value. */
export const TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT_RGBA: TitleTextAnimationRgba = { r: 1, g: 0.85, b: 0, a: 1 };

export function parseTitleTextAnimationColor(raw: string | undefined): TitleTextAnimationRgba | undefined {
  if (raw === undefined) return undefined;
  const canonical = sanitizeTitleTextAnimationHighlightColor(raw);
  if (canonical === undefined) return undefined;
  const byte = (start: number): number => Number.parseInt(canonical.slice(start, start + 2), 16) / 255;
  return { r: byte(1), g: byte(3), b: byte(5), a: byte(7) };
}

export function titleTextAnimationRgbaCss(color: TitleTextAnimationRgba): string {
  const channel = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  const alpha = Math.min(1, Math.max(0, color.a));
  return 'rgba(' + channel(color.r) + ',' + channel(color.g) + ',' + channel(color.b) + ',' + Number(alpha.toFixed(4)) + ')';
}

function titleAnimationSmoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function titleAnimationLinear(rel: number, start: number, dur: number): number {
  if (rel <= start) return 0;
  if (rel >= start + dur) return 1;
  return (rel - start) / dur;
}

function titleAnimationProgress(rel: number, start: number, dur: number): number {
  return titleAnimationSmoothstep(titleAnimationLinear(rel, start, dur));
}

export interface TitleTextAnimationClipState {
  opacity: number;
  scale: number;
  /** Vertical offset as a fraction of render height (positive = down). */
  dy: number;
}

/**
 * Whole-clip entrance state (upstream TextAnimator.clipEntry).
 * Non-entrance presets return identity; at/after the ramp the state is
 * exactly identity, so settled titles render as before.
 */
export function textAnimationClipEntry(
  preset: TitleTextAnimationPreset | null,
  perWordFrames: number,
  rel: number,
): TitleTextAnimationClipState {
  const dur = Math.max(1, Math.trunc(perWordFrames) || 1);
  const t = titleAnimationProgress(rel, 0, dur);
  switch (preset) {
    case 'popIn':
      return { opacity: t, scale: 0.6 + 0.4 * t, dy: 0 };
    case 'slideUp':
      return { opacity: t, scale: 1, dy: 0.05 * (1 - t) };
    default:
      return { opacity: 1, scale: 1, dy: 0 };
  }
}

export interface TitleWordTiming { text: string; startFrame: number; endFrame: number }

export interface TitleWordToken { text: string; start: number; end: number }

/**
 * Whitespace tokens with JS (UTF-16) offsets, upstream words(in:)
 * semantics: runs of non-whitespace, punctuation stays attached.
 */
export function titleWordTokens(text: string): TitleWordToken[] {
  const tokens: TitleWordToken[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (i >= text.length) break;
    const start = i;
    while (i < text.length && !/\s/.test(text[i]!)) i += 1;
    tokens.push({ text: text.slice(start, i), start, end: i });
  }
  return tokens;
}

/**
 * Upstream evenTokenTimings: the clip duration split evenly (integer
 * division) across tokens — the fallback tokenTimings uses when no
 * word timings are stored.
 */
export function evenTitleWordTimings(text: string, durationFrames: number): TitleWordTiming[] {
  const tokens = titleWordTokens(text);
  const duration = Math.max(0, Math.trunc(durationFrames) || 0);
  const n = Math.max(1, tokens.length);
  return tokens.map((token, index) => ({
    text: token.text,
    startFrame: Math.trunc(duration * index / n),
    endFrame: Math.trunc(duration * (index + 1) / n),
  }));
}

function titleAnimationRampDuration(word: TitleWordTiming, maximum: number): number | null {
  const span = word.endFrame - word.startFrame;
  if (!(span > 1)) return null;
  return Math.min(Math.max(1, maximum), Math.max(1, Math.trunc(span / 2)));
}

function titleAnimationActiveRamp(rel: number, word: TitleWordTiming, ramp: number): number {
  if (rel < word.startFrame || rel >= word.endFrame) return 0;
  const r = titleAnimationRampDuration(word, ramp);
  if (r === null) return 1;
  const rampIn = titleAnimationSmoothstep(Math.min(1, (rel - word.startFrame) / r));
  const rampOut = titleAnimationSmoothstep(Math.min(1, (word.endFrame - rel) / r));
  return Math.min(rampIn, rampOut);
}

function titleAnimationHeldHighlight(
  rel: number,
  word: TitleWordTiming,
  nextWord: TitleWordTiming | null,
  ramp: number,
): number {
  if (rel < word.startFrame) return 0;
  const inDuration = titleAnimationRampDuration(word, ramp);
  const rampIn = inDuration === null
    ? 1
    : titleAnimationSmoothstep(Math.min(1, (rel - word.startFrame) / inDuration));
  if (nextWord === null || rel < nextWord.startFrame) return rampIn;
  const outDuration = titleAnimationRampDuration(nextWord, ramp);
  if (outDuration === null) return 0;
  const rampOut = titleAnimationSmoothstep(1 - Math.min(1, (rel - nextWord.startFrame) / outDuration));
  return Math.min(rampIn, rampOut);
}

function titleAnimationLerp(
  a: TitleTextAnimationRgba,
  b: TitleTextAnimationRgba,
  t: number,
): TitleTextAnimationRgba {
  const clamped = Math.min(1, Math.max(0, t));
  return {
    r: a.r + (b.r - a.r) * clamped,
    g: a.g + (b.g - a.g) * clamped,
    b: a.b + (b.b - a.b) * clamped,
    a: a.a + (b.a - a.a) * clamped,
  };
}

export interface TitleTextAnimationWordState {
  opacity: number;
  scale: number;
  /** Vertical offset as a fraction of font size (positive = down). */
  dy: number;
  color: TitleTextAnimationRgba;
  bgColor: TitleTextAnimationRgba | null;
}

/** Per-word state (upstream TextAnimator.wordState); base is the static text color. */
export function titleTextAnimationWordState(
  anim: TitleTextAnimation,
  word: TitleWordTiming,
  nextWord: TitleWordTiming | null,
  rel: number,
  base: TitleTextAnimationRgba,
): TitleTextAnimationWordState {
  const storedHighlight = parseTitleTextAnimationColor(anim.highlightColor);
  const highlight = storedHighlight ?? TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT_RGBA;
  const hand = Math.max(1, Math.trunc(anim.perWordFrames) || 1);
  const identity: TitleTextAnimationWordState = { opacity: 1, scale: 1, dy: 0, color: base, bgColor: null };
  const activeOn = storedHighlight === undefined
    ? 0
    : titleAnimationActiveRamp(rel, word, hand);
  switch (anim.preset) {
    case 'wordReveal': {
      const t = titleAnimationProgress(rel, word.startFrame, hand);
      return { ...identity, opacity: t, color: titleAnimationLerp(base, storedHighlight ?? base, activeOn) };
    }
    case 'wordSlide': {
      const t = titleAnimationProgress(rel, word.startFrame, hand);
      return {
        ...identity, opacity: t, dy: 0.5 * (1 - t),
        color: titleAnimationLerp(base, storedHighlight ?? base, activeOn),
      };
    }
    case 'highlightPop': {
      const on = titleAnimationHeldHighlight(rel, word, nextWord, Math.min(hand, 4));
      return { ...identity, color: titleAnimationLerp(base, highlight, on) };
    }
    case 'highlightBlock': {
      const on = titleAnimationHeldHighlight(rel, word, nextWord, Math.min(hand, 4));
      return { ...identity, bgColor: { ...highlight, a: highlight.a * on } };
    }
    default:
      return identity;
  }
}

let titleGraphemeSegmenter: Intl.Segmenter | undefined;

/**
 * Grapheme clusters of a token (Intl.Segmenter, code-point fallback).
 * Typewriter reveal counts graphemes, never UTF-16 code units, so a
 * mid-token cut can never split a surrogate pair or combining sequence
 * and leave a lone surrogate in the drawn substring.
 */
function titleGraphemes(text: string): string[] {
  if (titleGraphemeSegmenter === undefined && typeof Intl.Segmenter === 'function') {
    titleGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  }
  if (titleGraphemeSegmenter !== undefined) {
    return [...titleGraphemeSegmenter.segment(text)].map((part) => part.segment);
  }
  return Array.from(text);
}

/**
 * Typewriter visible substring plus blinking caret (upstream
 * renderTypewriter over even token timings): each token types across
 * its span, the last token's span is shortened so the complete text
 * holds, and the caret shows on alternate 15-frame phases until
 * 18 frames after the last token ends.
 */
/**
 * Advance `cut` (UTF-16 units) to the end of the full-string grapheme that
 * contains it. Token segmentation can begin inside a cluster (a combining
 * mark after whitespace belongs to the whitespace cluster), so cutting at
 * that token boundary would split the full string's grapheme.
 */
function titleGraphemeCut(text: string, cut: number): number {
  if (cut <= 0) return 0;
  if (cut >= text.length) return text.length;
  let end = 0;
  for (const grapheme of titleGraphemes(text)) {
    end += grapheme.length;
    if (end >= cut) return end;
  }
  return text.length;
}

export function titleTypewriterVisibleText(text: string, durationFrames: number, rel: number): string {
  const holdFrames = 18;
  const tokens = titleWordTokens(text);
  const timings = evenTitleWordTimings(text, durationFrames);
  const duration = Math.max(0, Math.trunc(durationFrames) || 0);
  let visLen = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const t = timings[i]!;
    const graphemes = titleGraphemes(tok.text);
    let revealEnd = t.endFrame;
    if (i === tokens.length - 1 && t.endFrame > t.startFrame) {
      const desiredHold = Math.min(holdFrames, Math.max(1, Math.trunc(duration / 3)));
      const existingHold = Math.max(1, duration - t.endFrame + 1);
      const timingSpan = t.endFrame - t.startFrame;
      const minimumRevealFrames = Math.min(timingSpan - 1, graphemes.length) + 1;
      const availableHoldFrames = timingSpan - minimumRevealFrames;
      const extraHold = Math.min(Math.max(0, desiredHold - existingHold), availableHoldFrames);
      revealEnd = Math.max(t.startFrame + 1, t.endFrame - extraHold);
    }
    if (rel >= revealEnd) {
      visLen = tok.end;
    } else if (rel >= t.startFrame) {
      const span = revealEnd - t.startFrame;
      const p = span === 1 ? 1 : (rel - t.startFrame) / (span - 1);
      const shown = Math.min(graphemes.length, Math.max(0, Math.floor(graphemes.length * p)));
      visLen = tok.start + graphemes.slice(0, shown).join('').length;
      break;
    } else {
      break;
    }
  }
  // Token counting can land the cut inside a full-string cluster; keep the
  // drawn prefix on grapheme boundaries.
  visLen = titleGraphemeCut(text, visLen);
  let visible = text.slice(0, Math.min(visLen, text.length));
  const doneAt = timings.length > 0 ? timings[timings.length - 1]!.endFrame : duration;
  if (rel <= doneAt + holdFrames && Math.trunc(rel / 15) % 2 === 0) {
    visible += '|';
  }
  return visible;
}

/**
 * Raster-cache signature for the evaluated preset state at a frame
 * (upstream caches per-word output by its states and typewriter output
 * by the visible substring): frames whose states coincide share one
 * raster, and clips without a preset (or callers without a frame)
 * return '' so the legacy key is untouched.
 */
export function titleTextAnimationStateKey(clip: Clip, frame: number | undefined): string {
  if (frame === undefined) return '';
  const anim = titleTextAnimationOf(clip);
  if (anim.preset === null || !clip.text) return '';
  const rel = frame - clip.startFrame;
  const round = (v: number): string => v.toFixed(4);
  switch (anim.preset) {
    case 'popIn':
    case 'slideUp': {
      const st = textAnimationClipEntry(anim.preset, anim.perWordFrames, rel);
      return '|ta=' + anim.preset + ':' + round(st.opacity) + ',' + round(st.scale) + ',' + round(st.dy);
    }
    case 'typewriter':
      return '|ta=typewriter:' + titleTypewriterVisibleText(
        applyTitleFontCase(clip.text, clip.titleFontCase), clip.durationFrames, rel,
      );
    default: {
      const base = parseTitleTextAnimationColor(clip.titleColor ?? '#ffffff')
        ?? { r: 1, g: 1, b: 1, a: 1 };
      const timings = evenTitleWordTimings(clip.text, clip.durationFrames);
      const states = timings.map((word, index) => {
        const st = titleTextAnimationWordState(
          anim, word, timings[index + 1] ?? null, rel, base,
        );
        const c = st.color;
        const bg = st.bgColor
          ? round(st.bgColor.r) + ',' + round(st.bgColor.g) + ',' + round(st.bgColor.b) + ',' + round(st.bgColor.a)
          : '';
        return round(st.opacity) + '/' + round(st.dy) + '/'
          + round(c.r) + ',' + round(c.g) + ',' + round(c.b) + ',' + round(c.a) + '/'
          + bg;
      });
      return '|ta=' + anim.preset + ':' + states.join(';');
    }
  }
}

/**
 * Segment-bake export planner for text animation presets.
 *
 * Upstream evaluates the preset per frame inside the one compositor
 * shared by preview and export, so every frame draws its exact
 * evaluator state. Windows export is a single FFmpeg graph with no
 * renderer hook, so the delivery panel instead bakes one PNG per
 * maximal run of frames whose full drawTitle state is identical --
 * preset state plus, for animated-size titles, the exact text-scale
 * factor -- and the graph shows each PNG only inside its enable
 * window. Within a segment the sampled raster is therefore the exact
 * raster for every frame, and segment boundaries are exactly the
 * frames where the evaluator state changes.
 *
 * Returns null (the caller keeps the static route and its loss
 * report) when the clip has no preset, when inverted fill applies
 * (its difference blend has no per-segment enable window, so chained
 * segment silhouettes would blend more than once), when footage fill
 * carries a non-entrance preset (drawTitle's layer path keeps those
 * glyphs whole-line, so segmenting the evaluator state would claim
 * an animation preview does not show), or when the run count exceeds
 * TITLE_TEXT_ANIMATION_EXPORT_MAX_SEGMENTS.
 */
export const TITLE_TEXT_ANIMATION_EXPORT_MAX_SEGMENTS = 160;
/** Longest clip the per-frame segment scan will walk (3 h at 10 fps). */
export const TITLE_TEXT_ANIMATION_EXPORT_MAX_SCAN_FRAMES = 108000;

export interface TitleTextAnimationSegment {
  /** First clip-relative frame of the segment, inclusive. */
  startFrame: number;
  /** Clip-relative frame after the segment, exclusive. */
  endFrame: number;
  /** Clip-relative frame the segment raster is sampled at (its first frame). */
  sampleFrame: number;
}

function titleTextAnimationExportStateKey(clip: Clip, rel: number): string {
  const anim = titleTextAnimationOf(clip);
  const text = applyTitleFontCase(clip.text ?? '', clip.titleFontCase);
  let key: string;
  switch (anim.preset) {
    case 'popIn':
    case 'slideUp': {
      const st = textAnimationClipEntry(anim.preset, anim.perWordFrames, rel);
      key = anim.preset + ':' + String(st.opacity) + ',' + String(st.scale) + ',' + String(st.dy);
      break;
    }
    case 'typewriter':
      key = 'typewriter:' + titleTypewriterVisibleText(text, clip.durationFrames, rel);
      break;
    default: {
      const base = parseTitleTextAnimationColor(clip.titleColor ?? '#ffffff')
        ?? { r: 1, g: 1, b: 1, a: 1 };
      const timings = evenTitleWordTimings(text, clip.durationFrames);
      key = (anim.preset ?? '') + ':' + timings.map((word, index) => {
        const st = titleTextAnimationWordState(
          anim, word, timings[index + 1] ?? null, rel, base,
        );
        const c = st.color;
        const bg = st.bgColor
          ? String(st.bgColor.r) + ',' + String(st.bgColor.g) + ',' + String(st.bgColor.b) + ',' + String(st.bgColor.a)
          : '';
        return String(st.opacity) + '/' + String(st.scale) + '/' + String(st.dy) + '/'
          + String(c.r) + ',' + String(c.g) + ',' + String(c.b) + ',' + String(c.a) + '/'
          + bg;
      }).join(';');
      break;
    }
  }
  // Animated text size is part of the raster state: drawTitle scales
  // glyphs (and tracking/shadow) by the factor at the sampled frame,
  // so a preset-constant segment over a moving size track is NOT one
  // raster. Including the exact factor keeps segment rasters exact at
  // their true size, with no peak-bake warp composed on top.
  if (hasAnimatedTitleSize(clip)) {
    key += '|size=' + String(titleTextScaleAt(clip, clip.startFrame + rel));
  }
  return key;
}

export function titleTextAnimationExportSegments(clip: Clip): TitleTextAnimationSegment[] | null {
  if (clip.type !== 'title' || !clip.text) return null;
  const anim = titleTextAnimationOf(clip);
  if (anim.preset === null) return null;
  if (clip.titleFillMode === 'inverted') return null;
  if (clip.titleFillMode === 'footage' && anim.preset !== 'popIn' && anim.preset !== 'slideUp') return null;
  const duration = Math.max(0, Math.trunc(clip.durationFrames) || 0);
  if (duration === 0 || duration > TITLE_TEXT_ANIMATION_EXPORT_MAX_SCAN_FRAMES) return null;
  const segments: TitleTextAnimationSegment[] = [];
  let segmentStart = 0;
  let previousKey = titleTextAnimationExportStateKey(clip, 0);
  for (let rel = 1; rel < duration; rel += 1) {
    const key = titleTextAnimationExportStateKey(clip, rel);
    if (key !== previousKey) {
      segments.push({ startFrame: segmentStart, endFrame: rel, sampleFrame: segmentStart });
      if (segments.length > TITLE_TEXT_ANIMATION_EXPORT_MAX_SEGMENTS) return null;
      segmentStart = rel;
      previousKey = key;
    }
  }
  segments.push({ startFrame: segmentStart, endFrame: duration, sampleFrame: segmentStart });
  return segments.length <= TITLE_TEXT_ANIMATION_EXPORT_MAX_SEGMENTS ? segments : null;
}

/**
 * Animated text size (upstream PR #539): text clips reuse the ordinary
 * scale motion tracks, exactly as upstream reuses its visual scaleTrack —
 * there is no text-only size track. Windows stores scale as factors
 * (static clip.scaleX/scaleY, sampled motionScaleX/motionScaleY) where
 * upstream stores normalized box sizes, so the translation happens here,
 * at the text-rendering boundary only: the effective font factor at a
 * frame is the MINIMUM of the sampled/static ratios over the animated
 * axes (upstream textScaleAt returns baseScale * min(widthRatio,
 * heightRatio) over its paired track), which is what makes "matching
 * width/height ratios" the uniform-size authoring rule upstream
 * documents for its Agent contract.
 *
 * A factor of 1 means static size: no scale track, a non-title clip, an
 * invalid (non-finite / non-positive) static scale, or a sampled ratio
 * that is non-finite or non-positive (a hostile or hand-edited track
 * degrades to static size instead of a negative font size). Callers with
 * no frame to sample (the static export bake) simply do not ask, and get
 * the unanimated rendering they always had.
 */
export function titleTextScaleAt(clip: Clip, frame: number): number {
  if (clip.type !== 'title' || !hasAnimatedTitleSize(clip)) return 1;
  // Windows scale tracks are per-axis where upstream's scaleTrack is a
  // pair, so the minimum runs over the ANIMATED axes only: a missing
  // axis must not cap growth at 1 (the Agent sets one axis per call).
  // With both axes animated this is exactly upstream's min(widthRatio,
  // heightRatio); with one it is that axis's ratio.
  const ratios: number[] = [];
  if (clip.motionScaleX?.length) {
    const baseX = validStaticScale(clip.scaleX);
    if (baseX === null) return 1;
    ratios.push((evaluateMotion(clip.motionScaleX, frame) ?? clip.scaleX) / baseX);
  }
  if (clip.motionScaleY?.length) {
    const baseY = validStaticScale(clip.scaleY);
    if (baseY === null) return 1;
    ratios.push((evaluateMotion(clip.motionScaleY, frame) ?? clip.scaleY) / baseY);
  }
  if (ratios.length === 0) return 1;
  if (ratios.some((ratio) => !Number.isFinite(ratio) || ratio <= 0)) return 1;
  return Math.min(...ratios);
}

/** True when either scale track is present on the clip (the #539 condition). */
export function hasAnimatedTitleSize(
  clip: Pick<Clip, 'motionScaleX' | 'motionScaleY'>,
): boolean {
  return Boolean(clip.motionScaleX?.length || clip.motionScaleY?.length);
}

function validStaticScale(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * FFmpeg expression for a title's per-frame text scale factor: the same
 * min-ratio factor preview samples at a frame, expressed with the shared
 * motionExpression piecewise-eased curves so export and preview evaluate
 * identical values. The non-positive guard mirrors
 * titleTextScaleAt's degrade-to-static rule. titleFontSizeExpression
 * wraps this factor with a base size for the drawtext path; the baked
 * path divides it by the bake's peak factor instead.
 * Each axis curve is ALSO clamped to its first value before its first
 * keyframe: motionExpression extrapolates the first segment's easing
 * formula below the first keypoint, while evaluateMotion (preview)
 * clamps — so a title visible before its first keyframe would export
 * at the extrapolated factor (keys (60,1),(90,2) at frame 45: preview
 * 1, unclamped export 0.5) unless the title boundary clamps per axis.
 * The caller quotes the result (it contains commas) like every other
 * motion expression in the graph. Returns undefined when the title has
 * no scale track or an unusable static scale, so static titles keep
 * their byte-identical integer fontsize.
 */
export function titleTextScaleExpression(
  clip: Clip,
  secPerFrame: number,
  timeVar = 't',
): string | undefined {
  if (clip.type !== 'title' || !hasAnimatedTitleSize(clip)) return undefined;
  // Per-axis before-first-keyframe clamp (see doc): motionExpression's
  // first segment extrapolates below its first keypoint; preview's
  // evaluateMotion clamps there. Other tracks keep their extrapolation.
  const clampBeforeFirst = (
    track: Clip['motionScaleX'],
    expr: string | undefined,
  ): string | undefined => {
    if (!expr || !track?.length) return expr;
    const first = track[0]!;
    return `if(lt(${timeVar},${(first.frame * secPerFrame).toFixed(6)}),${first.value.toFixed(4)},${expr})`;
  };
  const scaleXExpr = clampBeforeFirst(
    clip.motionScaleX,
    motionExpression(clip.motionScaleX, secPerFrame, timeVar),
  );
  const scaleYExpr = clampBeforeFirst(
    clip.motionScaleY,
    motionExpression(clip.motionScaleY, secPerFrame, timeVar),
  );
  if (!scaleXExpr && !scaleYExpr) return undefined;
  const baseX = scaleXExpr ? validStaticScale(clip.scaleX) : 1;
  const baseY = scaleYExpr ? validStaticScale(clip.scaleY) : 1;
  if (baseX === null || baseY === null) return undefined;
  const ratioX = scaleXExpr ? `((${scaleXExpr}) / (${baseX.toFixed(6)}))` : '1';
  const ratioY = scaleYExpr ? `((${scaleYExpr}) / (${baseY.toFixed(6)}))` : '1';
  const factor = scaleXExpr && scaleYExpr
    ? `min(${ratioX},${ratioY})`
    : (scaleXExpr ? ratioX : ratioY);
  const guarded = `if(gt(${factor},0),${factor},1)`;
  return guarded;
}

/**
 * FFmpeg expression for a title's per-frame font size (export's drawtext
 * path): the shared titleTextScaleExpression factor over baseFontPx,
 * floored at 8px mirroring drawTitle's Math.max(8, ...) so a heavily
 * shrunk animated title renders the same minimum size in export as
 * preview. Returns undefined exactly when the factor expression does
 * (or the base size is unusable), so static titles keep their
 * byte-identical integer fontsize.
 */
export function titleFontSizeExpression(
  clip: Clip,
  baseFontPx: number,
  secPerFrame: number,
  timeVar = 't',
): string | undefined {
  if (!Number.isFinite(baseFontPx) || baseFontPx <= 0) return undefined;
  const factor = titleTextScaleExpression(clip, secPerFrame, timeVar);
  if (factor === undefined) return undefined;
  return `max(8,${baseFontPx.toFixed(4)}*(${factor}))`;
}

/** An extreme animated text scale over a clip span, and a frame attaining it. */
export interface TitleTextScaleExtremum {
  frame: number;
  scale: number;
}

/** Sorted union breakpoints of a clip span: endpoints plus every scale keyframe clamped inside. */
function titleScaleBreakpoints(clip: Clip, start: number, end: number): number[] {
  const breakpoints = new Set<number>([start, end]);
  for (const track of [clip.motionScaleX, clip.motionScaleY]) {
    for (const point of track ?? []) {
      if (Number.isFinite(point?.frame)) {
        breakpoints.add(Math.min(end, Math.max(start, point.frame)));
      }
    }
  }
  return [...breakpoints].sort((a, b) => a - b);
}

/** Shared span/invalid-static preamble for the peak/min scans below. */
function titleScaleSpan(clip: Clip): { start: number; end: number } | null {
  const start = Number.isFinite(clip.startFrame) ? clip.startFrame : 0;
  const duration = Number.isFinite(clip.durationFrames) && clip.durationFrames > 0
    ? clip.durationFrames
    : 0;
  if (clip.type !== 'title' || !hasAnimatedTitleSize(clip)) return null;
  // An invalid static scale on an animated axis degrades the whole
  // factor to 1 everywhere (titleTextScaleAt), so there is no extremum.
  if (clip.motionScaleX?.length && validStaticScale(clip.scaleX) === null) return null;
  if (clip.motionScaleY?.length && validStaticScale(clip.scaleY) === null) return null;
  return { start, end: start + duration };
}

/**
 * The maximum titleTextScaleAt factor over [startFrame,
 * startFrame+durationFrames], with a frame attaining it — the bake-time
 * counterpart of titleTextScaleExpression. The delivery-panel baker
 * rasterizes the title once at this factor (drawTitle sampled at
 * `frame`) and the export graph warps that raster by factor/peak per
 * frame, so sampling every integer frame of a long clip is avoided:
 * each axis ratio is monotonic between union keyframe breakpoints, so
 * the min-of-ratios factor attains its peak at a breakpoint or clip
 * endpoint, or at an interior crossing where the two axis ratios are
 * equal (found by bisection). A crossing peak is a superset of the
 * frame-sampled peak, which is safe for baking (never upscale).
 * Static/invalid clips peak at 1 on their start frame, matching
 * titleTextScaleAt's degrade-to-static rule.
 */
export function peakTitleTextScale(clip: Clip): TitleTextScaleExtremum {
  const span = titleScaleSpan(clip);
  const start = Number.isFinite(clip.startFrame) ? clip.startFrame : 0;
  if (!span) return { frame: start, scale: 1 };
  const end = span.end;
  const axisRatio = (axis: 'x' | 'y', frame: number): number => {
    const track = axis === 'x' ? clip.motionScaleX : clip.motionScaleY;
    const base = axis === 'x' ? clip.scaleX : clip.scaleY;
    return (evaluateMotion(track, frame) ?? base) / (base as number);
  };
  const sorted = titleScaleBreakpoints(clip, span.start, end);
  let best: TitleTextScaleExtremum = { frame: span.start, scale: titleTextScaleAt(clip, span.start) };
  const consider = (frame: number): void => {
    const scale = titleTextScaleAt(clip, frame);
    if (scale > best.scale) best = { frame, scale };
  };
  for (const frame of sorted) consider(frame);
  if (clip.motionScaleX?.length && clip.motionScaleY?.length) {
    for (let i = 1; i < sorted.length; i++) {
      let lo = sorted[i - 1]!;
      let hi = sorted[i]!;
      if (hi <= lo) continue;
      let dLo = axisRatio('x', lo) - axisRatio('y', lo);
      const dHi = axisRatio('x', hi) - axisRatio('y', hi);
      if (!Number.isFinite(dLo) || !Number.isFinite(dHi) || dLo === 0 || dHi === 0) continue;
      if ((dLo < 0) === (dHi < 0)) continue;
      for (let iter = 0; iter < 48; iter++) {
        const mid = (lo + hi) / 2;
        const dMid = axisRatio('x', mid) - axisRatio('y', mid);
        if (dMid === 0) { lo = mid; hi = mid; break; }
        if ((dMid < 0) === (dLo < 0)) { lo = mid; dLo = dMid; } else { hi = mid; }
      }
      consider((lo + hi) / 2);
    }
  }
  return best;
}

/**
 * The minimum titleTextScaleAt factor over the clip span (see
 * peakTitleTextScale for the scan). The baker pads its peak raster by
 * peak/min about the clip centre so glyphs visible at the smallest
 * factor are not clipped out of the peak bake. The min of the factor
 * on a monotonic segment sits at a segment endpoint, so breakpoints
 * suffice (no interior bisection: a crossing is a peak of the min).
 */
export function minTitleTextScale(clip: Clip): TitleTextScaleExtremum {
  const span = titleScaleSpan(clip);
  const start = Number.isFinite(clip.startFrame) ? clip.startFrame : 0;
  if (!span) return { frame: start, scale: 1 };
  let best: TitleTextScaleExtremum = { frame: span.start, scale: titleTextScaleAt(clip, span.start) };
  for (const frame of titleScaleBreakpoints(clip, span.start, span.end)) {
    const scale = titleTextScaleAt(clip, frame);
    if (scale < best.scale) best = { frame, scale };
  }
  return best;
}

/** Black matte a title adopts when it first ENTERS footage fill with no
 * explicit matte color (upstream #530's defaultFootageMatteColor). */
export const TITLE_FOOTAGE_MATTE_DEFAULT = '#000000';

/**
 * The stencil matte color for a footage title (upstream #530): the
 * title's text color, purely derived — there is no separate stored
 * matte field. The black default applies only when no text color is
 * stored at all (the entry default applyTitleFillMode writes
 * explicitly on transition).
 *
 * Migration for projects saved before this rule, per upstream #530:
 * their footage matte came from titleBackgroundColor; it now renders
 * from the stored text color instead. A clip with no stored text color
 * keeps the black matte it had, a clip with a stored white/colored text
 * color adopts that color (explicit white mattes stay representable),
 * and no per-clip compatibility state is stored.
 */
export function titleFootageMatteColor(clip: { titleColor?: string }): string {
  return clip.titleColor ?? TITLE_FOOTAGE_MATTE_DEFAULT;
}

/**
 * Centralized fill-mode transition (upstream Clip.setTextFillMode):
 * entering footage from any other mode stamps the matte into the text
 * color — footageMatteColor when the caller supplies one (an
 * add/update style color), else black — while a repeated footage
 * update preserves the existing matte. Returning to solid (color)
 * clears the mode and leaves the text color untouched. Mutates the
 * draft inside the caller's one undoable operation; no extra history.
 */
export function applyTitleFillMode(
  draft: Clip,
  mode: 'color' | 'footage' | 'inverted',
  footageMatteColor?: string,
): void {
  if (mode === 'footage' && draft.titleFillMode !== 'footage') {
    draft.titleColor = footageMatteColor ?? TITLE_FOOTAGE_MATTE_DEFAULT;
  }
  if (mode === 'color') delete draft.titleFillMode;
  else draft.titleFillMode = mode;
}

/**
 * True when the clip needs the bake pipeline instead of drawtext — the single
 * bake gate. It lives here, beside the fields it reads, because the renderer
 * (preview and delivery panel) and the main process (FFmpeg graph) must agree:
 * a title that one side bakes and the other renders as drawtext silently
 * loses its styling, so the two used to hold separate copies of this
 * predicate and drift.
 *
 * Text animation presets are deliberately NOT advanced here: this
 * gate selects the ONE static raster bake, and routing a preset
 * through it would flatten a per-frame animation to whichever frame
 * the bake sampled. Eligible preset titles instead join the delivery
 * panel bake through the segment planner
 * (titleTextAnimationExportSegments), which bakes one raster per
 * constant-state segment; titles the planner declines keep their
 * drawtext/single-bake route and export reports the preset
 * (export-args warnings, FCPXML loss report) instead of flattening it.
 */
export function isAdvancedTitle(clip: Clip): boolean {
  return clip.type === 'title'
    && Boolean(clip.text)
    && (
      clip.titleFillMode !== undefined
      || (clip.titleBlurRadius ?? 0) > 0
      || (clip.titleTiltXDeg ?? 0) !== 0
      || (clip.titleTiltYDeg ?? 0) !== 0
      // Variable-font axes (#50): drawtext has no variation parameter, so a
      // non-default axis always bakes — the shared drawTitle in
      // renderer/engine/title-render.ts carries the axes into the baked PNG
      // for free.
      || hasTitleVariations(clip)
      // Letter tracking + drop shadow (#330): drawtext has no
      // letter-spacing parameter and no shadow blur, so both bake — the
      // shared drawTitle applies ctx.letterSpacing and the canvas shadow
      // identically in preview and in the baked PNG.
      || sanitizeTitleTracking(clip.titleTracking) !== undefined
      || hasTitleShadow(clip)
    );
}
