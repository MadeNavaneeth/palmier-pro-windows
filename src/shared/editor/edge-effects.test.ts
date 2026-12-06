import { hasEdgeEffects, clampEdgeValue, buildEdgeGeqExpr, applyEdgeEffectsToRgba } from './edge-effects';
import type { Clip } from '../types/project';

function makeClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c1',
    trackId: 't1',
    type: 'video',
    assetId: 'a1',
    startFrame: 0,
    outPoint: 120,
    durationFrames: 120,
    inPoint: 0,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scaleX: 1,
    scaleY: 1,
    anchorX: 960,
    anchorY: 540,
    rotation: 0,
    opacity: 1,
    volume: 1,
    muted: false,
    ...overrides,
  };
}

describe('hasEdgeEffects', () => {
  it('returns false when both fields are absent', () => {
    expect(hasEdgeEffects(makeClip())).toBe(false);
  });

  it('returns false when both are zero', () => {
    expect(hasEdgeEffects(makeClip({ edgeRounding: 0, edgeSoftness: 0 }))).toBe(false);
  });

  it('returns true when edgeRounding > 0', () => {
    expect(hasEdgeEffects(makeClip({ edgeRounding: 0.5 }))).toBe(true);
  });

  it('returns true when edgeSoftness > 0', () => {
    expect(hasEdgeEffects(makeClip({ edgeSoftness: 1 }))).toBe(true);
  });

  it('returns true when both are positive', () => {
    expect(hasEdgeEffects(makeClip({ edgeRounding: 0.1, edgeSoftness: 0.2 }))).toBe(true);
  });
});

describe('clampEdgeValue', () => {
  it('returns 0 for undefined', () => {
    expect(clampEdgeValue(undefined)).toBe(0);
  });

  it('returns 0 for NaN', () => {
    expect(clampEdgeValue(NaN)).toBe(0);
  });

  it('returns 0 for Infinity', () => {
    expect(clampEdgeValue(Infinity)).toBe(0);
  });

  it('returns 0 for negative values', () => {
    expect(clampEdgeValue(-5)).toBe(0);
  });

  it('clamps to 1', () => {
    expect(clampEdgeValue(1.5)).toBe(1);
  });

  it('passes through valid values', () => {
    expect(clampEdgeValue(0)).toBe(0);
    expect(clampEdgeValue(0.5)).toBe(0.5);
    expect(clampEdgeValue(1)).toBe(1);
  });
});

describe('buildEdgeGeqExpr', () => {
  it('returns passthrough when both values are zero', () => {
    expect(buildEdgeGeqExpr(0, 0, 1920, 1080)).toBe('alpha(X,Y)');
  });

  it('returns a non-empty string when rounding > 0', () => {
    const expr = buildEdgeGeqExpr(0.5, 0, 1920, 1080);
    expect(expr).toBeTruthy();
    expect(expr).not.toBe('alpha(X,Y)');
  });

  it('returns a non-empty string when softness > 0', () => {
    const expr = buildEdgeGeqExpr(0, 0.5, 1920, 1080);
    expect(expr).toBeTruthy();
    expect(expr).not.toBe('alpha(X,Y)');
  });

  it('returns a non-empty string when both > 0', () => {
    const expr = buildEdgeGeqExpr(0.3, 0.2, 1920, 1080);
    expect(expr).toBeTruthy();
    expect(expr).not.toBe('alpha(X,Y)');
  });

  it('includes FFmpeg symbols W and H in the expression', () => {
    const expr = buildEdgeGeqExpr(0.5, 0, 1920, 1080);
    expect(expr).toContain('W');
    expect(expr).toContain('H');
    expect(expr).toContain('X');
    expect(expr).toContain('Y');
  });

  it('uses pixel-appropriate radius for 1920x1080 with rounding=0.5', () => {
    // radius = 0.5 * min(1920, 1080) * 0.5 = 0.5 * 540 = 270
    const expr = buildEdgeGeqExpr(0.5, 0, 1920, 1080);
    expect(expr).toContain('270');
  });

  it('uses pixel-appropriate radius for 1080x1920 (portrait) with rounding=1', () => {
    // radius = 1 * min(1080, 1920) * 0.5 = 540
    const expr = buildEdgeGeqExpr(1, 0, 1080, 1920);
    expect(expr).toContain('540');
  });
});


