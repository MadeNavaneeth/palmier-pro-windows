/**
 * Title rasterization cache for the live GPU preview.
 *
 * Title clips have no backing media asset, so the main-process compositor
 * (which decodes frames by asset path) has nothing to decode for them and
 * silently skips them -- title clips render in FFmpeg export and nowhere
 * else. This cache rasterizes a title clip to RGBA in the renderer, using
 * the exact same drawTitle() function export's bake pipeline calls, so the
 * pixels handed to the GPU compositor are the same ones export would
 * produce. The renderer is the only process with a canvas/font engine;
 * feeding the result into the compositor's ordinary layer list (rather than
 * drawing it as a DOM overlay) is what lets a title's opacity, blend mode,
 * and wipe/slide transitions composite identically to a video/image layer
 * instead of only approximating it from outside the GPU stack. Rotation and
 * scale are deliberately NOT part of that parity -- see the transform note
 * below.
 *
 * Cache key includes every field drawTitle reads plus the canvas size, so a
 * style edit or a project-resolution change invalidates exactly the entries
 * it affects and nothing else. Entries are plain ImageData -- cheap to keep
 * many of, since a title layer is typically much smaller in byte count than
 * a decoded video frame once trimmed to its clip box.
 *
 * The returned buffer is cropped to the clip's own box (clip.x/y/width/height)
 * for a plain title, matching how a decoded video/image frame is sized to its
 * clip box rather than the full canvas -- this keeps the box-relative model
 * drawTitle() itself uses (centerX/centerY = clip.x/y + width/height / 2) and
 * lets a wipe transition mask sweep across the title's own box instead of the
 * whole frame, same as every other clip type.
 *
 * Advanced titles (footage/inverted/tilt fill modes, see isAdvancedTitle) stay
 * full-canvas instead: export's bake path (ExportDialog.tsx + export-args.ts)
 * overlays the baked PNG at the frame origin with no x/y offset, and inverted
 * mode difference-blends the ENTIRE frame, not just the clip's box. Cropping
 * those to the box would truncate a tilt's projected overflow and scope an
 * inverted silhouette's blend to the wrong area, diverging from export.
 *
 * Neither case applies clip.rotation/scaleX/scaleY/anchor as a layer
 * transform -- export's title paths (drawtext and the baked overlay) never
 * rotate a title, so the GPU layer built from this raster must use an
 * identity transform too, or preview would show a rotated title that
 * exports unrotated. Animated text size (#539) is the one scale effect
 * that does apply, and it applies inside the raster instead: drawTitle
 * samples the scale tracks at the requested frame and draws larger or
 * smaller glyphs (see titleTextScaleAt), the same translation upstream
 * makes at its text-rendering boundary, while the layer transform stays
 * identity so the glyphs are never scaled twice.
 */

import type { Clip, Project } from '../../shared/types/project';
import { TITLE_BACKGROUND_PADDING_DEFAULT, hasAnimatedTitleSize, hasTitleTextAnimation, isAdvancedTitle, titleAlignOf, titleTextAnimationStateKey, titleTextScaleAt } from '../../shared/editor/title';
import { nestedFramesAtRenderFrame } from '../../shared/editor/compound';
import { drawTitle } from './title-render';

export interface RasterizedTitle {
  width: number;
  height: number;
  /** Absolute canvas position this raster is meant to be placed at (top-left origin). */
  x: number;
  y: number;
  /**
   * Producer-declared expanded bounds: true only when rasterizeTitle kept
   * the full canvas (advanced title, grown animated size, or text-animation
   * preset) instead of cropping to the clip box. The compositor remaps
   * box-relative wipe geometry only for expanded rasters; a legacy box crop
   * that coincidentally covers the whole canvas keeps this false and retains
   * raster-relative wipe progress.
   */
  expanded: boolean;
  /** RGBA, width*height*4 bytes, top-left origin -- matches a decoded video/image frame's sizing. */
  data: Uint8ClampedArray;
}

const cache = new Map<string, RasterizedTitle>();
const MAX_ENTRIES = 64;

