import { describe, it, expect } from 'vitest';
import {
  applyChromaKey,
  buildChromaKeyFilterChain,
  chromaKeyEquals,
  chromaKeyOf,
  clampChromaValue,
  hasChromaKey,
  hexToRgb,
  mergeChromaKey,
  sanitizeChromaColor,
} from './chroma-key';
import type { ChromaKey } from './chroma-key';
import type { Clip } from '../types/project';

function clip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c1', trackId: 't1', type: 'video', assetId: 'a1',
    startFrame: 0, outPoint: 120, durationFrames: 120, inPoint: 0,
    x: 0, y: 0, width: 1920, height: 1080, scaleX: 1, scaleY: 1,
    anchorX: 960, anchorY: 540, rotation: 0, opacity: 1, volume: 1, muted: false,
    ...overrides,
  };
}

describe('clampChromaValue', () => {
  it('returns 0 for undefined, NaN, Infinity, and negatives', () => {
    expect(clampChromaValue(undefined)).toBe(0);
    expect(clampChromaValue(NaN)).toBe(0);
    expect(clampChromaValue(Infinity)).toBe(0);
    expect(clampChromaValue(-1)).toBe(0);
  });

  it('clamps above 1 down to 1 and passes valid values through', () => {
    expect(clampChromaValue(1.5)).toBe(1);
    expect(clampChromaValue(0.5)).toBe(0.5);
  });
});

describe('sanitizeChromaColor', () => {
  it('lowercases a valid hex color', () => {
    expect(sanitizeChromaColor('#00FF00')).toBe('#00ff00');
  });

  it('falls back to the default for invalid input', () => {
    expect(sanitizeChromaColor(undefined)).toBe('#00ff00');
    expect(sanitizeChromaColor('green')).toBe('#00ff00');
    expect(sanitizeChromaColor('#zzzzzz')).toBe('#00ff00');
    expect(sanitizeChromaColor('#fff')).toBe('#00ff00');
  });
});

describe('hasChromaKey / chromaKeyOf', () => {
  it('is inactive when chromaKey is absent', () => {
    expect(hasChromaKey(clip())).toBe(false);
    expect(chromaKeyOf(clip())).toBeNull();
  });

  it('is inactive when tolerance is exactly 0', () => {
    const c = clip({ chromaKey: { keyColor: '#00ff00', tolerance: 0 } });
    expect(hasChromaKey(c)).toBe(false);
    expect(chromaKeyOf(c)).toBeNull();
  });

  it('resolves defaults for softness and spill when active', () => {
    const c = clip({ chromaKey: { keyColor: '#00ff00', tolerance: 0.2 } });
    expect(chromaKeyOf(c)).toEqual({
      keyColor: '#00ff00', tolerance: 0.2, softness: 0.05, spill: 0.5,
    });
  });
});

describe('chromaKeyEquals', () => {
  it('treats two undefineds as equal and one-sided undefined as unequal', () => {
    expect(chromaKeyEquals(undefined, undefined)).toBe(true);
    expect(chromaKeyEquals({ keyColor: '#00ff00', tolerance: 0.1, softness: 0.05, spill: 0.5 }, undefined)).toBe(false);
  });

  it('compares field-by-field', () => {
    const a = { keyColor: '#00ff00', tolerance: 0.1, softness: 0.05, spill: 0.5 };
    const b = { ...a };
    expect(chromaKeyEquals(a, b)).toBe(true);
    expect(chromaKeyEquals(a, { ...b, tolerance: 0.2 })).toBe(false);
  });
});

