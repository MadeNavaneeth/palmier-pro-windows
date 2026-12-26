/**
 * Coverage for the title-preview rasterization contract (title-preview
 * GPU-parity fix). No real OffscreenCanvas exists in the vitest node
 * environment, so these stub the global with a minimal fake that records
 * getImageData calls -- enough to pin the geometry contract (box-cropped vs
 * full-canvas, and the returned x/y) without rendering real pixels.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createEmptyProject, type Clip } from '../../shared/types/project';
import { rasterizeTitle, visibleTitleRasters, clearTitleRasterCache, TITLE_RASTER_CACHE_MAX_BYTES } from './title-raster-cache';

interface ImageDataCall {
  x: number;
  y: number;
  w: number;
  h: number;
}

class FakeContext {
  getImageDataCalls: ImageDataCall[] = [];
  font = '';
  fillStyle = '';
  strokeStyle = '';
  textAlign = 'center';
  textBaseline = 'middle';
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  drawImageOps: string[] = [];
  drawImageAlphas: number[] = [];
  lineWidth = 0;
  lineJoin = 'miter';
  filter = 'none';
  save(): void {}
  restore(): void {}
  clearRect(): void {}
  fillRect(): void {}
  fillText(): void {}
  strokeText(): void {}
  drawImage(): void {
    this.drawImageOps.push(this.globalCompositeOperation);
    this.drawImageAlphas.push(this.globalAlpha);
  }
  transform(): void {}
  translate(): void {}
  scale(): void {}
  measureText() {
    return { width: 40 };
  }
  getImageData(x: number, y: number, w: number, h: number) {
    this.getImageDataCalls.push({ x, y, w, h });
    return { data: new Uint8ClampedArray(Math.max(0, w) * Math.max(0, h) * 4) };
  }
}

class FakeOffscreenCanvas {
  width: number;
  height: number;
  readonly ctx = new FakeContext();
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return this.ctx;
  }
}

/**
 * The first canvas constructed within one rasterizeTitle() call. An advanced
 * title's drawTitle() constructs a SECOND, inner layer canvas internally
 * (title-render.ts's makeLayer) -- only the first (outer) one is the canvas
 * rasterizeTitle itself calls getImageData on afterward.
 */
let firstCanvas: FakeOffscreenCanvas | undefined;

beforeEach(() => {
  firstCanvas = undefined;
  clearTitleRasterCache();
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends FakeOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (!firstCanvas) firstCanvas = this;
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function titleClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'title-1',
    assetId: '__title__',
    type: 'title',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 90,
    inPoint: 0,
    outPoint: 90,
    text: 'Hello',
    x: 100,
    y: 50,
    width: 400,
    height: 120,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
    ...overrides,
  } as Clip;
}