/**
 * Byte budget for retained rasters, alongside the entry cap. Animated
 * text size (#539) keys one raster per sampled factor, and a grown
 * factor forces a FULL-CANVAS raster (e.g. 3840x2160 RGBA is ~33MB):
 * 64 such entries would retain ~2GiB. Cap total retained bytes at
 * 256MiB — roughly eight 4K full-canvas rasters (a short scrub through
 * grown frames) or ~32 1080p full-canvas rasters — evicting oldest
 * first and never the just-inserted entry. Box-cropped plain titles are
 * far smaller and are bounded by the entry cap in practice.
 */
export const TITLE_RASTER_CACHE_MAX_BYTES = 256 * 1024 * 1024;
let cacheBytes = 0;

/** Retained size of one raster: its RGBA buffer (w*h*4 by construction). */
function rasterBytes(value: RasterizedTitle): number {
  return Math.max(value.data.byteLength, value.width * value.height * 4);
}

/** Every field drawTitle()/isAdvancedTitle() read, so the key can never miss a style change. */
function styleKey(clip: Clip): string {
  return [
    clip.text,
    clip.titleSizeRatio,
    clip.titleColor,
    clip.titleFontFamily,
    clip.titleBold,
    clip.titleAlign,
    clip.titleBackgroundColor,
    clip.titleBackgroundPadding,
    clip.titleLineSpacing,
    clip.titleFontCase,
    clip.titleTracking,
    clip.titleShadowEnabled,
    clip.titleShadowColor,
    clip.titleShadowOffsetX,
    clip.titleShadowOffsetY,
    clip.titleShadowBlur,
    clip.titleStrokeWidth,
    clip.titleStrokeColor,
    clip.titleFillMode,
    clip.titleBlurRadius,
    clip.titleTiltXDeg,
    clip.titleTiltYDeg,
    clip.titleVariationWght,
    clip.titleVariationWdth,
    clip.titleVariationSlnt,
    clip.titleVariationItal,
    clip.textAnimationPreset,
    clip.textAnimationPerWordFrames,
    clip.textAnimationHighlightColor,
    clip.opacity,
    clip.x,
    clip.y,
    clip.width,
    clip.height,
  ].join('|');
}

function cacheKey(clip: Clip, canvasWidth: number, canvasHeight: number, frame?: number): string {
  // Animated text size (#539): the raster is a function of the sampled
  // scale factor at the frame, so distinct factors cache distinctly and
  // identical factors (clamped regions either side of the keyframes)
  // reuse one raster. Frames are rounded only for key stability; the
  // raster itself is drawn with the exact sampled factor.
  const sizeSuffix = frame !== undefined && hasAnimatedTitleSize(clip)
    ? `|ts=${titleTextScaleAt(clip, frame).toFixed(6)}`
    : '';
  // Text animation presets: the raster is a function of the evaluated
  // preset state at the frame (upstream caches by word states / visible
  // substring), so suffix the state signature — settled frames share
  // one raster, animating frames each get their own.
  const animationSuffix = titleTextAnimationStateKey(clip, frame);
  return `${clip.id}|${canvasWidth}x${canvasHeight}|${styleKey(clip)}${sizeSuffix}${animationSuffix}`;
}

/**
 * LRU-by-recency eviction under both caps (entries and total bytes),
 * matching the shape of the other renderer media caches. The just-
 * inserted entry is most-recently-used and is never evicted here, even
 * if a single raster alone exceeds the byte budget: the caller is
 * about to hand it to the compositor for the current frame.
 */
function remember(key: string, value: RasterizedTitle): void {
  const existing = cache.get(key);
  if (existing) cacheBytes -= rasterBytes(existing);
  cache.delete(key);
  cache.set(key, value);
  cacheBytes += rasterBytes(value);
  while (cache.size > MAX_ENTRIES || cacheBytes > TITLE_RASTER_CACHE_MAX_BYTES) {
    const oldestKey = cache.keys().next().value as string;
    if (oldestKey === key) break;
    const oldest = cache.get(oldestKey)!;
    cache.delete(oldestKey);
    cacheBytes -= rasterBytes(oldest);
  }
}

/**
 * Rasterize a title clip to RGBA, reusing a cached bitmap when the clip's
 * rendered appearance has not changed. A plain title's buffer is cropped to
 * the clip's own box; an advanced title (isAdvancedTitle) stays full-canvas
 * to match export's bake contract (see module doc). `x`/`y` on the result is
 * always where the caller should place it on the canvas.
 */
