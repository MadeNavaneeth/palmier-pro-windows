import type { Clip } from '../types/project';

/** Clamp an edge effect value to its persisted 0–1 domain. */
export function clampEdgeValue(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return 0;
  return Math.min(1, Math.max(0, value ?? 0));
}

/** Return whether a clip has an active edge mask. */
export function hasEdgeEffects(clip: Clip): boolean {
  return clampEdgeValue(clip.edgeRounding) > 0 || clampEdgeValue(clip.edgeSoftness) > 0;
}

/**
 * Resolve the pixel geometry used by both the export expression and the
 * main-process preview mask. Keeping this in one place is important: the
 * normalized controls are interpreted against the shorter frame edge, not
 * independently by each renderer.
 */
function edgeMaskGeometry(
  edgeRounding: number,
  edgeSoftness: number,
  canvasWidth: number,
  canvasHeight: number,
): { radius: number; softness: number } {
  const extent = Math.min(
    Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 1,
    Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 1,
  );
  return {
    radius: clampEdgeValue(edgeRounding) * extent * 0.5,
    softness: clampEdgeValue(edgeSoftness) * extent * 0.5,
  };
}

/**
 * Alpha coverage for one pixel from its rounded-rectangle q components,
 * matching the FFmpeg `geq` edge expression. `qx`/`qy` are the same values
 * `roundedRectDistance` uses: |x - centerX| - (centerX - radius) and the y
 * counterpart.
 */
function edgeCoverageFromQ(qx: number, qy: number, radius: number, softness: number): number {
  const distance = Math.sqrt(Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2)
    + Math.min(Math.max(qx, qy), 0)
    - radius;
  if (softness <= 0) return distance <= 0 ? 1 : 0;
  return Math.min(1, Math.max(0, -distance / softness));
}

/** Build a FFmpeg geq alpha expression for the rounded and softened edge mask. */
export function buildEdgeGeqExpr(
  edgeRounding: number,
  edgeSoftness: number,
  canvasWidth: number,
  canvasHeight: number,
): string {
  const { radius, softness } = edgeMaskGeometry(edgeRounding, edgeSoftness, canvasWidth, canvasHeight);
  if (radius <= 0 && softness <= 0) return 'alpha(X,Y)';

  const formatNumber = (value: number): string => value.toPrecision(15);
  const radiusText = formatNumber(radius);
  const softnessText = formatNumber(softness);
  const qx = `abs(X-(W-1)/2)-((W-1)/2-${radiusText})`;
  const qy = `abs(Y-(H-1)/2)-((H-1)/2-${radiusText})`;
  const distance =
    `sqrt(pow(max(${qx},0),2)+pow(max(${qy},0),2))+min(max(${qx},${qy}),0)-${radiusText}`;
  const coverage = softness > 0
    ? `clip(-(${distance})/${softnessText},0,1)`
    : `if(lte(${distance},0),1,0)`;

  return `alpha(X,Y)*${coverage}`;
}

/**
 * Apply the rounded/soft edge mask to decoded RGBA in place.
 *
 * This is the Node-side counterpart to `buildEdgeGeqExpr`: it uses the same
 * rounded-rectangle signed distance and the same alpha multiplication, so
 * the live main-process preview follows the export filter. The softness term
 * is the radial/edge falloff between the rounded boundary and its interior;
 * source RGB and alpha outside the mask are never recomputed.
 *
 * The caller is expected to guard this with `hasEdgeEffects(clip)`. The
 * geometry guard here is still useful for direct callers and keeps the
 * identity case free of writes.
 */
export function applyEdgeEffectsToRgba(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  edgeRounding: number | undefined,
  edgeSoftness: number | undefined,
): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return;
  const { radius, softness } = edgeMaskGeometry(
    edgeRounding ?? 0,
    edgeSoftness ?? 0,
    width,
    height,
  );
  if (radius <= 0 && softness <= 0) return;

  // Loops below are the same expression as roundedRectDistance, with the
  // frame constants hoisted: qx = |x - centerX| - (centerX - radius) and the
  // y counterpart, evaluated identically so the distance is bit-identical.
  const centerX = (width - 1) / 2;
  const centerY = (height - 1) / 2;
  const cornerX = centerX - radius;
  const cornerY = centerY - radius;
  // With qx <= interior and qy <= interior (interior capped at 0, so both
  // are <= 0), the distance is max(qx, qy) - radius <= interior - radius,
  // which is <= -softness: -radius <= -softness when softness >= radius, and
  // interior = radius - softness otherwise. The coverage is then exactly 1
  // (for softness 0, distance <= -radius < 0 also yields 1), so skipping the
  // pixel is identical to the coverage === 1 early exit below, without the
  // sqrt. Capping at 0 matters: a positive q makes the sqrt term positive,
  // and sqrt(qx^2 + qy^2) can exceed max(qx, qy).
  const interior = Math.min(radius - softness, 0);

  let index = 0;
  for (let y = 0; y < height; y += 1) {
    const qy = Math.abs(y - centerY) - cornerY;
    for (let x = 0; x < width; x += 1, index += 4) {
      const alpha = data[index + 3];
      if (alpha === 0) continue;
      const qx = Math.abs(x - centerX) - cornerX;
      if (qx <= interior && qy <= interior) continue;
      const coverage = edgeCoverageFromQ(qx, qy, radius, softness);
      if (coverage === 1) continue;
      data[index + 3] = Math.round(alpha * coverage);
    }
  }
}