describe('mergeChromaKey', () => {
  it('clears (returns undefined) when the merged tolerance is 0', () => {
    expect(mergeChromaKey(undefined, { tolerance: 0 })).toBeUndefined();
    expect(mergeChromaKey({ keyColor: '#00ff00', tolerance: 0.2 }, { tolerance: 0 })).toBeUndefined();
  });

  it('applies defaults on first activation', () => {
    const merged = mergeChromaKey(undefined, { tolerance: 0.15 });
    expect(merged).toEqual({ keyColor: '#00ff00', tolerance: 0.15, softness: 0.05, spill: 0.5 });
  });

  it('preserves untouched fields across a partial update', () => {
    const current = { keyColor: '#0000ff', tolerance: 0.3, softness: 0.1, spill: 0.7 };
    const merged = mergeChromaKey(current, { softness: 0.2 });
    expect(merged).toEqual({ keyColor: '#0000ff', tolerance: 0.3, softness: 0.2, spill: 0.7 });
  });

  it('returns the exact current reference for a true no-op call', () => {
    const current = { keyColor: '#00ff00', tolerance: 0.15, softness: 0.05, spill: 0.5 };
    const merged = mergeChromaKey(current, { tolerance: 0.15 });
    expect(merged).toBe(current);
  });

  it('returns a fresh object (not the current reference) when a value actually changes', () => {
    const current = { keyColor: '#00ff00', tolerance: 0.15, softness: 0.05, spill: 0.5 };
    const merged = mergeChromaKey(current, { tolerance: 0.3 });
    expect(merged).not.toBe(current);
    expect(merged?.tolerance).toBe(0.3);
  });
});

describe('hexToRgb', () => {
  it('parses channel values', () => {
    expect(hexToRgb('#00ff00')).toEqual({ r: 0, g: 255, b: 0 });
    expect(hexToRgb('#ffffff')).toEqual({ r: 255, g: 255, b: 255 });
  });
});

describe('applyChromaKey', () => {
  it('fully keys out an exact match of the key color', () => {
    const pixels = new Uint8ClampedArray([0, 255, 0, 255]); // pure green
    applyChromaKey(pixels, { keyColor: '#00ff00', tolerance: 0.2, softness: 0, spill: 0 });
    expect(pixels[3]).toBe(0);
  });

  it('leaves a far-from-key-color pixel fully opaque', () => {
    const pixels = new Uint8ClampedArray([255, 0, 0, 255]); // pure red
    applyChromaKey(pixels, { keyColor: '#00ff00', tolerance: 0.2, softness: 0, spill: 0 });
    expect(pixels[3]).toBe(255);
  });

  it('feathers a pixel in the softness band to partial alpha', () => {
    // A pixel a small distance from pure key green — with tolerance 0 the
    // inner threshold sits at the key color itself, so this pixel's nonzero
    // distance falls inside the softness band rather than being fully keyed.
    const pixels = new Uint8ClampedArray([40, 255, 40, 255]);
    applyChromaKey(pixels, { keyColor: '#00ff00', tolerance: 0, softness: 0.5, spill: 0 });
    expect(pixels[3]).toBeGreaterThan(0);
    expect(pixels[3]).toBeLessThan(255);
  });

  it('desaturates a partially-keyed green pixel toward luma when spill > 0', () => {
    const pixels = new Uint8ClampedArray([0, 255, 0, 255]);
    applyChromaKey(pixels, { keyColor: '#00ff00', tolerance: 0, softness: 0.5, spill: 1 });
    // Full spill on a partially-keyed pixel should reduce green below 255.
    expect(pixels[1]).toBeLessThan(255);
  });

  it('skips fully transparent pixels without modifying them', () => {
    const pixels = new Uint8ClampedArray([0, 255, 0, 0]);
    applyChromaKey(pixels, { keyColor: '#00ff00', tolerance: 0.5, softness: 0, spill: 1 });
    expect([...pixels]).toEqual([0, 255, 0, 0]);
  });

  it('accepts a Uint8Array (Node Buffer) input', () => {
    const pixels = Buffer.from([0, 255, 0, 255]);
    applyChromaKey(pixels, { keyColor: '#00ff00', tolerance: 0.2, softness: 0, spill: 0 });
    expect(pixels[3]).toBe(0);
  });
});

