/**
 * Coverage for advanced title detection and tilt geometry (#519).
 *
 * isAdvancedTitle gates which clips take the bake pipeline; the corner
 * projection is a faithful port of upstream TextTiltGeometry, so the tests
 * pin identity when untilted and perspective foreshortening (area shrink,
 * edge convergence) when tilted.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Clip } from '../../shared/types/project';
import { isAdvancedTitle, titleTiltCorners } from '../../shared/editor/title';
import { drawTitle } from './title-render';

function clip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c1',
    assetId: 'a',
    type: 'title',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 30,
    inPoint: 0,
    outPoint: 30,
    text: 'Hello',
    x: 0,
    y: 0,
    width: 800,
    height: 200,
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

describe('isAdvancedTitle', () => {
  it('is false for a plain solid title', () => {
    expect(isAdvancedTitle(clip())).toBe(false);
  });

  it('is false for a non-title clip even with style fields', () => {
    expect(isAdvancedTitle(clip({ type: 'video', titleFillMode: 'footage' }))).toBe(false);
  });

  it('is true for fill mode, blur, and either tilt axis', () => {
    expect(isAdvancedTitle(clip({ titleFillMode: 'footage' }))).toBe(true);
    expect(isAdvancedTitle(clip({ titleBlurRadius: 4 }))).toBe(true);
    expect(isAdvancedTitle(clip({ titleTiltYDeg: -20 }))).toBe(true);
    expect(isAdvancedTitle(clip({ titleTiltXDeg: 12 }))).toBe(true);
  });

  it('ignores explicit zero tilt', () => {
    expect(isAdvancedTitle(clip({ titleTiltXDeg: 0, titleTiltYDeg: 0 }))).toBe(false);
  });

  it('is true for any non-default variable-font axis (#50)', () => {
    // Bake whenever variations are non-default: drawtext has no variation
    // parameter, so only the canvas bake can carry the axes.
    expect(isAdvancedTitle(clip({ titleVariationWght: 700 }))).toBe(true);
    expect(isAdvancedTitle(clip({ titleVariationWdth: 75 }))).toBe(true);
    expect(isAdvancedTitle(clip({ titleVariationSlnt: -12 }))).toBe(true);
    expect(isAdvancedTitle(clip({ titleVariationItal: 1 }))).toBe(true);
  });

  it('is false for default-valued or invalid axes', () => {
    expect(isAdvancedTitle(clip({
      titleVariationWght: 400,
      titleVariationWdth: 100,
      titleVariationSlnt: 0,
      titleVariationItal: 0,
    }))).toBe(false);
    expect(isAdvancedTitle(clip({ titleVariationWght: 9999 }))).toBe(false);
  });
});

describe('titleTiltCorners (#519)', () => {
  const rect = { minX: 0, minY: 0, maxX: 1920, maxY: 1080 };
  const pivot = { x: 960, y: 540 };
  const size = { width: 1920, height: 1080 };

  it('returns the input rectangle when untilted', () => {
    const c = titleTiltCorners(rect, pivot, 0, 0, size);
    expect(c.topLeft).toEqual({ x: 0, y: 0 });
    expect(c.topRight).toEqual({ x: 1920, y: 0 });
    expect(c.bottomRight).toEqual({ x: 1920, y: 1080 });
    expect(c.bottomLeft).toEqual({ x: 0, y: 1080 });
  });

  it('foreshortens the far horizontal edge under a pure Y tilt', () => {
    const c = titleTiltCorners(rect, pivot, 0, 45, size);

    // depth = -x·sinY: the right half (x>0) swings toward the viewer, so its
    // vertical edge projects LONGER than the receding left edge.
    const leftEdge = Math.hypot(c.bottomLeft.x - c.topLeft.x, c.bottomLeft.y - c.topLeft.y);
    const rightEdge = Math.hypot(c.bottomRight.x - c.topRight.x, c.bottomRight.y - c.topRight.y);
    expect(rightEdge).toBeGreaterThan(leftEdge);
    // Top and bottom rows share the same x-depths, so they stay equal-length.
    expect(c.topRight.x - c.topLeft.x).toBeCloseTo(c.bottomRight.x - c.bottomLeft.x, 6);
  });

  it('foreshortens the far horizontal row under a pure X tilt', () => {
    const c = titleTiltCorners(rect, pivot, 45, 0, size);

    // depth = y·sinX·cosY: rows differ, columns do not.
    const topRow = c.topRight.x - c.topLeft.x;
    const bottomRow = c.bottomRight.x - c.bottomLeft.x;
    expect(bottomRow).not.toBeCloseTo(topRow, 3);
    expect(c.topRight.y - c.topLeft.y).toBeCloseTo(0, 6);
  });
});

/** Minimal 2D context: records property sets, enough for drawSolid. */
class RecordingContext {
  font = '';
  fontVariationSettings = '';
  letterSpacing = '';
  shadowColor = '';
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  shadowBlur = 0;
  shadowsAtFill: Array<{ color: string; offsetX: number; offsetY: number; blur: number }> = [];
  shadowColorsAtRect: string[] = [];
  fillStyle = '';
  rects: Array<{ style: string; x: number; y: number; w: number; h: number }> = [];
  textAlign: CanvasTextAlign = 'center';
  textBaseline: CanvasTextBaseline = 'middle';
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  compositeOps: string[] = [];
  drawAlphas: number[] = [];
  filled: string[] = [];
  drawnText: Array<{ text: string; x: number; y: number }> = [];
  translated: Array<[number, number]> = [];
  transforms: number[][] = [];
  images: unknown[][] = [];
  imageCalls: unknown[][] = [];
  save(): void {}
  restore(): void {}
  translate(x: number, y: number): void { this.translated.push([x, y]); }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.transforms.push([a, b, c, d, e, f]);
  }
  drawImage(...args: unknown[]): void {
    this.images.push(args.slice(-2));
    this.imageCalls.push(args);
    this.compositeOps.push(this.globalCompositeOperation);
    this.drawAlphas.push(this.globalAlpha);
  }
  fillRect(x = 0, y = 0, w = 0, h = 0): void {
    this.rects.push({ style: this.fillStyle, x, y, w, h });
    this.shadowColorsAtRect.push(this.shadowColor);
  }
  fillText(text: string, x = 0, y = 0): void {
    this.filled.push(text);
    this.drawnText.push({ text, x, y });
    this.shadowsAtFill.push({
      color: this.shadowColor, offsetX: this.shadowOffsetX,
      offsetY: this.shadowOffsetY, blur: this.shadowBlur,
    });
  }
  strokeText(): void {}
  measureText(text = '') {
    const spacing = Number.parseFloat(this.letterSpacing) || 0;
    return { width: 40 + spacing * text.length };
  }
}

