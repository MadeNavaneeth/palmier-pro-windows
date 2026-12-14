/**
 * Title layer rendering, shared by the live preview and the export baker
 * (#525/#529/#530/#519 architecture: docs/TEXT_BAKING_DESIGN.md).
 *
 * One function draws a title clip into any 2D context at project
 * resolution, so preview and baked-export pixels cannot drift apart.
 * Modes beyond solid color render on an offscreen layer:
 *
 * - footage: matte band with the glyphs erased (destination-out), so
 *   overlaying it leaves the footage visible through the letters;
 * - inverted: white glyph silhouette only — the export graph blends it
 *   with `difference`, preview composites it the same way via
 *   globalCompositeOperation='difference';
 * - blur: ctx.filter on every draw, raster effect like upstream's.
 */

import type { Clip } from '../../shared/types/project';
import {
  TITLE_BACKGROUND_PADDING_DEFAULT,
  applyTitleFontCase,
  titleAlignOf,
  titleAnchorXPx,
  titleTextLeftPx,
  titleTextScaleAt,
  titleFootageMatteColor,
  titleTiltCorners,
  titleVariationSettings,
  titleTrackingOf,
  titleShadowOf,
  titleTextAnimationOf,
  textAnimationClipEntry,
  titleTextAnimationWordState,
  evenTitleWordTimings,
  titleWordTokens,
  parseTitleTextAnimationColor,
  titleTextAnimationRgbaCss,
  titleTypewriterVisibleText,
  type TitleTextAnimationWordState,
} from '../../shared/editor/title';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface TitleCanvasSize {
  width: number;
  height: number;
}

/**
 * Raster/logical separation for the oversize peak bake: the target
 * canvas is larger than the logical export canvas, whose origin sits at
 * (offsetX, offsetY) inside it. Clip coordinates, font sizing and the
 * tilt projection all stay in logical space (so padding cannot change
 * placement or focal length); only rasterization bounds grow. Absent =
 * raster and logical canvas coincide (preview and the static bake).
 */
export interface TitleRasterOptions {
  offsetX?: number;
  offsetY?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  /**
   * Difference-blend an inverted-fill silhouette onto the target instead
   * of drawing it source-over (upstream #525: export difference-blends
   * the white silhouette). Only the live canvas preview opts in: it
   * draws onto already-composited pixels. Default false keeps the raw
   * white silhouette for the other callers, which draw onto a
   * transparent canvas and blend later — the export bake PNG
   * (export-args difference-blends its RGB planes; the aa opacity and
   * fade alpha scaling never weight that blend, so delivery inverts
   * at full strength even at opacity 0) and the GPU-preview raster
   * (preview-compositor selects the difference blend at full strength
   * for the layer). Baking difference into those rasters would apply
   * it twice, and a difference drawn strip-by-strip under tilt could
   * double-blend seam pixels into holes.
   */
  differenceBlendInverted?: boolean;
  /**
   * Evaluate text-animation presets. Default true so the live preview and
   * the GPU raster animate. The delivery bake passes false: it samples one
   * frame only to evaluate animated font size, and a preset sampled there
   * would bake a partial state (wordReveal at relative frame 0 draws
   * nothing), while export deliberately never plays presets.
   */
  textAnimation?: boolean;
}

function makeLayer(width: number, height: number): { canvas: OffscreenCanvas; ctx: Ctx2D } {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
  return { canvas, ctx };
}

/**
 * Draw a full-canvas layer onto the target through the projected tilt quad.
 * Canvas 2D has no projective transform, so the layer is composited in
 * horizontal strips whose edges interpolate the four corners — visually
 * faithful for the moderate tilts captions use, and identical between
 * preview and bake because both run this same function.
 */