describe('buildChromaKeyFilterChain', () => {
  it('emits a colorkey filter with the key color as 0x-prefixed hex', () => {
    const chain = buildChromaKeyFilterChain({ keyColor: '#00ff00', tolerance: 0.15, softness: 0.05, spill: 0 });
    expect(chain).toContain('colorkey=color=0x00ff00');
    expect(chain).toContain('similarity=0.150000');
    expect(chain).toContain('blend=0.050000');
  });

  it('never emits a similarity of exactly 0 (FFmpeg rejects it)', () => {
    const chain = buildChromaKeyFilterChain({ keyColor: '#00ff00', tolerance: 0, softness: 0, spill: 0 });
    expect(chain).not.toContain('similarity=0.000000');
  });

  it('omits despill when spill is 0', () => {
    const chain = buildChromaKeyFilterChain({ keyColor: '#00ff00', tolerance: 0.15, softness: 0.05, spill: 0 });
    expect(chain).not.toContain('despill');
  });

  it('adds a green-screen despill for a green key color', () => {
    const chain = buildChromaKeyFilterChain({ keyColor: '#00ff00', tolerance: 0.15, softness: 0.05, spill: 0.5 });
    expect(chain).toContain('despill=type=green');
    expect(chain).toContain('green=-0.500000');
  });

  it('adds a blue-screen despill for a blue key color', () => {
    const chain = buildChromaKeyFilterChain({ keyColor: '#0000ff', tolerance: 0.15, softness: 0.05, spill: 0.5 });
    expect(chain).toContain('despill=type=blue');
    expect(chain).toContain('blue=-0.500000');
  });
});


// --- Differential + performance guards -------------------------------------
//
// applyChromaKey is a hot per-pixel loop (preview compositing and thumbnail
// bake run it on every decoded frame), so it is optimized for the loop body.
// The reference below is the pre-optimization implementation, kept verbatim
// so every optimization can be checked bit-for-bit rather than by eye.

function colorDistanceReference(
  r: number,
  g: number,
  b: number,
  key: { r: number; g: number; b: number },
): number {
  const dr = r - key.r;
  const dg = g - key.g;
  const db = b - key.b;
  return Math.sqrt(dr * dr + dg * dg + db * db) / (255 * Math.sqrt(3));
}

