import { describe, it, expect } from 'vitest';
import { MAX_CANVAS_EDGE } from '../project/aspect-ratio';
import { HISTOGRAM_BINS, histogramSampleSize, samplePreviewHistogram } from './histogram';

const solid = (r: number, g: number, b: number, a = 255) => Uint8ClampedArray.of(r, g, b, a);
const spike = (at: number) => Array.from({ length: HISTOGRAM_BINS }, (_, i) => i === at ? 1 : 0);

describe('bounded composited preview histogram', () => {
  it.each([
    [255, 0, 0, 54], [0, 255, 0, 182], [0, 0, 255, 18],
    [128, 128, 128, 128], [255, 255, 255, 255], [0, 0, 0, 0],
  ])('measures solid RGB %s/%s/%s with Rec.709 Y=%s', (red, green, blue, luma) => {
    expect(samplePreviewHistogram(solid(red, green, blue), 1, 1)).toEqual({
      y: spike(luma), r: spike(red), g: spike(green), b: spike(blue),
    });
  });
  it('normalizes all four arrays against one shared peak', () => {
    const pixels = Uint8Array.of(255, 0, 0, 255, 255, 0, 0, 255,
      255, 0, 0, 255, 0, 255, 0, 255);
    const h = samplePreviewHistogram(pixels, 2, 2)!;
    expect(h.r[255]).toBe(.75);
    expect(h.r[0]).toBe(.25);
    expect(h.g[0]).toBe(.75);
    expect(h.g[255]).toBe(.25);
    expect(h.b).toEqual(spike(0));
    expect(h.y[54]).toBe(.75);
    expect(h.y[182]).toBe(.25);
    expect([h.y, h.r, h.g, h.b].every(bins => bins.length === HISTOGRAM_BINS && bins.every(v => Number.isFinite(v) && v >= 0 && v <= 1))).toBe(true);
  });
  it('does not confuse opaque black with the transparent no-layer sentinel', () => {
    expect(samplePreviewHistogram(new Uint8Array(16), 2, 2)).toBeNull();
    expect(samplePreviewHistogram(solid(255, 4, 99, 0), 1, 1)).toBeNull();
    expect(samplePreviewHistogram(solid(0, 0, 0), 1, 1)?.y).toEqual(spike(0));
  });
  it('composites straight alpha over black and counts transparent margins', () => {
    const pixels = Uint8Array.of(255, 0, 0, 128, 255, 255, 255, 0);
    const before = pixels.slice();
    const h = samplePreviewHistogram(pixels, 2, 1)!;
    expect(h.r[128]).toBe(.5);
    expect(h.r[0]).toBe(.5);
    expect(h.y[27]).toBe(.5);
    expect(h.y[0]).toBe(.5);
    expect(h.g).toEqual(spike(0));
    expect(h.b).toEqual(spike(0));
    expect(pixels).toEqual(before);
  });
  it('honors view bounds and Buffer inputs', () => {
    const view = Buffer.from([99, 99, 99, 99, 0, 255, 0, 255, 55, 55, 55, 55]).subarray(4, 8);
    expect(samplePreviewHistogram(view, 1, 1)?.y).toEqual(spike(182));
  });
  it.each([[0, 1], [-1, 2], [1.5, 2], [NaN, 1], [1, Infinity], [MAX_CANVAS_EDGE + 1, 1], [Number.MAX_SAFE_INTEGER, 1]])(
    'rejects invalid dimensions %s×%s', (width, height) => {
      expect(histogramSampleSize(width, height)).toBeNull();
      expect(samplePreviewHistogram(new Uint8Array(4), width, height)).toBeNull();
    },
  );
  it('rejects short/oversized RGBA and non-byte views', () => {
    expect(samplePreviewHistogram(new Uint8Array(3), 1, 1)).toBeNull();
    expect(samplePreviewHistogram(new Uint8Array(5), 1, 1)).toBeNull();
    expect(samplePreviewHistogram(new Float32Array(4) as unknown as Uint8Array, 1, 1)).toBeNull();
  });
  it('bounds the grid without allocating 8K frames and preserves aspect', () => {
    expect(histogramSampleSize(7680, 4320)).toEqual({ width: 320, height: 180 });
    expect(histogramSampleSize(4320, 7680)).toEqual({ width: 101, height: 180 });
    expect(histogramSampleSize(8192, 8192)).toEqual({ width: 180, height: 180 });
    expect(histogramSampleSize(2, 1)).toEqual({ width: 2, height: 1 });
    expect(histogramSampleSize(1, 8192)).toEqual({ width: 1, height: 180 });
  });
  it('samples the center of each fitted grid cell deterministically', () => {
    const pixels = new Uint8Array(640 * 2 * 4);
    for (let py = 0; py < 2; py++) for (let px = 0; px < 640; px++) {
      const i = (py * 640 + px) * 4;
      pixels.set(py === 1 && px % 2 === 1 ? [255, 0, 0, 255] : [0, 255, 0, 255], i);
    }
    expect(histogramSampleSize(640, 2)).toEqual({ width: 320, height: 1 });
    expect(samplePreviewHistogram(pixels, 640, 2)?.y).toEqual(spike(54));
  });
});