describe('drawTitle variable-font axes (#50)', () => {
  const size = { width: 1920, height: 1080 };

  it('sets fontVariationSettings for a variable-font title', () => {
    const ctx = new RecordingContext();
    drawTitle(
      ctx as unknown as CanvasRenderingContext2D,
      clip({ titleVariationWght: 700, titleVariationWdth: 75 }),
      size,
    );
    expect(ctx.fontVariationSettings).toBe('"wght" 700, "wdth" 75');
    expect(ctx.filled).toEqual(['Hello']);
  });

  it('leaves fontVariationSettings untouched without non-default axes', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, clip(), size);
    expect(ctx.fontVariationSettings).toBe('');

    const defaults = new RecordingContext();
    drawTitle(
      defaults as unknown as CanvasRenderingContext2D,
      clip({
        titleVariationWght: 400,
        titleVariationWdth: 100,
        titleVariationSlnt: 0,
        titleVariationItal: 0,
      }),
      size,
    );
    expect(defaults.fontVariationSettings).toBe('');
  });
});

describe('drawTitle tracking + drop shadow (#330)', () => {
  const size = { width: 1920, height: 1080 };

  it('leaves letterSpacing and shadow untouched for a legacy title (byte-identical)', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, clip(), size);
    expect(ctx.letterSpacing).toBe('');
    expect(ctx.shadowsAtFill).toEqual([{ color: '', offsetX: 0, offsetY: 0, blur: 0 }]);
    const zero = new RecordingContext();
    drawTitle(
      zero as unknown as CanvasRenderingContext2D,
      clip({ titleTracking: 0, titleShadowEnabled: false }),
      size,
    );
    expect(zero.letterSpacing).toBe('');
    expect(zero.shadowsAtFill[0]!.color).toBe('');
  });

  it('sets ctx.letterSpacing in canvas points scaled by height/1080', () => {
    const ctx = new RecordingContext();
    drawTitle(
      ctx as unknown as CanvasRenderingContext2D,
      clip({ titleTracking: 10 }),
      size,
    );
    expect(ctx.letterSpacing).toBe('10px');

    const half = new RecordingContext();
    drawTitle(
      half as unknown as CanvasRenderingContext2D,
      clip({ titleTracking: 10 }),
      { width: 960, height: 540 },
    );
    expect(half.letterSpacing).toBe('5px');

    const negative = new RecordingContext();
    drawTitle(
      negative as unknown as CanvasRenderingContext2D,
      clip({ titleTracking: -4 }),
      size,
    );
    expect(negative.letterSpacing).toBe('-4px');
  });

  it('tracking widens the measured block the background box hugs', () => {
    // Fake measureText: 40 base + letterSpacing per character (5 chars).
    const plain = new RecordingContext();
    drawTitle(
      plain as unknown as CanvasRenderingContext2D,
      clip({ titleBackgroundColor: '#00000080' }),
      size,
    );
    expect(plain.rects[0]!.w).toBe(40 + 16);

    const tracked = new RecordingContext();
    drawTitle(
      tracked as unknown as CanvasRenderingContext2D,
      clip({ titleBackgroundColor: '#00000080', titleTracking: 10 }),
      size,
    );
    expect(tracked.rects[0]!.w).toBe(40 + 10 * 'Hello'.length + 16);
  });

  it('applies the upstream default shadow to stroke/fill, after the background box', () => {
    const ctx = new RecordingContext();
    drawTitle(
      ctx as unknown as CanvasRenderingContext2D,
      clip({ titleShadowEnabled: true, titleBackgroundColor: '#00000080' }),
      size,
    );
    // Background rect drew before the shadow was set (upstream order).
    expect(ctx.shadowColorsAtRect).toEqual(['']);
    expect(ctx.shadowsAtFill).toEqual([
      { color: '#00000099', offsetX: 0, offsetY: -2, blur: 6 },
    ]);
  });

  it('applies custom shadow params scaled by height/1080', () => {
    const ctx = new RecordingContext();
    drawTitle(
      ctx as unknown as CanvasRenderingContext2D,
      clip({
        titleShadowEnabled: true, titleShadowColor: '#ff000080',
        titleShadowOffsetX: 8, titleShadowOffsetY: 6, titleShadowBlur: 24,
      }),
      { width: 960, height: 540 },
    );
    expect(ctx.shadowsAtFill).toEqual([
      { color: '#ff000080', offsetX: 4, offsetY: 3, blur: 12 },
    ]);
  });
});
describe('drawTitle alignment anchors (#509)', () => {
  const size = { width: 1920, height: 1080 };

  it('draws at the box edge/centre per alignment, not always the centre', () => {
    // Box x=100 width=400 (centre 300), height 200 (centreY 100).
    for (const [align, anchorX] of [['left', 100], ['center', 300], ['right', 500]] as const) {
      const ctx = new RecordingContext();
      drawTitle(
        ctx as unknown as CanvasRenderingContext2D,
        clip({ x: 100, y: 0, width: 400, height: 200, titleAlign: align }),
        size,
      );
      expect(ctx.textAlign).toBe(align);
      expect(ctx.drawnText).toEqual([{ text: 'Hello', x: anchorX, y: 100 }]);
    }
  });

  it('hugs the background box to the measured block at the anchor', () => {
    // measureText width is 40 in the recording context; padding default 8.
    const left = new RecordingContext();
    drawTitle(
      left as unknown as CanvasRenderingContext2D,
      clip({ x: 100, width: 400, titleAlign: 'left', titleBackgroundColor: '#00000080' }),
      size,
    );
    expect(left.rects[0].x).toBe(100 - 8);
    expect(left.rects[0].w).toBe(40 + 16);

    const right = new RecordingContext();
    drawTitle(
      right as unknown as CanvasRenderingContext2D,
      clip({ x: 100, width: 400, titleAlign: 'right', titleBackgroundColor: '#00000080' }),
      size,
    );
    expect(right.rects[0].x).toBe(500 - 40 - 8);
  });
});

