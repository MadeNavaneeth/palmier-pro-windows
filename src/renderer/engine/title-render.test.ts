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
  rectAlphas: number[] = [];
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
  scales: number[][] = [];
  alphasAtFill: number[] = [];
  fillStylesAtFill: string[] = [];
  events: string[] = [];
  roundRects: Array<{ x: number; y: number; w: number; h: number; r: number }> = [];
  filledPaths: Array<{ style: string; rect: { x: number; y: number; w: number; h: number; r: number } | null }> = [];
  private lastRect: { x: number; y: number; w: number; h: number; r: number } | null = null;
  images: unknown[][] = [];
  imageCalls: unknown[][] = [];
  save(): void {}
  restore(): void {}
  translate(x: number, y: number): void { this.translated.push([x, y]); }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.transforms.push([a, b, c, d, e, f]);
  }
  scale(a: number, b: number): void {
    this.scales.push([a, b]);
  }
  beginPath(): void {}
  roundRect(x: number, y: number, w: number, h: number, r: number): void {
    this.lastRect = { x, y, w, h, r };
    this.roundRects.push(this.lastRect);
  }
  fill(): void {
    this.filledPaths.push({ style: this.fillStyle, rect: this.lastRect });
  }
  drawImage(...args: unknown[]): void {
    this.images.push(args.slice(-2));
    this.imageCalls.push(args);
    this.compositeOps.push(this.globalCompositeOperation);
    this.drawAlphas.push(this.globalAlpha);
  }
  fillRect(x = 0, y = 0, w = 0, h = 0): void {
    this.rects.push({ style: this.fillStyle, x, y, w, h });
    this.rectAlphas.push(this.globalAlpha);
    this.shadowColorsAtRect.push(this.shadowColor);
  }
  fillText(text: string, x = 0, y = 0): void {
    this.filled.push(text);
    this.drawnText.push({ text, x, y });
    this.alphasAtFill.push(this.globalAlpha);
    this.fillStylesAtFill.push(this.fillStyle);
    this.events.push('fill:' + text);
    this.shadowsAtFill.push({
      color: this.shadowColor, offsetX: this.shadowOffsetX,
      offsetY: this.shadowOffsetY, blur: this.shadowBlur,
    });
  }
  strokeText(text = ''): void {
    this.events.push('stroke:' + text);
  }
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
describe('drawTitle text animation presets', () => {
  const size = { width: 800, height: 1080 };
  // clip() defaults: x 0, y 0, width 800, height 200, duration 30 unless overridden.

  it('absent preset is byte-identical legacy: whole-line fill, no transforms, any frame', () => {
    const withFrame = new RecordingContext();
    drawTitle(withFrame as unknown as CanvasRenderingContext2D, clip({ text: 'Hello World' }), size, 3);
    const noFrame = new RecordingContext();
    drawTitle(noFrame as unknown as CanvasRenderingContext2D, clip({ text: 'Hello World' }), size);
    expect(withFrame.filled).toEqual(['Hello World']);
    expect(withFrame.filled).toEqual(noFrame.filled);
    expect(withFrame.drawnText).toEqual(noFrame.drawnText);
    expect(withFrame.scales).toEqual([]);
    expect(withFrame.translated).toEqual([]);
    expect(withFrame.alphasAtFill).toEqual([1]);
  });

  it('popIn scales about the box centre with smoothstep opacity (midpoint 0.8 / 0.5)', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, clip({ textAnimationPreset: 'popIn' }), size, 3);
    expect(ctx.scales).toEqual([[0.8, 0.8]]);
    expect(ctx.alphasAtFill).toEqual([0.5]);
    expect(ctx.filled).toEqual(['Hello']);
  });

  it('popIn settled state draws exactly like a legacy title', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, clip({ textAnimationPreset: 'popIn' }), size, 20);
    expect(ctx.scales).toEqual([]);
    expect(ctx.translated).toEqual([]);
    expect(ctx.alphasAtFill).toEqual([1]);
    expect(ctx.filled).toEqual(['Hello']);
  });

  it('slideUp offsets by dy fraction of render height at midpoint', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, clip({ textAnimationPreset: 'slideUp' }), size, 3);
    expect(ctx.translated).toContainEqual([0, 27]); // 0.025 * 1080
    expect(ctx.alphasAtFill).toEqual([0.5]);
  });

  it('typewriter draws only the visible substring plus caret, left-anchored', () => {
    const c = clip({ text: 'Aa Bb Cc', durationFrames: 54, textAnimationPreset: 'typewriter' });
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, c, size, 36);
    expect(ctx.filled).toEqual(['Aa Bb |']);
    // Default clip is center-aligned on an 800px box (anchor 400) and
    // the mock measures every line as 40px, so the line starts at
    // titleTextLeftPx(anchor, center, 40) = 380 — not the box left.
    expect(ctx.drawnText[0]!.x).toBe(380);
    const done = new RecordingContext();
    drawTitle(done as unknown as CanvasRenderingContext2D, c, size, 53);
    expect(done.filled).toEqual(['Aa Bb Cc']);
  });

  it('typewriter lines start at the static anchor placement for left/center/right', () => {
    // Factory clip: x=0, width=800; mock measureText returns 40 for any
    // line, so settled line lefts are 0 / 380 / 760 per alignment, and
    // a mid-typing line already starts at its settled left.
    const cases: Array<{ align: 'left' | 'center' | 'right'; left: number }> = [
      { align: 'left', left: 0 },
      { align: 'center', left: 380 },
      { align: 'right', left: 760 },
    ];
    for (const { align, left } of cases) {
      const c = clip({ text: 'Aa Bb Cc', durationFrames: 54, titleAlign: align, textAnimationPreset: 'typewriter' });
      const mid = new RecordingContext();
      drawTitle(mid as unknown as CanvasRenderingContext2D, c, size, 36);
      expect(mid.drawnText[0]!.x).toBe(left);
      const settled = new RecordingContext();
      drawTitle(settled as unknown as CanvasRenderingContext2D, c, size, 53);
      expect(settled.drawnText[0]!.x).toBe(left);
      expect(settled.filled).toEqual(['Aa Bb Cc']);
    }
  });

  it('renders the complete title when presets are disabled for a delivery bake', () => {
    // The delivery PNG passes a frame only to sample animated font size; a
    // preset evaluated at that frame would bake a partial state (wordReveal
    // at relative frame 0 draws no token at all).
    const c = clip({ text: 'ONE TWO THREE', durationFrames: 90, textAnimationPreset: 'wordReveal' });
    const animated = new RecordingContext();
    drawTitle(animated as unknown as CanvasRenderingContext2D, c, size, 0);
    expect(animated.filled).toEqual([]);
    const baked = new RecordingContext();
    drawTitle(baked as unknown as CanvasRenderingContext2D, c, size, 0, { textAnimation: false });
    expect(baked.filled).toEqual(['ONE TWO THREE']);
  });

  it('wordReveal fills tokens separately and skips unrevealed tokens', () => {
    const c = clip({ text: 'ONE TWO THREE', durationFrames: 90, textAnimationPreset: 'wordReveal' });
    const early = new RecordingContext();
    drawTitle(early as unknown as CanvasRenderingContext2D, c, size, 0);
    expect(early.filled).toEqual([]);
    const mid = new RecordingContext();
    drawTitle(mid as unknown as CanvasRenderingContext2D, c, size, 33);
    expect(mid.filled).toEqual(['ONE', 'TWO']);
    expect(mid.alphasAtFill).toEqual([1, 0.5]);
    expect(mid.fillStylesAtFill).toEqual(['rgba(255,255,255,1)', 'rgba(255,255,255,1)']);
  });

  it('wordSlide translates the active token down by dy * fontSize', () => {
    const c = clip({ text: 'ONE TWO THREE', durationFrames: 90, textAnimationPreset: 'wordSlide' });
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, c, size, 33);
    expect(ctx.filled).toEqual(['ONE', 'TWO']);
    const fontSize = Math.round(0.09 * 1080);
    const dyCall = ctx.translated.find(([x, y]) => x === 0 && Math.abs(y - 0.25 * fontSize) < 0.001);
    expect(dyCall).toBeDefined();
  });

  it('highlightPop tints only the held active token', () => {
    const c = clip({
      text: 'ONE TWO THREE', durationFrames: 90,
      textAnimationPreset: 'highlightPop', textAnimationHighlightColor: '#ff0000ff',
    });
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, c, size, 45);
    expect(ctx.filled).toEqual(['ONE', 'TWO', 'THREE']);
    expect(ctx.fillStylesAtFill).toEqual([
      'rgba(255,255,255,1)', 'rgba(255,0,0,1)', 'rgba(255,255,255,1)',
    ]);
  });

  it('highlightBlock paints a rounded block behind the active token only', () => {
    const c = clip({
      text: 'ONE TWO THREE', durationFrames: 90,
      textAnimationPreset: 'highlightBlock', textAnimationHighlightColor: '#00ff00ff',
    });
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, c, size, 45);
    expect(ctx.filled).toEqual(['ONE', 'TWO', 'THREE']);
    expect(ctx.fillStylesAtFill).toEqual([
      'rgba(255,255,255,1)', 'rgba(255,255,255,1)', 'rgba(255,255,255,1)',
    ]);
    expect(ctx.filledPaths).toHaveLength(1);
    expect(ctx.filledPaths[0]!.style).toBe('rgba(0,255,0,1)');
  });

  it('per-word stroke pass completes before any fill (upstream ordering)', () => {
    const c = clip({
      text: 'ONE TWO', durationFrames: 60, textAnimationPreset: 'wordReveal',
      titleStrokeWidth: 3, titleStrokeColor: '#000000',
    });
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, c, size, 40);
    expect(ctx.events).toEqual(['stroke:ONE', 'stroke:TWO', 'fill:ONE', 'fill:TWO']);
  });

  it('a preset without a frame (static bake callers) renders the legacy title', () => {
    const ctx = new RecordingContext();
    drawTitle(ctx as unknown as CanvasRenderingContext2D, clip({ text: 'ONE TWO', textAnimationPreset: 'wordReveal' }), size);
    expect(ctx.filled).toEqual(['ONE TWO']);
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

  function footageLayer(overrides: Partial<Clip> = {}, frame?: number): RecordingContext {
    const layerCtx = new RecordingContext();
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return layerCtx; }
    });
    try {
      drawTitle(
        new RecordingContext() as unknown as CanvasRenderingContext2D,
        clip({ titleFillMode: 'footage', ...overrides }),
        size,
        frame,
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

  it('erases footage glyphs at full strength under popIn entrance alpha', () => {
    // Entrance opacity 0.5 at the popIn midpoint applies to the matte
    // raster as a whole (upstream transforms the finished raster), but
    // the destination-out erase must run at alpha 1 or half the matte
    // (0.25 residual) would remain inside the glyphs.
    const layerCtx = footageLayer({ textAnimationPreset: 'popIn' }, 3);
    expect(layerCtx.rectAlphas).toEqual([0.5]);
    expect(layerCtx.alphasAtFill).toEqual([1]);
    expect(layerCtx.globalCompositeOperation).toBe('destination-out');
    expect(layerCtx.scales).toContainEqual([0.8, 0.8]);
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