function drawLayerWithTilt(
  ctx: Ctx2D,
  layer: OffscreenCanvas,
  corners: ReturnType<typeof titleTiltCorners>,
  logicalWidth: number,
  logicalHeight: number,
  offsetX = 0,
  offsetY = 0,
  rasterWidth = logicalWidth,
  rasterHeight = logicalHeight,
): void {
  type Pt = { x: number; y: number };
  const lerpPt = (a: Pt, b: Pt, t: number): Pt => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });
  // P(u,v): bilinear over the projected quad; u along the top edge.
  const P = (u: number, v: number): Pt =>
    lerpPt(
      lerpPt(corners.topLeft, corners.topRight, u),
      lerpPt(corners.bottomLeft, corners.bottomRight, u),
      v,
    );

  const slices = Math.min(180, Math.max(24, Math.round(rasterHeight / 8)));
  const sliceSrcH = rasterHeight / slices;
  // Coverage extends past the logical rect into the padding: u/v below
  // extrapolate the SAME logical-corner bilinear patch, so interior
  // points map exactly as the unpadded preview does (swapping in
  // extended-rect corners would re-interpolate the whole quad and shift
  // interior placement). Only the sampled source region grows.
  const uMin = -offsetX / logicalWidth;
  const uMax = (rasterWidth - offsetX) / logicalWidth;
  for (let i = 0; i < slices; i++) {
    const srcY = i * sliceSrcH;
    const v0 = (srcY - offsetY) / logicalHeight;
    const v1 = (srcY + sliceSrcH - offsetY) / logicalHeight;

    // Affine approximation anchored on the strip's own left edge: origin at
    // its top, u-axis along that row, v-axis down to the row below.
    const topLeftRow = P(uMin, v0);
    const topRightRow = P(uMax, v0);
    const bottomLeftRow = P(uMin, v1);

    const ux = (topRightRow.x - topLeftRow.x) / rasterWidth;
    const uy = (topRightRow.y - topLeftRow.y) / rasterWidth;
    const vx = (bottomLeftRow.x - topLeftRow.x) / sliceSrcH;
    const vy = (bottomLeftRow.y - topLeftRow.y) / sliceSrcH;

    ctx.save();
    ctx.transform(ux, uy, vx, vy, topLeftRow.x, topLeftRow.y);
    ctx.drawImage(layer, 0, srcY, rasterWidth, sliceSrcH, 0, 0, rasterWidth, sliceSrcH);
    ctx.restore();
  }
}