export function rasterizeTitle(
  clip: Clip,
  canvasWidth: number,
  canvasHeight: number,
  frame?: number,
): RasterizedTitle | null {
  if (clip.type !== 'title' || !clip.text) return null;

  const key = cacheKey(clip, canvasWidth, canvasHeight, frame);
  const cached = cache.get(key);
  if (cached) {
    // Re-insert to mark most-recently-used.
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const canvas = new OffscreenCanvas(canvasWidth, canvasHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  // Tilt/footage/inverted modes draw onto their own internal layer inside
  // drawTitle and composite the result onto ctx; a plain title draws
  // straight onto ctx. Either way one drawTitle call produces the final
  // full-canvas pixels, exactly like the export bake path -- drawTitle's
  // internal math (centerX/centerY, tilt corner projection) is written in
  // absolute canvas coordinates and must keep seeing the real canvas size.
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);
  drawTitle(ctx, clip, { width: canvasWidth, height: canvasHeight }, frame);

  // Animated text size above static (#539) also stays full-canvas: glyphs
  // grown past the clip box would be clipped by a box crop, while the
  // canvas preview and the drawtext export draw them unclipped. A factor
  // at or below 1 keeps the box crop (and its wipe-mask semantics).
  const grownByAnimation = frame !== undefined
    && hasAnimatedTitleSize(clip)
    && titleTextScaleAt(clip, frame) > 1;
  // Text animation presets also stay full-canvas (entrance offsets and
  // per-word motion can carry glyphs past the clip box, like upstream's
  // expanded raster bounds) — a preview-raster decision only; presets
  // deliberately do not join isAdvancedTitle's export bake gate. Wipe
  // geometry is unaffected by the expansion: the compositor remaps
  // box-relative wipe params into raster-local coordinates
  // (wipeParamsForRaster in shared/editor/transition.ts), so the wipe
  // edge stays at its clip-box canvas position.
  const animatedByPreset = hasTitleTextAnimation(clip);
  let result: RasterizedTitle;
  if (isAdvancedTitle(clip) || grownByAnimation || animatedByPreset) {
    // Matches the export bake path exactly: full canvas, placed at the origin.
    const imageData = ctx.getImageData(0, 0, canvasWidth, canvasHeight);
    result = { width: canvasWidth, height: canvasHeight, x: 0, y: 0, expanded: true, data: imageData.data };
  } else {
    // Crop to the clip's own box after drawing. getImageData returns
    // transparent black for any part of the requested rect outside the
    // canvas, which is exactly the right result for a box that extends past
    // an edge -- no separate bounds handling needed here.
    // Anchor extents (#509): left-aligned glyphs start at the box left
    // edge and right-aligned ones end at its right edge, so background
    // padding and stroke extend past the box on the anchored side.
    // Expand the crop by those extents there, or the GPU preview clips
    // what drawtext export (boxborderw/borderw) keeps.
    const bgPad = clip.titleBackgroundColor
      ? Math.round(clip.titleBackgroundPadding ?? TITLE_BACKGROUND_PADDING_DEFAULT)
      : 0;
    const strokeExt = clip.titleStrokeWidth && clip.titleStrokeColor
      ? Math.round(clip.titleStrokeWidth)
      : 0;
    const anchoredExtra = bgPad + strokeExt;
    const align = titleAlignOf(clip);
    const boxWidth = Math.max(1, Math.round(clip.width) + (align === 'center' ? 0 : anchoredExtra));
    const boxHeight = Math.max(1, Math.round(clip.height));
    const boxX = Math.round(clip.x) - (align === 'left' ? anchoredExtra : 0);
    const boxY = Math.round(clip.y);
    const imageData = ctx.getImageData(boxX, boxY, boxWidth, boxHeight);
    result = { width: boxWidth, height: boxHeight, x: boxX, y: boxY, expanded: false, data: imageData.data };
  }
  remember(key, result);
  return result;
}

/** Drop every cached bitmap (project switch, or when memory pressure calls for it). */
export function clearTitleRasterCache(): void {
  cache.clear();
  cacheBytes = 0;
}

/** One rasterized title layer, shaped for the compositor IPC payload. */
export type TitleRasterForIpc = {
  clipId: string;
  width: number;
  height: number;
  x: number;
  y: number;
  /** Producer-declared expanded bounds (see RasterizedTitle); threaded to the compositor's wipe remap. */
  expanded: boolean;
  rgba: Uint8ClampedArray;
};

/**
 * Rasterize every title clip visible at `frame`, matching the exact
 * visibility rule main/media/visible-clips.ts applies for every other
 * non-audio clip: solo-active tracks (when any track is soloed) plus
 * track-visible plus frame inside [startFrame, startFrame+durationFrames).
 * A title clip is not excluded from the solo filter just because it has no
 * media asset -- title clips participate in solo/hide exactly like video
 * and image clips do on the main-process side, and this must agree or
 * soloing a track would hide its video but leave its titles behind.
 *
 * Nested timelines contribute their visible-track titles keyed by clip id —
 * the compositor picks the ones its resolved visible set actually needs.
 * Static nested titles rasterize frame-less (their pixels do not depend on
 * the frame, and content caching keeps the over-scan cheap). Animated-size
 * nested titles (#539) are the exception: the size factor is sampled inside
 * the raster, so they rasterize at the nested-local frame the shared
 * resolver maps this root frame to (`nestedFramesAtRenderFrame`, the inverse
 * of the forward rebase export evaluates) and are skipped when no compound
 * reaches them at this frame — exactly the resolved visibility the
 * compositor applies, hidden and non-soloed occurrences included. A
 * reflected compound (composed scale negates the resolved static scale)
 * maps to a frame-less sample instead: export static-degrades animated
 * size there (its validity guard rejects the negative base), so preview
 * rasterizes the static size too rather than animating from the stored
 * clip's positive scales.
 *
 * Shared by the playback engine's preview requests and the marker-index
 * thumbnails, so both surfaces composite a title the same way.
 */
export function visibleTitleRasters(project: Project, frame: number): TitleRasterForIpc[] {
  const { width, height } = project.settings;
  const results: TitleRasterForIpc[] = [];
  collectTitleRasters(
    project.timeline.tracks,
    project.timeline.clips,
    (clip) => (frame >= clip.startFrame && frame < clip.startFrame + clip.durationFrames ? frame : undefined),
    width,
    height,
    results,
  );
  // Lazily built on the first animated nested title that passes the track
  // checks: one shared-resolver expansion per call, and only when a nested
  // title's pixels actually depend on the frame (see doc above).
  let nestedFrames: Map<string, number | null> | null = null;
  const nestedFrameFor = (clip: Clip): number | null | undefined => {
    if (!hasAnimatedTitleSize(clip)) return null;
    nestedFrames ??= nestedFramesAtRenderFrame(project, frame);
    return nestedFrames.get(clip.id);
  };
  for (const nested of Object.values(project.timelines ?? {})) {
    collectTitleRasters(nested.tracks, nested.clips, nestedFrameFor, width, height, results);
  }
  return results;
}

/**
 * Titles on visible tracks. `frameFor` decides per clip: a number rasterizes
 * sampled at that frame, `null` rasterizes frame-less (static content),
 * `undefined` skips the clip at this frame altogether.
 */
function collectTitleRasters(
  tracks: Project['timeline']['tracks'],
  clips: Project['timeline']['clips'],
  frameFor: (clip: Clip) => number | null | undefined,
  width: number,
  height: number,
  results: TitleRasterForIpc[],
): void {
  const trackById = new Map(tracks.map((track) => [track.id, track] as const));
  const anySoloed = tracks.some((track) => track.soloed);
  for (const clip of clips) {
    if (clip.type !== 'title') continue;
    const track = trackById.get(clip.trackId);
    if (!track || track.visible === false) continue;
    if (anySoloed && !track.soloed) continue;
    const clipFrame = frameFor(clip);
    if (clipFrame === undefined) continue;
    const rasterized = rasterizeTitle(clip as Clip, width, height, clipFrame ?? undefined);
    if (!rasterized) continue;
    results.push({
      clipId: clip.id,
      width: rasterized.width,
      height: rasterized.height,
      x: rasterized.x,
      y: rasterized.y,
      expanded: rasterized.expanded,
      rgba: rasterized.data,
    });
  }
}
