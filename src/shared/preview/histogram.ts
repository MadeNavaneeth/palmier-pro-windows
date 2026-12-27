import { MAX_CANVAS_EDGE } from '../project/aspect-ratio';

export const HISTOGRAM_BINS = 256;
const SAMPLE_WIDTH = 320;
const SAMPLE_HEIGHT = 180;
export interface PreviewHistogram {
  readonly y: readonly number[];
  readonly r: readonly number[];
  readonly g: readonly number[];
  readonly b: readonly number[];
}

/** Aspect-fitted, bounded point-sampling grid. */
export function histogramSampleSize(width: number, height: number): { width: number; height: number } | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1 || width > MAX_CANVAS_EDGE || height > MAX_CANVAS_EDGE) return null;
  const scale = Math.min(1, SAMPLE_WIDTH / width, SAMPLE_HEIGHT / height);
  return {
    width: Math.max(1, Math.min(SAMPLE_WIDTH, Math.floor(width * scale))),
    height: Math.max(1, Math.min(SAMPLE_HEIGHT, Math.floor(height * scale))),
  };
}

/**
 * Approximate Y/R/G/B distribution of composited straight RGBA over black.
 * Rec.709 luma and ONE peak normalization across all four channels match
 * the upstream scope convention. A sample without any alpha coverage has
 * no scope (opaque black is data). No full-frame resize/copy or HDR claim.
 */
export function samplePreviewHistogram(
  rgba: Uint8Array | Uint8ClampedArray, width: number, height: number,
): PreviewHistogram | null {
  const grid = histogramSampleSize(width, height);
  if (!grid || (!(rgba instanceof Uint8Array) && !(rgba instanceof Uint8ClampedArray))
    || rgba.length !== width * height * 4) return null;
  const y = new Uint32Array(HISTOGRAM_BINS);
  const r = new Uint32Array(HISTOGRAM_BINS);
  const g = new Uint32Array(HISTOGRAM_BINS);
  const b = new Uint32Array(HISTOGRAM_BINS);
  let hasSampledCoverage = false;
  for (let sy = 0; sy < grid.height; sy++) {
    const py = Math.min(height - 1, Math.floor((sy + 0.5) * height / grid.height));
    for (let sx = 0; sx < grid.width; sx++) {
      const px = Math.min(width - 1, Math.floor((sx + 0.5) * width / grid.width));
      const i = (py * width + px) * 4;
      const alpha = rgba[i + 3]!;
      hasSampledCoverage ||= alpha !== 0;
      const red = Math.round(rgba[i]! * alpha / 255);
      const green = Math.round(rgba[i + 1]! * alpha / 255);
      const blue = Math.round(rgba[i + 2]! * alpha / 255);
      const luma = Math.round((2126 * red + 7152 * green + 722 * blue) / 10000);
      r[red] += 1;
      g[green] += 1;
      b[blue] += 1;
      y[luma] += 1;
    }
  }
  if (!hasSampledCoverage) return null;
  let peak = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) peak = Math.max(peak, y[i]!, r[i]!, g[i]!, b[i]!);
  const normalize = (counts: Uint32Array): number[] => Array.from(counts, (value) => value / peak);
  return { y: normalize(y), r: normalize(r), g: normalize(g), b: normalize(b) };
}