function applyChromaKeyReference(
  pixels: Uint8ClampedArray | Uint8Array,
  key: ChromaKey,
): void {
  const keyRgb = hexToRgb(key.keyColor);
  const inner = key.tolerance;
  const outer = key.tolerance + key.softness;
  const band = outer - inner;

  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const a = pixels[i + 3];
    if (a === 0) continue;

    const distance = colorDistanceReference(r, g, b, keyRgb);
    let coverage = 1; // 1 = fully opaque (unkeyed), 0 = fully keyed out
    if (distance <= inner) {
      coverage = 0;
    } else if (distance < outer && band > 0) {
      coverage = (distance - inner) / band;
    }

    if (key.spill > 0 && coverage < 1) {
      const spillAmount = key.spill * (1 - coverage);
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      pixels[i] = r + (luma - r) * spillAmount;
      pixels[i + 1] = g + (luma - g) * spillAmount;
      pixels[i + 2] = b + (luma - b) * spillAmount;
    }

    pixels[i + 3] = Math.round(a * coverage);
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

const DIFFERENTIAL_KEYS: ChromaKey[] = [
  { keyColor: '#00ff00', tolerance: 0, softness: 0, spill: 0 },
  { keyColor: '#00ff00', tolerance: 0, softness: 0.5, spill: 1 },
  { keyColor: '#00ff00', tolerance: 0.2, softness: 0, spill: 0.5 },
  { keyColor: '#00ff00', tolerance: 0.2, softness: 0.05, spill: 0.5 },
  { keyColor: '#0000ff', tolerance: 0.35, softness: 0.4, spill: 0.75 },
  { keyColor: '#ffffff', tolerance: 1, softness: 1, spill: 1 },
  { keyColor: '#123456', tolerance: 0.5, softness: 0.5, spill: 0.1 },
  { keyColor: '#00ff00', tolerance: 0.000001, softness: 0.000001, spill: 0.5 },
];

describe('applyChromaKey differential (optimized vs reference)', () => {
  const SIZES: Array<[number, number]> = [[1, 1], [3, 2], [17, 5], [64, 36]];

  it('matches the reference bit-for-bit on random frames, both array types', () => {
    for (const key of DIFFERENTIAL_KEYS) {
      for (const [width, height] of SIZES) {
        const random = mulberry32(width * 7919 + height * 104729 + key.tolerance * 1e6);
        const source = new Uint8Array(width * height * 4);
        const keyRgb = hexToRgb(key.keyColor);
        for (let i = 0; i < source.length; i += 4) {
          const roll = random();
          if (roll < 0.35) {
            // Near the key color, to exercise the match and softness band.
            source[i] = Math.max(0, Math.min(255, keyRgb.r + Math.floor(random() * 61) - 30));
            source[i + 1] = Math.max(0, Math.min(255, keyRgb.g + Math.floor(random() * 61) - 30));
            source[i + 2] = Math.max(0, Math.min(255, keyRgb.b + Math.floor(random() * 61) - 30));
          } else {
            source[i] = Math.floor(random() * 256);
            source[i + 1] = Math.floor(random() * 256);
            source[i + 2] = Math.floor(random() * 256);
          }
          const alphaRoll = random();
          source[i + 3] = alphaRoll < 0.1 ? 0 : alphaRoll < 0.2 ? Math.floor(random() * 256) : 255;
        }

        const fast = new Uint8Array(source);
        const reference = new Uint8Array(source);
        applyChromaKey(fast, key);
        applyChromaKeyReference(reference, key);
        expect(firstDifference(fast, reference), `Uint8Array ${width}x${height} ${JSON.stringify(key)}`).toBe(-1);

        const fastClamped = new Uint8ClampedArray(source);
        const referenceClamped = new Uint8ClampedArray(source);
        applyChromaKey(fastClamped, key);
        applyChromaKeyReference(referenceClamped, key);
        expect(
          firstDifference(fastClamped, referenceClamped),
          `Uint8ClampedArray ${width}x${height} ${JSON.stringify(key)}`,
        ).toBe(-1);
      }
    }
  });

  it('matches the reference on the exact key color and threshold boundaries', () => {
    // Pixels exactly at the key color, exactly at the tolerance distance, and
    // just inside/outside the softness band, for a range of keys.
    for (const key of DIFFERENTIAL_KEYS) {
      const keyRgb = hexToRgb(key.keyColor);
      const scale = 255 * Math.sqrt(3);
      const source = new Uint8Array(4 * 6);
      source.set([keyRgb.r, keyRgb.g, keyRgb.b, 255], 0);
      const innerPx = Math.round(key.tolerance * scale);
      source.set([
        Math.min(255, keyRgb.r + innerPx), keyRgb.g, keyRgb.b, 255,
        Math.min(255, keyRgb.r + innerPx + 1), keyRgb.g, keyRgb.b, 255,
        keyRgb.r, Math.min(255, keyRgb.g + Math.round((key.tolerance + key.softness) * scale)), keyRgb.b, 255,
        255 - keyRgb.r, 255 - keyRgb.g, 255 - keyRgb.b, 128,
        0, 0, 0, 0,
      ], 4);
      const fast = new Uint8Array(source);
      const reference = new Uint8Array(source);
      applyChromaKey(fast, key);
      applyChromaKeyReference(reference, key);
      expect(firstDifference(fast, reference), JSON.stringify(key)).toBe(-1);
    }
  });

  it('stays fast on a 1080p frame', () => {
    const WIDTH = 1920;
    const HEIGHT = 1080;
    const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
    const random = mulberry32(42);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = Math.floor(random() * 256);
      pixels[i + 1] = Math.floor(random() * 256);
      pixels[i + 2] = Math.floor(random() * 256);
      pixels[i + 3] = 255;
    }
    const key: ChromaKey = { keyColor: '#00ff00', tolerance: 0.2, softness: 0.05, spill: 0.5 };

    const started = performance.now();
    applyChromaKey(pixels, key);
    const elapsedMs = performance.now() - started;

    // ~25 ms on a developer machine; 2 s leaves ~100x headroom for a loaded
    // CI box while still catching an accidental quadratic or per-pixel
    // allocation regression.
    expect(elapsedMs).toBeLessThan(2000);
  });
});