describe('drawTitle animated text size (#539)', () => {
  const size = { width: 1920, height: 1080 };
  const animated = (overrides: Partial<Clip> = {}): Clip => clip({
    titleSizeRatio: 0.1,
    motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    motionScaleY: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    ...overrides,
  });

  it('scales the font by the sampled factor at the frame', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, animated(), size, 30);
    expect(ctx.font).toContain('216px'); // 0.1 * 1080 * 2
    const mid = new RecordingContext();
    drawTitle(mid as unknown as CanvasRenderingContext2D, animated(), size, 15);
    expect(mid.font).toContain('162px'); // midpoint factor 1.5
  });

  it('uses the minimum axis ratio', () => {
    const ctx = new RecordingContext();
    drawTitle(
      ctx as unknown as CanvasRenderingContext2D,
      animated({ motionScaleY: [{ frame: 0, value: 1 }, { frame: 30, value: 1.2 }] }),
      size,
      30,
    );
    expect(ctx.font).toContain('130px'); // round(108 * 1.2)
  });

  it('renders static size without a frame (the export bake) or without tracks', () => {
    const noFrame = new RecordingContext();
    drawTitle(noFrame as unknown as CanvasRenderingContext2D, animated(), size);
    expect(noFrame.font).toContain('108px');
    const noTrack = new RecordingContext();
    drawTitle(
      noTrack as unknown as CanvasRenderingContext2D,
      clip({ titleSizeRatio: 0.1 }),
      size,
      15,
    );
    expect(noTrack.font).toContain('108px');
  });
});
describe('drawTitle footage matte (upstream #530)', () => {
  const size = { width: 1920, height: 1080 };

  function footageLayer(overrides: Partial<Clip> = {}): RecordingContext {
    const layerCtx = new RecordingContext();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return layerCtx; }
    });
    try {
      drawTitle(
        new RecordingContext() as unknown as CanvasRenderingContext2D,
        clip({ titleFillMode: 'footage', ...overrides }),
        size,
      );
    } finally {
      vi.unstubAllGlobals();
    }
    return layerCtx;
  }

  it('fills the matte band with the text color, not the background color', () => {
    const layerCtx = footageLayer({ titleColor: '#00ff00', titleBackgroundColor: '#123456' });
    expect(layerCtx.rects).toHaveLength(1);
    expect(layerCtx.rects[0]!.style).toBe('#00ff00');
    // Glyphs are erased after the matte so footage shows through them.
    expect(layerCtx.globalCompositeOperation).toBe('destination-out');
    expect(layerCtx.filled).toEqual(['Hello']);
  });

  it('uses black only when no text color is stored (entry default)', () => {
    const layerCtx = footageLayer({ titleBackgroundColor: '#123456' });
    expect(layerCtx.rects[0]!.style).toBe('#000000');
  });
});

