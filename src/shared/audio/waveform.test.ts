import { describe, it, expect } from 'vitest';
import { bucketPeaks, slicePeaks } from './waveform';

describe('bucketPeaks', () => {
  it('takes the max of each hop range', () => {
    const peaks = bucketPeaks([0.1, 0.9, 0.2, 0.8, 0.3, 0.7], 3);
    expect(peaks).toEqual([0.9, 0.8, 0.7]);
  });

  it('always returns exactly the requested bucket count', () => {
    expect(bucketPeaks([0.5], 64)).toHaveLength(64);
    expect(bucketPeaks([], 16)).toEqual(new Array(16).fill(0));
  });

  it('clamps values into [0,1]', () => {
    expect(bucketPeaks([-5, 2], 2)).toEqual([0, 1]);
  });
});

describe('slicePeaks', () => {
  const ramp = [0, 0.25, 0.5, 0.75, 1];

  it('returns the full curve for a full-length window', () => {
    expect(slicePeaks(ramp, 0, 1, 5)).toEqual(ramp);
  });

  it('slices to the trimmed window with linear resampling', () => {
    // Middle half of the ramp: values between 0.25 and 0.75.
    const out = slicePeaks(ramp, 0.25, 0.75, 5);
    expect(out[0]).toBeCloseTo(0.25);
    expect(out[4]).toBeCloseTo(0.75);
    expect(out[2]).toBeCloseTo(0.5);
  });


  it('uses peak-preserving equal resolution despite fractional span rounding', () => {
    const source = new Array<number>(256).fill(0);
    source[97] = 1;
    const bars = slicePeaks(source, (13 / 30) / (34 / 30), (30 / 30) / (34 / 30), 128);
    expect(bars).toHaveLength(128);
    expect(Math.max(...bars)).toBe(1);
  });

  it('keeps an off-grid impulse visible at every coarser clip width', () => {
    const source = new Array<number>(256).fill(0);
    source[100] = 1;
    for (const buckets of [1, 8, 16, 32, 180]) {
      const bars = slicePeaks(source, 0, 1, buckets);
      expect(bars).toHaveLength(buckets);
      expect(Math.max(...bars)).toBe(1);
    }
    expect(slicePeaks(source, 0, 1, 8)).toEqual([0, 0, 0, 1, 0, 0, 0, 0]);
  });

  it('takes the largest magnitude, without signed cancellation or invalid heights', () => {
    const source = [0, -0.8, 0.2, NaN, -2, 0.7, Infinity, 0];
    expect(slicePeaks(source, 0, 1, 2)).toEqual([0.8, 1]);
    // Interpolating opposite signs must not invent silence in a finer view.
    expect(slicePeaks([-0.75, 0.75], 0, 1, 3)).toEqual([0.75, 0.75, 0.75]);
  });

  it('includes the clip In bucket and excludes the exact Out and earlier buckets', () => {
    const source = new Array<number>(16).fill(0);
    source[3] = 0.95;
    source[4] = 0.8;
    source[7] = 0.45;
    source[11] = 0.75;
    source[12] = 1;
    expect(slicePeaks(source, 4 / 16, 12 / 16, 2)).toEqual([0.8, 0.75]);
    expect(slicePeaks(source, 4 / 16, 12 / 16, 1)).toEqual([0.8]);
  });

  it('does not leak a trimmed-out peak through rounded fractional source coordinates', () => {
    const source = new Array<number>(43).fill(0);
    source[22] = 0.99;
    source[24] = 0.6;
    source[27] = 0.7;
    source[28] = 1;
    // 23 / 43 * 43 is slightly below 23; 28 / 43 * 43 is slightly above 28.
    expect(slicePeaks(source, 23 / 43, 28 / 43, 2)).toEqual([0.6, 0.7]);
  });

  it('conservatively retains cached buckets that partially overlap a bar or trim boundary', () => {
    const source = [1, 1, 0.4, 0.3, 0.8, 0.2, 0.6, 1];
    // Bucket 4 straddles the 4.5 boundary between the two displayed bars.
    expect(slicePeaks(source, 2.25 / 8, 6.75 / 8, 2)).toEqual([0.8, 0.8]);
    // A single bar still covers its entire window rather than sampling at In.
    expect(slicePeaks(source, 5.75 / 8, 6.25 / 8, 1)).toEqual([0.6]);
  });

  it('pads empty sources and clamps inverted windows', () => {
    expect(slicePeaks([], 0, 1, 8)).toHaveLength(8);
    expect(slicePeaks(ramp, 0.8, 0.2, 3).every((v) => v >= 0 && v <= 1)).toBe(true);
  });
});