export function drawTitle(
  ctx: Ctx2D,
  clip: Clip,
  settings: TitleCanvasSize,
  frame?: number,
  raster?: TitleRasterOptions,
): void {
  if (!clip.text) return;
  // Raster/logical separation (oversize peak bake): settings is the
  // raster size, logical* is the coordinate space clip fields live in.
  // Font sizing and tilt projection use logical dims so padding the
  // raster cannot change placement or focal length; all drawing runs
  // under a translate by the raster offset, so out-of-frame logical
  // glyphs land inside the padded raster instead of clipping.
  const offsetX = raster?.offsetX ?? 0;
  const offsetY = raster?.offsetY ?? 0;
  const logicalWidth = raster?.logicalWidth ?? settings.width;
  const logicalHeight = raster?.logicalHeight ?? settings.height;
  const offset = offsetX !== 0 || offsetY !== 0;
  if (offset) {
    ctx.save();
    ctx.translate(offsetX, offsetY);
  }
  // Animated text size (#539): when the caller supplies the frame being
  // rendered, the shared scale tracks scale the glyphs (upstream's
  // textScaleAt translation — see titleTextScaleAt). Callers with no
  // frame (the static export bake) render the unanimated size, exactly
  // as before. Background padding and stroke width stay in project px,
  // matching the drawtext border/box widths export emits.
  const sizeFactor = frame !== undefined ? titleTextScaleAt(clip, frame) : 1;
  const fontSize = Math.max(
    8,
    Math.round((clip.titleSizeRatio ?? 0.09) * logicalHeight * sizeFactor),
  );
  const weight = clip.titleBold ? 'bold ' : '';
  const family = clip.titleFontFamily || 'system-ui, sans-serif';
  const font = `${weight}${fontSize}px ${family}`;
  const align = titleAlignOf(clip);
  // Shared anchor semantics (#509): text is placed at the alignment anchor
  // (box left edge / centre / right edge), NOT always the box centre, so
  // preview, bake, and drawtext export put glyphs at the same point. The
  // tilt pivot below stays the box centre.
  const anchorX = titleAnchorXPx(clip);
  const boxCenterX = clip.x + clip.width / 2;
  const centerY = clip.y + clip.height / 2;

  // Case is applied to the string itself so background measurement, stroke,
  // fill, and drawtext all consume identical glyphs (upstream #330).
  const textLines = applyTitleFontCase(clip.text, clip.titleFontCase).split('\n');
  const lineSpacing = clip.titleLineSpacing ?? 0;
  const lineH = fontSize * 1.2 + lineSpacing;

  const blur = (clip.titleBlurRadius ?? 0) > 0 ? (clip.titleBlurRadius as number) : null;

  // Letter tracking + drop shadow (#330, upstream canvas points scaled by
  // height/1080, and by the animated size factor like upstream's
  // scaledVisualStyle). Zero tracking leaves letterSpacing untouched so
  // legacy titles render byte-identically.
  const trackingPx = titleTrackingOf(clip) * (logicalHeight / 1080) * sizeFactor;
  const shadow = titleShadowOf(clip);
  const shadowScale = (logicalHeight / 1080) * sizeFactor;
  const applyTracking = (g: Ctx2D): void => {
    if (trackingPx !== 0) {
      (g as Ctx2D & { letterSpacing: string }).letterSpacing = `${trackingPx}px`;
    }
  };

  // Text animation presets (upstream TextAnimator): evaluated only when
  // the caller supplies the frame being rendered, so preview and the
  // bake-init raster (ExportDialog samples drawTitle at a frame) share
  // the same per-frame state. Callers with no frame render the legacy
  // static title byte-identically, as if no preset were stored.
  const textAnimation = titleTextAnimationOf(clip);
  // The delivery bake keeps the frame for animated size but not for presets
  // (see TitleRasterOptions.textAnimation).
  const relFrame = raster?.textAnimation !== false && frame !== undefined
    ? frame - clip.startFrame
    : undefined;
  const entranceState = relFrame !== undefined
    && (textAnimation.preset === 'popIn' || textAnimation.preset === 'slideUp')
    ? textAnimationClipEntry(textAnimation.preset, textAnimation.perWordFrames, relFrame)
    : null;
  const entranceActive = entranceState !== null
    && (entranceState.opacity < 1 || entranceState.scale !== 1 || entranceState.dy !== 0);
  const perWordActive = relFrame !== undefined
    && (textAnimation.preset === 'wordReveal' || textAnimation.preset === 'wordSlide'
      || textAnimation.preset === 'highlightPop' || textAnimation.preset === 'highlightBlock');
  const typewriterActive = relFrame !== undefined && textAnimation.preset === 'typewriter';
  // Upstream applyEntrance: scale about the clip box centre, then the
  // dy offset (a fraction of render height, positive = down) outside
  // that scale. Opacity multiplies in at the draw sites.
  const applyEntrance = (g: Ctx2D): void => {
    if (!entranceActive || entranceState === null) return;
    g.translate(0, entranceState.dy * logicalHeight);
    g.translate(boxCenterX, centerY);
    g.scale(entranceState.scale, entranceState.scale);
    g.translate(-boxCenterX, -centerY);
  };

  const tiltX = clip.titleTiltXDeg ?? 0;
  const tiltY = clip.titleTiltYDeg ?? 0;
  const tilted = tiltX !== 0 || tiltY !== 0;
  const useLayer = clip.titleFillMode !== undefined || tilted;

  // Solid styling pass, parameterized by target so it can draw straight to
  // the canvas or onto a layer that tilt/blur will then compose.
  const drawSolid = (g: Ctx2D): void => {
    g.save();
    g.globalAlpha = clip.opacity * (entranceActive && entranceState !== null ? entranceState.opacity : 1);
    applyEntrance(g);
    g.font = font;
    applyTracking(g);
    // Variable-font axes (#50): any loaded variable font responds; a
    // non-variable font ignores unknown axes harmlessly. The cast is only
    // because this TS lib predates the property — every Electron Chromium
    // supports fontVariationSettings.
    const variationSettings = titleVariationSettings(clip);
    if (variationSettings) {
      (g as Ctx2D & { fontVariationSettings: string }).fontVariationSettings = variationSettings;
    }

    if (clip.titleBackgroundColor) {
      let maxW = 0;
      for (const line of textLines) {
        const m = g.measureText(line);
        if (m.width > maxW) maxW = m.width;
      }
      const pad = Math.round(clip.titleBackgroundPadding ?? TITLE_BACKGROUND_PADDING_DEFAULT);
      const blockH = textLines.length * fontSize * 1.2 + (textLines.length - 1) * lineSpacing;
      g.fillStyle = clip.titleBackgroundColor;
      g.fillRect(
        titleTextLeftPx(anchorX, align, maxW) - pad,
        centerY - blockH / 2 - pad,
        maxW + pad * 2,
        blockH + pad * 2,
      );
    }

    // Drop shadow (#330): set AFTER the background box and before stroke/fill,
    // mirroring upstream TextFrameRenderer (drawBox first, then the context
    // shadow), so the shadow falls from the glyphs/outline only. Canvas
    // shadow offsets are y-down, so upstream's offsetY maps directly.
    // g.save()/restore() around drawSolid clears it afterwards.
    if (shadow.enabled) {
      g.shadowColor = shadow.color;
      g.shadowOffsetX = shadow.offsetX * shadowScale;
      g.shadowOffsetY = shadow.offsetY * shadowScale;
      g.shadowBlur = shadow.blur * shadowScale;
    }
    g.fillStyle = clip.titleColor ?? '#ffffff';
    g.textBaseline = 'middle';

    // Per-word presets (upstream renderPerWord): draw each token at its
    // pen position in three passes — highlight blocks, stroke undercoat,
    // fill — so no later word's outline paints over an earlier fill.
    // Pen x is the line's measured left plus the measured prefix, the
    // canvas analogue of upstream's CTLine offsets; token timings are
    // upstream's even-split fallback (no stored word timings yet).
    if (perWordActive && relFrame !== undefined) {
      const fullText = textLines.join('\n');
      const tokens = titleWordTokens(fullText);
      const timings = evenTitleWordTimings(fullText, clip.durationFrames);
      const baseColor = parseTitleTextAnimationColor(g.fillStyle as string)
        ?? { r: 1, g: 1, b: 1, a: 1 };
      interface Placement {
        text: string; penX: number; y: number; width: number;
        state: TitleTextAnimationWordState;
      }
      const placements: Placement[] = [];
      let lineStart = 0;
      for (const [lineIndex, line] of textLines.entries()) {
        const y = centerY + (lineIndex - (textLines.length - 1) / 2) * lineH;
        const lineLeft = titleTextLeftPx(anchorX, align, g.measureText(line).width);
        for (const [tokenIndex, token] of tokens.entries()) {
          if (token.start < lineStart || token.start >= lineStart + line.length) continue;
          const state = titleTextAnimationWordState(
            textAnimation, timings[tokenIndex]!, timings[tokenIndex + 1] ?? null, relFrame, baseColor,
          );
          if (state.opacity <= 0) continue;
          const penX = lineLeft
            + g.measureText(line.slice(0, token.start - lineStart)).width;
          placements.push({
            text: token.text, penX, y, state,
            width: g.measureText(token.text).width,
          });
        }
        lineStart += line.length + 1;
      }
      const withToken = (placement: Placement, draw: () => void): void => {
        g.save();
        g.globalAlpha = clip.opacity * placement.state.opacity;
        if (placement.state.dy !== 0) g.translate(0, placement.state.dy * fontSize);
        if (placement.state.scale !== 1) {
          const cx = placement.penX + placement.width / 2;
          const cy = placement.y + fontSize * 0.35;
          g.translate(cx, cy);
          g.scale(placement.state.scale, placement.state.scale);
          g.translate(-cx, -cy);
        }
        draw();
        g.restore();
      };
      g.textAlign = 'left';
      for (const placement of placements) {
        const bg = placement.state.bgColor;
        if (bg === null || bg.a <= 0.001) continue;
        withToken(placement, () => {
          const padX = fontSize * 0.18;
          const padY = fontSize * 0.1;
          const rectH = fontSize * 1.2 + padY * 2;
          g.fillStyle = titleTextAnimationRgbaCss(bg);
          const roundRect = (g as Ctx2D & { roundRect?: unknown }).roundRect;
          if (typeof roundRect === 'function') {
            g.beginPath();
            (g as Ctx2D & { roundRect: (x: number, y: number, w: number, h: number, r: number) => void })
              .roundRect(placement.penX - padX, placement.y - rectH / 2, placement.width + padX * 2, rectH, fontSize * 0.12);
            g.fill();
          } else {
            g.fillRect(placement.penX - padX, placement.y - rectH / 2, placement.width + padX * 2, rectH);
          }
        });
      }
      if (clip.titleStrokeWidth && clip.titleStrokeWidth > 0 && clip.titleStrokeColor) {
        g.strokeStyle = clip.titleStrokeColor;
        g.lineWidth = clip.titleStrokeWidth * 2; // canvas strokes centered
        g.lineJoin = 'round';
        for (const placement of placements) {
          withToken(placement, () => g.strokeText(placement.text, placement.penX, placement.y));
        }
      }
      for (const placement of placements) {
        withToken(placement, () => {
          g.fillStyle = titleTextAnimationRgbaCss(placement.state.color);
          g.fillText(placement.text, placement.penX, placement.y);
        });
      }
    } else if (typewriterActive && relFrame !== undefined) {
      // Typewriter (upstream renderTypewriter): draw only the visible
      // substring (plus caret), keeping the full text's line slots so
      // the block does not recenter as glyphs appear. Line x uses the
      // static path's anchor math (#157/#509): each line starts where
      // its settled line starts (titleTextLeftPx over the FULL line
      // width), so the final frame lands exactly on the static
      // placement for center/right alignment too, and partial lines
      // grow rightward in place like upstream's left anchor.
      const visible = titleTypewriterVisibleText(
        textLines.join('\n'), clip.durationFrames, relFrame,
      );
      const visibleLines = visible.split('\n');
      const lineStartX = (i: number, line: string): number =>
        titleTextLeftPx(anchorX, align, g.measureText(textLines[i] ?? line).width);
      g.textAlign = 'left';
      if (clip.titleStrokeWidth && clip.titleStrokeWidth > 0 && clip.titleStrokeColor) {
        g.strokeStyle = clip.titleStrokeColor;
        g.lineWidth = clip.titleStrokeWidth * 2; // canvas strokes centered
        g.lineJoin = 'round';
        for (const [i, line] of visibleLines.entries()) {
          const y = centerY + (i - (textLines.length - 1) / 2) * lineH;
          g.strokeText(line, lineStartX(i, line), y);
        }
      }
      for (const [i, line] of visibleLines.entries()) {
        const y = centerY + (i - (textLines.length - 1) / 2) * lineH;
        g.fillText(line, lineStartX(i, line), y);
      }
    } else {
      g.textAlign = align;
      if (clip.titleStrokeWidth && clip.titleStrokeWidth > 0 && clip.titleStrokeColor) {
        g.strokeStyle = clip.titleStrokeColor;
        g.lineWidth = clip.titleStrokeWidth * 2; // canvas strokes centered
        g.lineJoin = 'round';
        for (const [i, line] of textLines.entries()) {
          const y = centerY + (i - (textLines.length - 1) / 2) * lineH;
          g.strokeText(line, anchorX, y);
        }
      }
      for (const [i, line] of textLines.entries()) {
        const y = centerY + (i - (textLines.length - 1) / 2) * lineH;
        g.fillText(line, anchorX, y);
      }
    }
    g.restore();
  };

  const withBlur = (draw: () => void): void => {
    if (blur !== null) ctx.filter = `blur(${blur}px)`;
    draw();
    if (blur !== null) ctx.filter = 'none';
  };

  if (!useLayer) {
    withBlur(() => drawSolid(ctx));
    if (offset) ctx.restore();
    return;
  }

  // ── layer path: fill modes and/or tilt ────────────────────────────────────
  const { canvas: layer, ctx: lctx } = makeLayer(settings.width, settings.height);
  // Layer content is drawn in logical coords under the same offset, so
  // pixels outside the logical frame survive into the padded raster
  // (the solid path gets this from the entry translate on ctx itself).
  if (offset) lctx.translate(offsetX, offsetY);
  lctx.font = font;
  lctx.textBaseline = 'middle';
  // Tracking carries into the footage erase / inverted silhouette too, so
  // the baked layer measures and erases the same glyphs preview shows.
  // Shadow deliberately does not apply here: footage glyphs are holes (a
  // shadow would erase shadow, not cast one) and upstream inverted fill
  // ignores shadow entirely.
  applyTracking(lctx);

  // Entrance presets compose with the layer modes below (the whole
  // raster transforms, upstream-style); per-word and typewriter states
  // do not — erase/silhouette glyphs stay whole-line.
  if (clip.titleFillMode === 'footage') {
    lctx.save();
    if (entranceActive && entranceState !== null) {
      lctx.globalAlpha = entranceState.opacity;
      applyEntrance(lctx);
    }
    // Matte band in the TEXT color (upstream #530: the text color is the
    // matte, black only as the entry default applyTitleFillMode stamps
    // when entering footage with no explicit color), then erase the
    // glyphs so overlaying leaves footage in the letterforms. Preview
    // and the export baker share this drawTitle, so both agree; the
    // drawtext fallback never sees footage (isAdvancedTitle bakes it).
    const bg = titleFootageMatteColor(clip);
    let maxW = 0;
    for (const line of textLines) {
      const m = lctx.measureText(line);
      if (m.width > maxW) maxW = m.width;
    }
    const pad = Math.round(clip.titleBackgroundPadding ?? TITLE_BACKGROUND_PADDING_DEFAULT);
    const blockH = textLines.length * fontSize * 1.2 + (textLines.length - 1) * lineSpacing;
    lctx.fillStyle = bg;
    lctx.fillRect(titleTextLeftPx(anchorX, align, maxW) - pad, centerY - blockH / 2 - pad, maxW + pad * 2, blockH + pad * 2);
    lctx.globalCompositeOperation = 'destination-out';
    // Erase at FULL strength regardless of entrance alpha: upstream
    // transforms the finished raster (matte and holes together), so
    // glyphs stay transparent holes. Erasing at entrance opacity 0.5
    // would leave half the matte alpha (0.25) inside the glyphs.
    lctx.globalAlpha = 1;
    lctx.fillStyle = '#ffffff';
    lctx.textAlign = align;
    for (const [i, line] of textLines.entries()) {
      lctx.fillText(line, anchorX, centerY + (i - (textLines.length - 1) / 2) * lineH);
    }
    lctx.restore();
  } else if (clip.titleFillMode === 'inverted') {
    // Inverted: opaque white silhouette; the export graph difference-blends
    // it, and preview mirrors that with the same composite operation below.
    lctx.save();
    if (entranceActive && entranceState !== null) {
      lctx.globalAlpha = entranceState.opacity;
      applyEntrance(lctx);
    }
    lctx.fillStyle = '#ffffff';
    lctx.textAlign = align;
    for (const [i, line] of textLines.entries()) {
      lctx.fillText(line, anchorX, centerY + (i - (textLines.length - 1) / 2) * lineH);
    }
    lctx.restore();
  } else {
    drawSolid(lctx);
  }

  // Inverted fill (upstream #525) inverts whatever is underneath the
  // glyphs. Only the live canvas preview difference-blends here (see
  // TitleRasterOptions.differenceBlendInverted); the bake and GPU-raster
  // callers keep the silhouette above and blend it downstream. The
  // blend is full-strength regardless of clip opacity: export's
  // blend filter reads the silhouette RGB planes while its aa/fade
  // stages scale only the alpha plane, so delivery inverts even at
  // opacity 0 — weighting this draw by globalAlpha would preview a
  // half-inversion export never makes.
  const invertedDifference = clip.titleFillMode === 'inverted'
    && raster?.differenceBlendInverted === true;

  if (tilted) {
    // Project through the same corner math upstream's TextTiltGeometry uses,
    // pivoting on the clip box center over a full-canvas raster.
    // Corners stay on the LOGICAL rect: strips extrapolate this same
    // bilinear patch into the padding (see drawLayerWithTilt), so
    // interior placement matches the unpadded preview exactly while
    // peak glyphs outside the logical frame still survive the tilt.
    const corners = titleTiltCorners(
      { minX: 0, minY: 0, maxX: logicalWidth, maxY: logicalHeight },
      { x: boxCenterX, y: centerY },
      tiltX,
      tiltY,
      { width: logicalWidth, height: logicalHeight },
    );
    if (invertedDifference) {
      // Difference is not idempotent: strips can overlap slightly at
      // seams, so composite them onto an intermediate once (source-over)
      // and difference-blend that single layer over the target.
      const { canvas: tiltedLayer, ctx: tiltedCtx } = makeLayer(settings.width, settings.height);
      if (offset) tiltedCtx.translate(offsetX, offsetY);
      drawLayerWithTilt(
        tiltedCtx, layer, corners, logicalWidth, logicalHeight, offsetX, offsetY,
        settings.width, settings.height,
      );
      ctx.save();
      ctx.globalCompositeOperation = 'difference';
      ctx.drawImage(tiltedLayer, -offsetX, -offsetY);
      ctx.restore();
    } else {
      drawLayerWithTilt(
        ctx, layer, corners, logicalWidth, logicalHeight, offsetX, offsetY,
        settings.width, settings.height,
      );
    }
    if (offset) ctx.restore();
    return;
  }

  // Under the entry translate, drawing the padded layer at -offset puts
  // logical coords back at raster logical+offset positions.
  withBlur(() => {
    if (!invertedDifference) {
      ctx.drawImage(layer, -offsetX, -offsetY);
      return;
    }
    ctx.save();
    ctx.globalCompositeOperation = 'difference';
    ctx.drawImage(layer, -offsetX, -offsetY);
    ctx.restore();
  });
  if (offset) ctx.restore();
}