describe('drawTitle oversize raster (peak bake padding)', () => {
  it('keeps logical font sizing and offsets the layered raster', () => {
    const layerCtx = new RecordingContext();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return layerCtx; }
    });
    try {
      const ctx = new RecordingContext();
      drawTitle(
        ctx as unknown as CanvasRenderingContext2D,
        clip({
          titleFillMode: 'footage',
          titleSizeRatio: 0.1,
          motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
          motionScaleY: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
        }),
        { width: 3840, height: 2160 },
        30,
        { offsetX: 960, offsetY: 540, logicalWidth: 1920, logicalHeight: 1080 },
      );
      // Font from the LOGICAL height (0.1*1080*2), not the padded raster.
      expect(layerCtx.font).toContain('216px');
      // Layer content drawn under the pad offset, so glyphs outside the
      // logical frame land inside the padded raster instead of clipping.
      expect(layerCtx.translated).toEqual([[960, 540]]);
      // Composite back at -offset under the entry translate.
      expect(ctx.images).toContainEqual([-960, -540]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('projects tilt on the logical canvas, not the padded raster', () => {
    const layerCtx = new RecordingContext();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return layerCtx; }
    });
    try {
      const tilted = clip({ titleTiltYDeg: 45 });
      const logical = titleTiltCorners(
        { minX: 0, minY: 0, maxX: 1920, maxY: 1080 },
        { x: 400, y: 100 },
        0,
        45,
        { width: 1920, height: 1080 },
      );
      // Bilinear over the logical corners, extrapolated to (u,v): the
      // same patch the unpadded preview interpolates.
      const bilinear = (u: number, v: number) => ({
        x: logical.topLeft.x + (logical.topRight.x - logical.topLeft.x) * u
          + (logical.bottomLeft.x - logical.topLeft.x) * v
          + (logical.topLeft.x - logical.topRight.x - logical.bottomLeft.x + logical.bottomRight.x) * u * v,
        y: logical.topLeft.y + (logical.topRight.y - logical.topLeft.y) * u
          + (logical.bottomLeft.y - logical.topLeft.y) * v
          + (logical.topLeft.y - logical.topRight.y - logical.bottomLeft.y + logical.bottomRight.y) * u * v,
      });
      const destOf = (rec: RecordingContext, px: number, py: number) => {
        for (let i = 0; i < rec.transforms.length; i++) {
          const src = rec.imageCalls[i]!;
          const sx = src[1] as number; const sy = src[2] as number;
          const sw = src[3] as number; const sh = src[4] as number;
          if (px >= sx && px < sx + sw && py >= sy && py < sy + sh) {
            const [a, b, c, d, e, f] = rec.transforms[i]!;
            const lx = px - sx; const ly = py - sy;
            return { x: a * lx + c * ly + e, y: b * lx + d * ly + f };
          }
        }
        throw new Error(`no strip contains ${px},${py}`);
      };

      const padded = new RecordingContext();
      drawTitle(
        padded as unknown as CanvasRenderingContext2D,
        tilted,
        { width: 3840, height: 2160 },
        undefined,
        { offsetX: 960, offsetY: 540, logicalWidth: 1920, logicalHeight: 1080 },
      );
      // First strip starts at the extrapolated patch corner (-0.5,-0.5),
      // and strips sample the FULL padded raster (3840 wide).
      const extrapolated = bilinear(-0.5, -0.5);
      expect(padded.transforms[0]![4]).toBeCloseTo(extrapolated.x, 6);
      expect(padded.transforms[0]![5]).toBeCloseTo(extrapolated.y, 6);
      expect(padded.imageCalls[0]!.slice(1, 5)).toEqual([0, 0, 3840, 12]);

      const unpadded = new RecordingContext();
      drawTitle(
        unpadded as unknown as CanvasRenderingContext2D,
        tilted,
        { width: 1920, height: 1080 },
      );
      // Interior regression: the same logical point (960,540) must land
      // at (nearly) the same destination with and without padding --
      // extended-rect corners would shift it by tens of pixels.
      const fromPadded = destOf(padded, 960 + 960, 540 + 540);
      const fromUnpadded = destOf(unpadded, 960, 540);
      expect(Math.abs(fromPadded.x - fromUnpadded.x)).toBeLessThan(4);
      expect(Math.abs(fromPadded.y - fromUnpadded.y)).toBeLessThan(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('drawTitle inverted fill (#525 preview parity with export)', () => {
  const size = { width: 1920, height: 1080 };

  // Every layer canvas the stub hands out shares one recording context;
  // the target context is the separate one passed to drawTitle.
  function stubLayers() {
    const layerCtx = new RecordingContext();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return layerCtx; }
    });
    return layerCtx;
  }

  it('difference-blends at full strength regardless of clip opacity when the preview opts in', () => {
    const layerCtx = stubLayers();
    try {
      const ctx = new RecordingContext();
      drawTitle(
        ctx as unknown as CanvasRenderingContext2D,
        clip({ titleFillMode: 'inverted', opacity: 0 }),
        size,
        undefined,
        { differenceBlendInverted: true },
      );
      // One layer composite, with the difference operator export's
      // blend=all_mode=difference applies. Full strength even at
      // opacity 0: export's blend reads the silhouette RGB planes and
      // its aa stage scales only alpha, so delivery inverts at any
      // opacity — weighting by clip opacity would preview a weaker
      // inversion than export makes.
      expect(ctx.compositeOps).toEqual(['difference']);
      expect(ctx.drawAlphas).toEqual([1]);
      expect(layerCtx.filled).toEqual(['Hello']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the raw silhouette source-over by default (export bake and GPU raster)', () => {
    stubLayers();
    try {
      const ctx = new RecordingContext();
      drawTitle(
        ctx as unknown as CanvasRenderingContext2D,
        clip({ titleFillMode: 'inverted', opacity: 0.5 }),
        size,
      );
      // No difference and no baked-in opacity: downstream blends the
      // silhouette itself (export-args over the PNG, the GPU shader
      // over this raster), so the raster must stay the opaque white
      // silhouette those blends expect.
      expect(ctx.compositeOps).toEqual(['source-over']);
      expect(ctx.drawAlphas).toEqual([1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not difference-blend a non-inverted fill even when the preview opts in', () => {
    stubLayers();
    try {
      const ctx = new RecordingContext();
      drawTitle(
        ctx as unknown as CanvasRenderingContext2D,
        clip({ titleFillMode: 'footage' }),
        size,
        undefined,
        { differenceBlendInverted: true },
      );
      expect(ctx.compositeOps).toEqual(['source-over']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('difference-blends a tilted inverted title once, not per strip', () => {
    const layerCtx = stubLayers();
    try {
      const ctx = new RecordingContext();
      drawTitle(
        ctx as unknown as CanvasRenderingContext2D,
        clip({ titleFillMode: 'inverted', titleTiltYDeg: 20, opacity: 0.75 }),
        size,
        undefined,
        { differenceBlendInverted: true },
      );
      // Strips composite source-over onto the intermediate layer...
      expect(layerCtx.compositeOps.length).toBeGreaterThan(1);
      expect(new Set(layerCtx.compositeOps)).toEqual(new Set(['source-over']));
      // ...and the target sees exactly one difference draw, so seam
      // overlaps cannot double-invert a pixel back to the backdrop.
      expect(ctx.compositeOps).toEqual(['difference']);
      expect(ctx.drawAlphas).toEqual([1]);
      expect(ctx.imageCalls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