// --- Differential + performance guards -------------------------------------
//
// applyEdgeEffectsToRgba runs on every decoded preview frame, so its loop is
// optimized (row-invariant geometry hoisted, fully-covered interior skipped
// without the sqrt). The reference below is the pre-optimization
// implementation, kept verbatim so the optimizations are checked
// bit-for-bit.

function applyEdgeEffectsToRgbaReference(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  edgeRounding: number | undefined,
  edgeSoftness: number | undefined,
): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return;
  const extent = Math.min(
    Number.isFinite(width) && width > 0 ? width : 1,
    Number.isFinite(height) && height > 0 ? height : 1,
  );
  const radius = clampEdgeValue(edgeRounding) * extent * 0.5;
  const softness = clampEdgeValue(edgeSoftness) * extent * 0.5;
  if (radius <= 0 && softness <= 0) return;

  const centerX = (width - 1) / 2;
  const centerY = (height - 1) / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const alpha = data[index + 3];
      if (alpha === 0) continue;
      const qx = Math.abs(x - centerX) - (centerX - radius);
      const qy = Math.abs(y - centerY) - (centerY - radius);
      const distance = Math.sqrt(Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2)
        + Math.min(Math.max(qx, qy), 0)
        - radius;
      const coverage = softness <= 0
        ? (distance <= 0 ? 1 : 0)
        : Math.min(1, Math.max(0, -distance / softness));
      if (coverage === 1) continue;
      data[index + 3] = Math.round(alpha * coverage);
    }
  }
}

/** Deterministic PRNG so a failure is reproducible from the seed. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return -1;
}

describe('applyEdgeEffectsToRgba differential (optimized vs reference)', () => {
  const SIZES: Array<[number, number]> = [[1, 1], [2, 3], [17, 5], [64, 36], [120, 1]];
  const SETTINGS: Array<[number | undefined, number | undefined]> = [
    [0.5, 0],
    [0, 0.25],
    [0.3, 0.2],
    [1, 1],
    [0.01, 0.005],
    [0.5, 0.5],
    [undefined, 0.2],
    [0.2, undefined],
    [1.5, -1],
    [0, 0],
  ];

  it('matches the reference bit-for-bit on random frames', () => {
    for (const [width, height] of SIZES) {
      for (const [rounding, softness] of SETTINGS) {
        const random = mulberry32(width * 7919 + height * 104729 + (rounding ?? 0) * 1e6);
        const source = new Uint8Array(width * height * 4);
        for (let i = 0; i < source.length; i += 4) {
          source[i] = Math.floor(random() * 256);
          source[i + 1] = Math.floor(random() * 256);
          source[i + 2] = Math.floor(random() * 256);
          const alphaRoll = random();
          source[i + 3] = alphaRoll < 0.1 ? 0 : alphaRoll < 0.2 ? Math.floor(random() * 256) : 255;
        }

        const fast = new Uint8Array(source);
        const reference = new Uint8Array(source);
        applyEdgeEffectsToRgba(fast, width, height, rounding, softness);
        applyEdgeEffectsToRgbaReference(reference, width, height, rounding, softness);
        expect(
          firstDifference(fast, reference),
          `Uint8Array ${width}x${height} rounding=${rounding} softness=${softness}`,
        ).toBe(-1);

        const fastClamped = new Uint8ClampedArray(source);
        const referenceClamped = new Uint8ClampedArray(source);
        applyEdgeEffectsToRgba(fastClamped, width, height, rounding, softness);
        applyEdgeEffectsToRgbaReference(referenceClamped, width, height, rounding, softness);
        expect(
          firstDifference(fastClamped, referenceClamped),
          `Uint8ClampedArray ${width}x${height} rounding=${rounding} softness=${softness}`,
        ).toBe(-1);
      }
    }
  });

  it('stays fast on a 1080p frame', () => {
    const WIDTH = 1920;
    const HEIGHT = 1080;
    const data = new Uint8Array(WIDTH * HEIGHT * 4);
    const random = mulberry32(42);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = Math.floor(random() * 256);
      data[i + 1] = Math.floor(random() * 256);
      data[i + 2] = Math.floor(random() * 256);
      data[i + 3] = 255;
    }

    const started = performance.now();
    applyEdgeEffectsToRgba(data, WIDTH, HEIGHT, 0.3, 0.2);
    const elapsedMs = performance.now() - started;

    // ~25 ms on a developer machine; 2 s leaves ~100x headroom for a loaded
    // CI box while still catching an accidental quadratic regression.
    expect(elapsedMs).toBeLessThan(2000);
  });
});