describe('rasterizeTitle geometry contract', () => {
  it('crops a plain title to its own clip box, not the full canvas', () => {
    const clip = titleClip({ x: 100, y: 50, width: 400, height: 120 });
    const result = rasterizeTitle(clip, 1920, 1080);

    expect(result).not.toBeNull();
    expect(result).toMatchObject({ width: 400, height: 120, x: 100, y: 50 });
    expect(firstCanvas!.ctx.getImageDataCalls).toEqual([{ x: 100, y: 50, w: 400, h: 120 }]);
  });

  it('flags only expanded-bounds rasters as expanded, even when a legacy crop coincides with the canvas', () => {
    // Plain legacy crop: not expanded.
    const plain = rasterizeTitle(titleClip({ x: 100, y: 50, width: 400, height: 120 }), 1920, 1080);
    expect(plain).toMatchObject({ width: 400, height: 120, x: 100, y: 50, expanded: false });

    clearTitleRasterCache();
    // Coincident-full-canvas legacy crop: left-aligned, x=8 with 8px
    // background padding -> 1920x1080 at (0,0), but still a box crop.
    const coincident = rasterizeTitle(titleClip({
      x: 8, y: 0, width: 1912, height: 1080,
      titleAlign: 'left', titleBackgroundColor: '#00000080', titleBackgroundPadding: 8,
    }), 1920, 1080);
    expect(coincident).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0, expanded: false });

    clearTitleRasterCache();
    // Genuine expanded bounds (text-animation preset): full-canvas + flag.
    const preset = rasterizeTitle(titleClip({
      x: 100, y: 50, width: 400, height: 120, textAnimationPreset: 'popIn',
    }), 1920, 1080, 3);
    expect(preset).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0, expanded: true });

    // The flag threads through the IPC-shaped payload the compositor reads.
    clearTitleRasterCache();
    const project = createEmptyProject();
    project.timeline.clips = [
      titleClip({
        id: 'legacy-title', x: 8, y: 0, width: 1912, height: 1080,
        titleAlign: 'left', titleBackgroundColor: '#00000080', titleBackgroundPadding: 8,
      }),
      titleClip({ id: 'preset-title', textAnimationPreset: 'popIn' }),
    ];
    const rasters = visibleTitleRasters(project, 3);
    expect(rasters.map((r) => [r.clipId, r.expanded])).toEqual([
      ['legacy-title', false],
      ['preset-title', true],
    ]);
  });

  it('expands the crop past the box on the anchored side for background/stroke (#509 review)', () => {
    // Left-aligned: glyphs start at the box left edge, so the 8px
    // background padding renders 8px left of the box and must not crop.
    const left = titleClip({
      x: 100, y: 50, width: 400, height: 120,
      titleAlign: 'left', titleBackgroundColor: '#00000080', titleBackgroundPadding: 8,
    });
    const leftResult = rasterizeTitle(left, 1920, 1080);
    expect(leftResult).toMatchObject({ width: 400 + 8, height: 120, x: 100 - 8, y: 50 });
    expect(firstCanvas!.ctx.getImageDataCalls).toEqual([{ x: 92, y: 50, w: 408, h: 120 }]);

    firstCanvas = undefined;
    clearTitleRasterCache();
    // Right-aligned mirrors it: padding extends past the right edge.
    const right = titleClip({
      x: 100, y: 50, width: 400, height: 120,
      titleAlign: 'right', titleBackgroundColor: '#00000080', titleBackgroundPadding: 8,
      titleStrokeWidth: 2, titleStrokeColor: '#000000',
    });
    const rightResult = rasterizeTitle(right, 1920, 1080);
    expect(rightResult).toMatchObject({ width: 400 + 10, height: 120, x: 100, y: 50 });
    expect(firstCanvas!.ctx.getImageDataCalls).toEqual([{ x: 100, y: 50, w: 410, h: 120 }]);
  });

  it('keeps a full-canvas raster at the origin for an advanced title', () => {
    // titleFillMode makes isAdvancedTitle() true -- export's bake path
    // overlays this kind of title at the frame origin with no offset, and
    // difference-blends the whole frame for 'inverted', so cropping to the
    // clip's box would diverge from what export produces.
    const clip = titleClip({ x: 100, y: 50, width: 400, height: 120, titleFillMode: 'footage' });
    const result = rasterizeTitle(clip, 1920, 1080);

    expect(result).not.toBeNull();
    expect(result).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0 });
    expect(firstCanvas!.ctx.getImageDataCalls).toEqual([{ x: 0, y: 0, w: 1920, h: 1080 }]);
  });

  it('keeps an inverted raster as the raw silhouette for the GPU blend (#525)', () => {
    // Full-canvas like every advanced title, but the raster itself must
    // stay the opaque white silhouette drawn source-over at full alpha:
    // preview-compositor selects the difference blend at full strength
    // for this layer, so baking the blend into the raster would apply
    // it twice (and diverge from the bake PNG export blends).
    const clip = titleClip({ titleFillMode: 'inverted', opacity: 0.5 });
    const result = rasterizeTitle(clip, 1920, 1080);

    expect(result).not.toBeNull();
    expect(result).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0 });
    expect(firstCanvas!.ctx.drawImageOps).toEqual(['source-over']);
    expect(firstCanvas!.ctx.drawImageAlphas).toEqual([1]);
  });

  it('keeps a full-canvas raster for a variable-font title (#50)', () => {
    // A non-default axis makes isAdvancedTitle() true, so export bakes the
    // title and overlays it at the frame origin; preview must hand the
    // compositor the same full-canvas raster or the two paths diverge.
    const clip = titleClip({ x: 100, y: 50, width: 400, height: 120, titleVariationWght: 800 });
    const result = rasterizeTitle(clip, 1920, 1080);

    expect(result).not.toBeNull();
    expect(result).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0 });
    expect(firstCanvas!.ctx.getImageDataCalls).toEqual([{ x: 0, y: 0, w: 1920, h: 1080 }]);
  });

  it('animates text size per frame (#539): grown glyphs stay full-canvas, cache keyed by factor', () => {
    const clip = titleClip({
      titleSizeRatio: 0.1,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 90, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 90, value: 2 }],
    });
    // At factor 1 the plain box crop applies; at factor 2 the raster must
    // be full-canvas or the grown glyphs clip at the box edge.
    const atStart = rasterizeTitle(clip, 1920, 1080, 0);
    expect(atStart).toMatchObject({ width: 400, height: 120, x: 100, y: 50 });
    const grown = rasterizeTitle(clip, 1920, 1080, 90);
    expect(grown).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0 });
    // Same factor again is the cached raster, not a redraw.
    expect(rasterizeTitle(clip, 1920, 1080, 90)).toBe(grown);
    // No frame (static nested-timeline rasterization) keeps the static crop.
    expect(rasterizeTitle(clip, 1920, 1080)).toMatchObject({ width: 400, height: 120 });
  });

  it('bounds retained bytes under the byte budget across many growth factors', () => {
    // Each factor > 1 forces a full-canvas raster; twelve distinct 4K
    // factors would retain ~380MB under the entry cap alone (and 64
    // entries ~2GiB). The byte budget must evict oldest-first while
    // keeping the most recently requested raster cached.
    const clip = titleClip({
      titleSizeRatio: 0.1,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 900, value: 10 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 900, value: 10 }],
    });
    const perRaster = 3840 * 2160 * 4;
    expect(TITLE_RASTER_CACHE_MAX_BYTES).toBeGreaterThanOrEqual(perRaster);
    expect(TITLE_RASTER_CACHE_MAX_BYTES).toBeLessThan(64 * perRaster);

    // Identity is compared through booleans, never directly on the
    // rasters: a failed toBe diff would serialize 33MB of RGBA.
    const first = rasterizeTitle(clip, 3840, 2160, 10);
    expect(first !== null).toBe(true);
    let last = first;
    for (const frame of [20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]) {
      last = rasterizeTitle(clip, 3840, 2160, frame) ?? last;
    }
    expect(last !== null).toBe(true);

    // The current (last) factor still hits the cache identically...
    expect(rasterizeTitle(clip, 3840, 2160, 120) === last).toBe(true);
    // ...while the earliest factor was evicted by the byte budget, so
    // re-requesting it produces a fresh raster object.
    expect(rasterizeTitle(clip, 3840, 2160, 10) === first).toBe(false);
  });

  it('rounds a fractional box to integer pixels', () => {
    const clip = titleClip({ x: 100.5, y: 50.4, width: 399.5, height: 120.2 });
    const result = rasterizeTitle(clip, 1920, 1080);

    expect(result).toMatchObject({ x: 101, y: 50, width: 400, height: 120 });
  });

  it('floors a zero or negative box dimension to 1px instead of an empty/invalid rect', () => {
    const clip = titleClip({ width: 0, height: -50 });
    const result = rasterizeTitle(clip, 1920, 1080);

    expect(result).toMatchObject({ width: 1, height: 1 });
  });

  it('returns null for a non-title clip', () => {
    const clip = titleClip({ type: 'video' });
    expect(rasterizeTitle(clip, 1920, 1080)).toBeNull();
  });

  it('returns null for empty title text', () => {
    const clip = titleClip({ text: '' });
    expect(rasterizeTitle(clip, 1920, 1080)).toBeNull();
  });

  it('caches by clip content, not object identity', () => {
    const a = titleClip();
    const b = titleClip(); // same field values, different object reference
    const first = rasterizeTitle(a, 1920, 1080);
    const second = rasterizeTitle(b, 1920, 1080);

    expect(second).toBe(first); // cache hit -- no second getImageData call
    expect(firstCanvas!.ctx.getImageDataCalls).toHaveLength(1);
  });

  it('invalidates the cache entry when a style-relevant field changes', () => {
    const first = rasterizeTitle(titleClip({ text: 'Hello' }), 1920, 1080);
    const second = rasterizeTitle(titleClip({ text: 'Goodbye' }), 1920, 1080);

    // Compare identity without asking Vitest to pretty-print large rasters.
    expect(first === second).toBe(false);
  });

  it('invalidates the cache entry when a variation axis changes (#50)', () => {
    const first = rasterizeTitle(titleClip({ titleVariationWght: 700 }), 1920, 1080)!;
    const second = rasterizeTitle(titleClip({ titleVariationWght: 800 }), 1920, 1080)!;
    // Identity in plain JS: vitest pretty-prints matcher arguments, and an
    // 8 MB full-canvas raster makes not.toBe() cost seconds, not ms.
    expect(first === second).toBe(false);
    expect(first.data === second.data).toBe(false);
  });
});
