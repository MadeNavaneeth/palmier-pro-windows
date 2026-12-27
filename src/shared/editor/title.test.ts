import { describe, it, expect } from 'vitest';
import type { Clip } from '../types/project';
import { sanitizeMotion } from '../media/motion';
import {
  sanitizeTitleText,
  escapeDrawtext,
  TITLE_TEXT_MAX_LENGTH,
  DEFAULT_TITLE_STYLE,
  drawtextStyleParams,
  TITLE_BACKGROUND_PADDING_DEFAULT,
  applyTitleFontCase,
  TITLE_VARIATION_WGHT_DEFAULT,
  TITLE_VARIATION_WDTH_DEFAULT,
  TITLE_VARIATION_SLNT_DEFAULT,
  TITLE_VARIATION_ITAL_DEFAULT,
  hasTitleVariations,
  isAdvancedTitle,
  narrowTitleVariationClip,
  sanitizeTitleVariationItal,
  sanitizeTitleVariationSlnt,
  sanitizeTitleVariationWdth,
  sanitizeTitleVariationWght,
  titleVariationSettings,
  hasAnimatedTitleSize,
  minTitleTextScale,
  peakTitleTextScale,
  applyTitleFillMode,
  TITLE_FOOTAGE_MATTE_DEFAULT,
  titleFontSizeExpression,
  titleFootageMatteColor,
  titleTextScaleAt,
  titleTextScaleExpression,
  titleAnchorNormalized,
  applyTitleShadowPatch,
  hasTitleShadow,
  narrowTitleTrackingShadowClip,
  sanitizeTitleShadowBlur,
  sanitizeTitleShadowColor,
  sanitizeTitleShadowOffsetX,
  sanitizeTitleShadowOffsetY,
  sanitizeTitleTracking,
  titleShadowOf,
  titleTrackingOf,
  titleAnchorXPx,
  titleBoxOriginForAnchor,
  isTitleTilted,
  pointInTitleClip,
  tiltCornersContainPoint,
  titleClipTiltCorners,
  titleTextLeftPx,
  drawtextTitlePosition,
} from './title';

describe('title alignment anchors (#509/#507)', () => {
  // Canvas 1920x1080; box 480x200 at (240, 440): centre (480, 540).
  const box = { x: 240, y: 440, width: 480, height: 200 };
  const W = 1920;
  const H = 1080;

  it('anchors x at the aligned edge/centre and y at the vertical centre', () => {
    expect(titleAnchorXPx({ ...box, titleAlign: 'left' })).toBe(240);
    expect(titleAnchorXPx({ ...box, titleAlign: 'center' })).toBe(480);
    expect(titleAnchorXPx({ ...box, titleAlign: 'right' })).toBe(720);
    expect(titleAnchorXPx(box)).toBe(480); // unset defaults to center
    expect(titleAnchorNormalized({ ...box, titleAlign: 'left' }, W, H)).toEqual({ x: 0.125, y: 0.5 });
    expect(titleAnchorNormalized({ ...box, titleAlign: 'center' }, W, H)).toEqual({ x: 0.25, y: 0.5 });
    expect(titleAnchorNormalized({ ...box, titleAlign: 'right' }, W, H)).toEqual({ x: 0.375, y: 0.5 });
  });

  it('round-trips normalized anchor -> box origin -> normalized anchor per alignment', () => {
    for (const align of ['left', 'center', 'right'] as const) {
      const origin = titleBoxOriginForAnchor(
        { width: box.width, height: box.height }, { x: 0.3, y: 0.25 }, align, W, H,
      );
      const anchor = titleAnchorNormalized({ ...origin, width: box.width, height: box.height, titleAlign: align }, W, H);
      expect(anchor.x).toBeCloseTo(0.3, 10);
      expect(anchor.y).toBeCloseTo(0.25, 10);
    }
    // Left keeps the box starting at the anchor; right ends the box there.
    expect(titleBoxOriginForAnchor(box, { x: 0.3, y: 0.25 }, 'left', W, H).x).toBeCloseTo(576);
    expect(titleBoxOriginForAnchor(box, { x: 0.3, y: 0.25 }, 'right', W, H).x).toBeCloseTo(576 - 480);
    expect(titleBoxOriginForAnchor(box, { x: 0.3, y: 0.25 }, 'center', W, H).y).toBeCloseTo(270 - 100);
  });

  it('places the measured text block left edge from the anchor per alignment', () => {
    expect(titleTextLeftPx(500, 'left', 200)).toBe(500);
    expect(titleTextLeftPx(500, 'center', 200)).toBe(400);
    expect(titleTextLeftPx(500, 'right', 200)).toBe(300);
  });

  it('emits drawtext expressions anchored like the canvas renderer', () => {
    expect(drawtextTitlePosition({ ...box, titleAlign: 'left' }))
      .toEqual({ xExpr: '240', yExpr: '540-text_h/2' });
    expect(drawtextTitlePosition({ ...box, titleAlign: 'center' }))
      .toEqual({ xExpr: '480-text_w/2', yExpr: '540-text_h/2' });
    expect(drawtextTitlePosition({ ...box, titleAlign: 'right' }))
      .toEqual({ xExpr: '720-text_w', yExpr: '540-text_h/2' });
    // Scaled output (e.g. 720p delivery of a 1080p project) scales the
    // anchor into output pixels instead of emitting project pixels.
    expect(drawtextTitlePosition({ ...box, titleAlign: 'center' }, 0.5, 0.5))
      .toEqual({ xExpr: '240-text_w/2', yExpr: '270-text_h/2' });
    expect(drawtextTitlePosition({ ...box, titleAlign: 'left' }, 2, 2).xExpr).toBe('480');
    // Full-canvas default box: centre anchor is the canvas centre.
    const full = { x: 0, y: 0, width: W, height: H };
    expect(drawtextTitlePosition({ ...full, titleAlign: 'center' }).xExpr).toBe('960-text_w/2');
    expect(drawtextTitlePosition({ ...full, titleAlign: 'left' }).xExpr).toBe('0');
    expect(drawtextTitlePosition({ ...full, titleAlign: 'right' }).xExpr).toBe('1920-text_w');
  });
});

describe('sanitizeTitleText', () => {
  it('trims and preserves intentional newlines', () => {
    expect(sanitizeTitleText('  line one\nline two  ')).toBe('line one\nline two');
  });

  it('rejects empty results and over-length text', () => {
    expect(sanitizeTitleText('   ')).toBeNull();
    expect(sanitizeTitleText('x'.repeat(TITLE_TEXT_MAX_LENGTH + 1))).toBeNull();
    expect(sanitizeTitleText('x'.repeat(TITLE_TEXT_MAX_LENGTH))).toBe(
      'x'.repeat(TITLE_TEXT_MAX_LENGTH),
    );
  });

  it('strips control characters but keeps tabs', () => {
    expect(sanitizeTitleText('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeTitleText('col\tumn')).toBe('col\tumn');
  });
});

describe('escapeDrawtext', () => {
  it('escapes drawtext delimiters in safe order', () => {
    expect(escapeDrawtext('back\\slash')).toBe('back\\\\slash');
    expect(escapeDrawtext('a: b')).toBe('a\\: b');
    expect(escapeDrawtext("don't")).toBe("don\\'t");
    expect(escapeDrawtext('100%')).toBe('100\\%');
  });

  it('encodes newlines as literal \\n escapes', () => {
    expect(escapeDrawtext('two\nlines')).toBe('two\\nlines');
  });

  it('preserves actual line feeds only when requested for title text', () => {
    const options = { preserveLineBreaks: true };

    expect(escapeDrawtext('two\nlines', options)).toBe('two\nlines');
    expect(escapeDrawtext('two\nlines')).toBe('two\\nlines');

    // A typed backslash followed by n is not an actual line break.
    const literal = String.raw`two\nlines`;
    expect(escapeDrawtext(literal, options)).toBe(String.raw`two\\nlines`);
    expect(escapeDrawtext(literal, options)).toBe(escapeDrawtext(literal));

    for (const text of ['back\\slash', 'a: b', "don't", '100%']) {
      expect(escapeDrawtext(text, options)).toBe(escapeDrawtext(text));
    }
  });

  it('survives the round trip a filter parser would do', () => {
    // The parser splits options on ':' and unescapes '\\' sequences; the
    // escaped form must therefore contain no raw delimiters.
    const dangerous = String.raw`C:\path 'quoted' 100%: done`;
    const escaped = escapeDrawtext(dangerous);
    expect(escaped).not.toMatch(/(?<!\\):/);
    expect(escaped).not.toMatch(/(?<!\\)'/);
  });
});

describe('DEFAULT_TITLE_STYLE', () => {
  it('is white at roughly a tenth of the frame height', () => {
    expect(DEFAULT_TITLE_STYLE.colorHex).toBe('#ffffff');
    expect(DEFAULT_TITLE_STYLE.sizeRatio).toBeGreaterThan(0);
    expect(DEFAULT_TITLE_STYLE.sizeRatio).toBeLessThan(0.5);
  });
});

describe('drawtextStyleParams background box (#507 fitted boxes)', () => {
  const height = 1080;

  it('pads the box with the clip value when one is set', () => {
    const params = drawtextStyleParams(
      { titleBackgroundColor: '#00000080', titleBackgroundPadding: 24 },
      height,
    );
    expect(params).toContain('box=1:boxcolor=0x00000080');
    expect(params).toContain('boxborderw=24');
  });

  it('falls back to the shared default padding so both render paths agree', () => {
    const params = drawtextStyleParams({ titleBackgroundColor: '#11223344' }, height);
    expect(params).toContain(`boxborderw=${TITLE_BACKGROUND_PADDING_DEFAULT}`);
  });

  it('emits no box without a background color, padding alone included', () => {
    expect(drawtextStyleParams({ titleBackgroundPadding: 40 }, height)).toBe('');
  });

  it('emits line_spacing only when a positive spacing is set', () => {
    expect(drawtextStyleParams({ titleLineSpacing: 12 }, height)).toContain('line_spacing=12');
    expect(drawtextStyleParams({ titleLineSpacing: 0 }, height)).toBe('');
    expect(drawtextStyleParams({}, height)).toBe('');
  });
});

describe('applyTitleFontCase (upstream #330)', () => {
  it('transforms the whole string including newlines', () => {
    expect(applyTitleFontCase('Mixed Case\nsecond line', 'upper')).toBe('MIXED CASE\nSECOND LINE');
    expect(applyTitleFontCase('Mixed Case', 'lower')).toBe('mixed case');
  });

  it('leaves text untouched for original and unset modes', () => {
    const text = 'MiXeD';
    expect(applyTitleFontCase(text, 'original')).toBe(text);
    expect(applyTitleFontCase(text, undefined)).toBe(text);
  });
});

describe('title variable-font axes (upstream #50)', () => {
  it('keeps in-range values, rounding weight/width to ints', () => {
    expect(sanitizeTitleVariationWght(700)).toBe(700);
    expect(sanitizeTitleVariationWght(700.6)).toBe(701);
    expect(sanitizeTitleVariationWdth(75)).toBe(75);
    expect(sanitizeTitleVariationWdth(75.4)).toBe(75);
    expect(sanitizeTitleVariationSlnt(-12)).toBe(-12);
    expect(sanitizeTitleVariationSlnt(12.5)).toBe(12.5);
    expect(sanitizeTitleVariationItal(1)).toBe(1);
    expect(sanitizeTitleVariationItal(0.5)).toBe(0.5);
  });

  it('drops out-of-range and non-numeric input', () => {
    expect(sanitizeTitleVariationWght(0)).toBeUndefined();
    expect(sanitizeTitleVariationWght(1001)).toBeUndefined();
    expect(sanitizeTitleVariationWght(Number.NaN)).toBeUndefined();
    expect(sanitizeTitleVariationWght('700')).toBeUndefined();
    expect(sanitizeTitleVariationWdth(49)).toBeUndefined();
    expect(sanitizeTitleVariationWdth(201)).toBeUndefined();
    expect(sanitizeTitleVariationSlnt(-91)).toBeUndefined();
    expect(sanitizeTitleVariationSlnt(91)).toBeUndefined();
    expect(sanitizeTitleVariationItal(-0.1)).toBeUndefined();
    expect(sanitizeTitleVariationItal(1.1)).toBeUndefined();
    expect(sanitizeTitleVariationItal(null)).toBeUndefined();
  });

  it('maps defaults to absent so presence always means non-default', () => {
    expect(sanitizeTitleVariationWght(TITLE_VARIATION_WGHT_DEFAULT)).toBeUndefined();
    expect(sanitizeTitleVariationWdth(TITLE_VARIATION_WDTH_DEFAULT)).toBeUndefined();
    expect(sanitizeTitleVariationSlnt(TITLE_VARIATION_SLNT_DEFAULT)).toBeUndefined();
    expect(sanitizeTitleVariationItal(TITLE_VARIATION_ITAL_DEFAULT)).toBeUndefined();
  });

  it('emits font-variation-settings only for non-default axes', () => {
    expect(titleVariationSettings({})).toBe('');
    expect(titleVariationSettings({
      titleVariationWght: TITLE_VARIATION_WGHT_DEFAULT,
      titleVariationWdth: TITLE_VARIATION_WDTH_DEFAULT,
      titleVariationSlnt: TITLE_VARIATION_SLNT_DEFAULT,
      titleVariationItal: TITLE_VARIATION_ITAL_DEFAULT,
    })).toBe('');
    expect(titleVariationSettings({ titleVariationWght: 700 })).toBe('"wght" 700');
    expect(titleVariationSettings({
      titleVariationWght: 700,
      titleVariationWdth: 75,
      titleVariationSlnt: -12,
      titleVariationItal: 1,
    })).toBe('"wght" 700, "wdth" 75, "slnt" -12, "ital" 1');
    // Invalid values never reach the canvas string.
    expect(titleVariationSettings({ titleVariationWght: 9999 })).toBe('');
  });

  it('detects the bake-routing condition', () => {
    expect(hasTitleVariations({})).toBe(false);
    expect(hasTitleVariations({ titleVariationWght: 400 })).toBe(false);
    expect(hasTitleVariations({ titleVariationWght: 9999 })).toBe(false);
    expect(hasTitleVariations({ titleVariationWght: 700 })).toBe(true);
    expect(hasTitleVariations({ titleVariationWdth: 80 })).toBe(true);
    expect(hasTitleVariations({ titleVariationSlnt: -8 })).toBe(true);
    expect(hasTitleVariations({ titleVariationItal: 1 })).toBe(true);
  });

  it('narrows hostile stored values on load without breaking', () => {
    const clean = { type: 'title', titleVariationWght: 700 };
    expect(narrowTitleVariationClip(clean)).toBe(clean);

    const tainted = {
      type: 'title',
      titleVariationWght: 9999,
      titleVariationWdth: 'wide',
      titleVariationSlnt: 0, // a stored default normalizes away
      titleVariationItal: 0.5,
    };
    const narrowed = narrowTitleVariationClip(tainted);
    expect(narrowed).not.toBe(tainted);
    expect(narrowed).toEqual({ type: 'title', titleVariationItal: 0.5 });

    // Non-title clips pass through untouched.
    const video = { type: 'video', titleVariationWght: 9999 };
    expect(narrowTitleVariationClip(video)).toBe(video);
  });
});

describe('title tracking + drop shadow (#330)', () => {
  it('sanitizes tracking to the upstream canvas-point range, default 0 dropped', () => {
    expect(sanitizeTitleTracking(10)).toBe(10);
    expect(sanitizeTitleTracking(-20)).toBe(-20);
    expect(sanitizeTitleTracking(100)).toBe(100);
    expect(sanitizeTitleTracking(2.5)).toBe(2.5);
    expect(sanitizeTitleTracking(0)).toBeUndefined();
    expect(sanitizeTitleTracking(-21)).toBeUndefined();
    expect(sanitizeTitleTracking(101)).toBeUndefined();
    expect(sanitizeTitleTracking(Number.NaN)).toBeUndefined();
    expect(sanitizeTitleTracking('10')).toBeUndefined();
    expect(titleTrackingOf({})).toBe(0);
    expect(titleTrackingOf({ titleTracking: 999 })).toBe(0);
    expect(titleTrackingOf({ titleTracking: -5 })).toBe(-5);
  });

  it('sanitizes shadow subfields to the upstream defaults being absent', () => {
    expect(sanitizeTitleShadowOffsetX(12)).toBe(12);
    expect(sanitizeTitleShadowOffsetX(0)).toBeUndefined();
    expect(sanitizeTitleShadowOffsetX(201)).toBeUndefined();
    expect(sanitizeTitleShadowOffsetY(-2)).toBeUndefined(); // upstream default
    expect(sanitizeTitleShadowOffsetY(8)).toBe(8);
    expect(sanitizeTitleShadowBlur(6)).toBeUndefined(); // upstream default
    expect(sanitizeTitleShadowBlur(0)).toBe(0);
    expect(sanitizeTitleShadowBlur(101)).toBeUndefined();
    expect(sanitizeTitleShadowColor('#FF0000CC')).toBe('#ff0000cc');
    expect(sanitizeTitleShadowColor('#ff0000')).toBe('#ff000099'); // 6-digit takes default alpha
    expect(sanitizeTitleShadowColor('#00000099')).toBeUndefined(); // canonical default
    expect(sanitizeTitleShadowColor('red')).toBeUndefined();
    expect(sanitizeTitleShadowColor(42)).toBeUndefined();
  });

  it('resolves the shadow over the upstream defaults (enabled false, 60% black, (0,-2), blur 6)', () => {
    expect(titleShadowOf({})).toEqual({
      enabled: false, color: '#00000099', offsetX: 0, offsetY: -2, blur: 6,
    });
    expect(titleShadowOf({ titleShadowEnabled: true })).toEqual({
      enabled: true, color: '#00000099', offsetX: 0, offsetY: -2, blur: 6,
    });
    expect(titleShadowOf({
      titleShadowEnabled: true, titleShadowColor: '#11223344',
      titleShadowOffsetX: 5, titleShadowOffsetY: 7, titleShadowBlur: 20,
    })).toEqual({ enabled: true, color: '#11223344', offsetX: 5, offsetY: 7, blur: 20 });
    expect(hasTitleShadow({ titleShadowEnabled: true })).toBe(true);
    expect(hasTitleShadow({ titleShadowEnabled: 'yes' })).toBe(false);
  });

  it('applies shadow patches with six-digit color preserving opacity, opacity winning last', () => {
    const draft: { titleShadowEnabled?: boolean; titleShadowColor?: string; titleShadowOffsetX?: number; titleShadowOffsetY?: number; titleShadowBlur?: number } = {};
    applyTitleShadowPatch(draft, { enabled: true, opacity: 0.8 });
    expect(draft.titleShadowColor).toBe('#000000cc'); // 0.8 * 255 = 204 = cc
    applyTitleShadowPatch(draft, { color: '#ff0000' });
    expect(draft.titleShadowColor).toBe('#ff0000cc'); // six-digit keeps opacity
    applyTitleShadowPatch(draft, { color: '#00ff0080', opacity: 0.5 });
    expect(draft.titleShadowColor).toBe('#00ff0080'); // 0.5 * 255 rounds to 128 = 80
    applyTitleShadowPatch(draft, { offsetX: 30, offsetY: -2, blur: 6 });
    expect(draft.titleShadowOffsetX).toBe(30);
    expect(draft.titleShadowOffsetY).toBeUndefined(); // default clears
    expect(draft.titleShadowBlur).toBeUndefined(); // default clears
    applyTitleShadowPatch(draft, { enabled: false });
    expect(draft.titleShadowEnabled).toBeUndefined();
  });

  it('narrows hostile or default-valued tracking/shadow fields on read', () => {
    const clean = { type: 'title', titleTracking: 10, titleShadowEnabled: true, titleShadowBlur: 12 };
    expect(narrowTitleTrackingShadowClip(clean)).toBe(clean);
    const tainted = {
      type: 'title', titleTracking: 999, titleShadowEnabled: 'yes',
      titleShadowColor: '#00000099', titleShadowOffsetX: 0,
      titleShadowOffsetY: 400, titleShadowBlur: 6,
    };
    expect(narrowTitleTrackingShadowClip(tainted)).toEqual({ type: 'title' });
    const video = { type: 'video', titleTracking: 999 };
    expect(narrowTitleTrackingShadowClip(video)).toBe(video);
  });

  it('drawtext carries neither tracking nor shadow (both bake instead)', () => {
    const params = drawtextStyleParams(
      { titleTracking: 10 } as never,
      1080,
    );
    expect(params).toBe('');
  });
});
describe('isAdvancedTitle (the one bake gate)', () => {
  /*
   * The two definitions this predicate replaced, verbatim. They were
   * byte-identical apart from their comments, which is why collapsing them was
   * safe -- but "were identical" is a claim about the past, so both copies
   * stay here as oracles and every case below must agree with all three.
   */
  const rendererBakeGate = (clip: Clip): boolean =>
    clip.type === 'title'
    && Boolean(clip.text)
    && (
      clip.titleFillMode !== undefined
      || (clip.titleBlurRadius ?? 0) > 0
      || (clip.titleTiltXDeg ?? 0) !== 0
      || (clip.titleTiltYDeg ?? 0) !== 0
      || hasTitleVariations(clip)
      || sanitizeTitleTracking(clip.titleTracking) !== undefined
      || hasTitleShadow(clip)
    );
  const mainBakeGate = (clip: Clip): boolean =>
    clip.type === 'title'
    && Boolean(clip.text)
    && (
      clip.titleFillMode !== undefined
      || (clip.titleBlurRadius ?? 0) > 0
      || (clip.titleTiltXDeg ?? 0) !== 0
      || (clip.titleTiltYDeg ?? 0) !== 0
      || hasTitleVariations(clip)
      || sanitizeTitleTracking(clip.titleTracking) !== undefined
      || hasTitleShadow(clip)
    );

  function titleClip(overrides: Partial<Clip> = {}): Clip {
    return {
      id: 'c1',
      assetId: '__title__',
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

  const FILLS = [undefined, 'footage', 'inverted'] as const;
  const BLURS = [undefined, 0, 6];
  const TILT_X = [undefined, 0, 12];
  const TILT_Y = [undefined, 0, -20];
  const AXES: Array<Partial<Clip>> = [
    {},
    { titleVariationWght: 700 },
    { titleVariationWdth: 75 },
    { titleVariationSlnt: -12 },
    { titleVariationItal: 1 },
    { titleVariationWght: TITLE_VARIATION_WGHT_DEFAULT }, // default, stays plain
    { titleVariationWght: 9999 }, // rejected by the sanitizer, stays plain
  ];

  it('agrees with both former definitions across every keyed-field combination', () => {
    let cases = 0;
    for (const titleFillMode of FILLS) {
      for (const titleBlurRadius of BLURS) {
        for (const titleTiltXDeg of TILT_X) {
          for (const titleTiltYDeg of TILT_Y) {
            for (const axes of AXES) {
              const clip = titleClip({
                ...(titleFillMode !== undefined ? { titleFillMode } : {}),
                ...(titleBlurRadius !== undefined ? { titleBlurRadius } : {}),
                ...(titleTiltXDeg !== undefined ? { titleTiltXDeg } : {}),
                ...(titleTiltYDeg !== undefined ? { titleTiltYDeg } : {}),
                ...axes,
              });
              const actual = isAdvancedTitle(clip);
              expect([rendererBakeGate(clip), mainBakeGate(clip)]).toEqual([actual, actual]);
              cases += 1;
            }
          }
        }
      }
    }
    expect(cases).toBe(3 * 3 * 3 * 3 * 7);
  });

  it('classifies a plain title the same way all three copies do', () => {
    // Every field drawtext CAN express, so no bake is required.
    const plain = titleClip({
      titleColor: '#ffcc00',
      titleBold: true,
      titleFontFamily: 'Georgia',
      titleAlign: 'left',
      titleLineSpacing: 6,
      titleBackgroundColor: '#00000080',
      titleStrokeWidth: 2,
      titleStrokeColor: '#000000',
    });
    expect(isAdvancedTitle(plain)).toBe(false);
    expect(rendererBakeGate(plain)).toBe(false);
    expect(mainBakeGate(plain)).toBe(false);
  });

  it('agrees on the type and text guards, which gate every keyed field', () => {
    const cases: Clip[] = [
      titleClip({ type: 'video', titleFillMode: 'footage' }),
      titleClip({ type: 'audio', titleFillMode: 'footage' }),
      titleClip({ text: '', titleFillMode: 'footage' }),
      titleClip({ text: undefined, titleFillMode: 'footage' }),
      titleClip({ titleFillMode: 'footage' }),
    ];
    for (const clip of cases) {
      const actual = isAdvancedTitle(clip);
      expect(rendererBakeGate(clip)).toBe(actual);
      expect(mainBakeGate(clip)).toBe(actual);
    }
    // Only the clip that is a title AND has text reaches the keyed fields.
    expect(cases.map((clip) => isAdvancedTitle(clip))).toEqual([false, false, false, false, true]);
  });

  it('routes non-zero tracking and enabled shadow to a bake (#330)', () => {
    expect(isAdvancedTitle(titleClip({ titleTracking: 10 }))).toBe(true);
    expect(isAdvancedTitle(titleClip({ titleTracking: -20 }))).toBe(true);
    expect(isAdvancedTitle(titleClip({ titleShadowEnabled: true }))).toBe(true);
    expect(isAdvancedTitle(titleClip({
      titleTracking: 10, titleShadowEnabled: true,
      titleShadowColor: '#ff000080', titleShadowOffsetX: 4, titleShadowBlur: 12,
    }))).toBe(true);
    // Defaults and hostile values stay on the byte-identical plain path.
    expect(isAdvancedTitle(titleClip({ titleTracking: 0 }))).toBe(false);
    expect(isAdvancedTitle(titleClip({ titleTracking: 999 }))).toBe(false);
    expect(isAdvancedTitle(titleClip({ titleShadowEnabled: false }))).toBe(false);
    expect(isAdvancedTitle(titleClip({ titleShadowOffsetX: 40 }))).toBe(false); // subfields alone cast nothing
  });
  it('routes each advanced feature to a bake in all three copies', () => {
    const advanced: Clip[] = [
      titleClip({ titleFillMode: 'footage' }),
      titleClip({ titleFillMode: 'inverted' }),
      titleClip({ titleBlurRadius: 4 }),
      titleClip({ titleTiltXDeg: 12 }),
      titleClip({ titleTiltYDeg: -20 }),
      titleClip({ titleVariationWght: 700 }),
      titleClip({ titleVariationWdth: 75 }),
      titleClip({ titleVariationSlnt: -12 }),
      titleClip({ titleVariationItal: 1 }),
    ];
    for (const clip of advanced) {
      const actual = isAdvancedTitle(clip);
      expect(actual).toBe(true);
      expect(rendererBakeGate(clip)).toBe(actual);
      expect(mainBakeGate(clip)).toBe(actual);
    }
  });

  it('treats explicit zero tilt and default axes as plain', () => {
    const plain = titleClip({
      titleTiltXDeg: 0,
      titleTiltYDeg: 0,
      titleBlurRadius: 0,
      titleVariationWght: TITLE_VARIATION_WGHT_DEFAULT,
      titleVariationWdth: TITLE_VARIATION_WDTH_DEFAULT,
      titleVariationSlnt: TITLE_VARIATION_SLNT_DEFAULT,
      titleVariationItal: TITLE_VARIATION_ITAL_DEFAULT,
    });
    expect(isAdvancedTitle(plain)).toBe(false);
    expect(rendererBakeGate(plain)).toBe(false);
    expect(mainBakeGate(plain)).toBe(false);
  });
});

describe('footage matte color (upstream #530)', () => {
  const draft = (overrides: Partial<Clip> = {}): Clip => ({
    id: 'c1', type: 'title', text: 'Stencil',
    ...overrides,
  } as Clip);

  it('derives the matte from the text color, never the background color', () => {
    expect(titleFootageMatteColor({ titleColor: '#00ff00' })).toBe('#00ff00');
    // Stored-project rule: a pre-#530 project whose matte was its
    // background color now adopts its stored text color (upstream
    // intentionally, no per-clip compat state); explicit white stays
    // representable.
    expect(titleFootageMatteColor(draft({ titleColor: '#ffffff', titleBackgroundColor: '#12345678' }))).toBe('#ffffff');
    expect(titleFootageMatteColor(draft({ titleColor: '#ff0000', titleBackgroundColor: '#0000ff80' }))).toBe('#ff0000');
  });

  it('falls back to black only when no text color is stored', () => {
    expect(TITLE_FOOTAGE_MATTE_DEFAULT).toBe('#000000');
    expect(titleFootageMatteColor({})).toBe('#000000');
    expect(titleFootageMatteColor(draft({ titleBackgroundColor: '#12345678' }))).toBe('#000000');
  });

  it('stamps black on entering footage without an explicit matte color', () => {
    const clip = draft({ titleColor: '#ffcc00' });
    applyTitleFillMode(clip, 'footage');
    expect(clip.titleFillMode).toBe('footage');
    expect(clip.titleColor).toBe('#000000');
    expect(titleFootageMatteColor(clip)).toBe('#000000');
  });

  it('keeps an explicit matte color supplied on entry', () => {
    const clip = draft({ titleColor: '#ffcc00' });
    applyTitleFillMode(clip, 'footage', '#00ff00');
    expect(clip.titleColor).toBe('#00ff00');
  });

  it('preserves the matte on repeated footage updates and single-step undo shape', () => {
    const clip = draft({ titleColor: '#00ff00', titleFillMode: 'footage' });
    applyTitleFillMode(clip, 'footage');
    expect(clip.titleColor).toBe('#00ff00');
    // inverted -> footage is also an entry: black again.
    const fromInverted = draft({ titleColor: '#00ff00', titleFillMode: 'inverted' });
    applyTitleFillMode(fromInverted, 'footage');
    expect(fromInverted.titleColor).toBe('#000000');
  });

  it('returns to solid without touching the text color', () => {
    const clip = draft({ titleColor: '#000000', titleFillMode: 'footage' });
    applyTitleFillMode(clip, 'color');
    expect(clip.titleFillMode).toBeUndefined();
    expect(clip.titleColor).toBe('#000000');
  });
});

describe('animated text size (#539: scale tracks reuse)', () => {
  const scaleClip = (overrides: Partial<Clip> = {}): Clip => ({
    type: 'title',
    scaleX: 1,
    scaleY: 1,
    ...overrides,
  } as Clip);

  it('is 1 without a scale track and for non-title clips', () => {
    expect(titleTextScaleAt(scaleClip(), 10)).toBe(1);
    expect(hasAnimatedTitleSize(scaleClip())).toBe(false);
    expect(titleTextScaleAt(scaleClip({
      type: 'video',
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    }), 15)).toBe(1);
  });

  it('samples the minimum of the per-axis ratios against the static scale', () => {
    const clip = scaleClip({
      scaleX: 2,
      scaleY: 1,
      motionScaleX: [{ frame: 0, value: 2 }, { frame: 30, value: 6 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 30, value: 1.5 }],
    });
    // Frame 15: sx ratio 4/2 = 2, sy ratio 1.25/1 = 1.25 — the minimum wins,
    // mirroring upstream textScaleAt (matching ratios grow uniformly).
    expect(titleTextScaleAt(clip, 15)).toBeCloseTo(1.25, 9);
    expect(titleTextScaleAt(clip, 0)).toBe(1);
    expect(titleTextScaleAt(clip, 30)).toBe(1.5);
    // Clamped outside the ends, like evaluateMotion everywhere else.
    expect(titleTextScaleAt(clip, 90)).toBe(1.5);
  });

  it('treats a missing axis track as ratio 1 and honors easing', () => {
    const clip = scaleClip({
      motionScaleX: sanitizeMotion([{ frame: 0, value: 1, easing: 'easeIn' }, { frame: 30, value: 3 }]),
    });
    // easeIn midpoint is 0.25 of the way: 1 + 2*0.25 = 1.5. The absent
    // Y axis does not cap the factor at 1 (per-axis tracks, min over the
    // animated axes only).
    expect(titleTextScaleAt(clip, 15)).toBeCloseTo(1.5, 9);
  });

  it('degrades hostile tracks and static scales to static size', () => {
    expect(titleTextScaleAt(scaleClip({
      motionScaleX: [{ frame: 0, value: -1 }, { frame: 30, value: -2 }],
    }), 15)).toBe(1);
    expect(titleTextScaleAt(scaleClip({
      scaleX: 0,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    }), 15)).toBe(1);
  });

  it('builds a quoted min-ratio fontsize expression, and none when static', () => {
    const clip = scaleClip({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    });
    const expr = titleFontSizeExpression(clip, 108, 1 / 30);
    expect(expr).toBeDefined();
    expect(expr).toContain('max(8,108.0000*('); // 8px floor mirrors drawTitle
    expect(expr).toContain('min(');
    expect(expr).toContain('if(lte(t,');
    expect(expr).toContain('if(gt(');
    expect(titleFontSizeExpression(scaleClip(), 108, 1 / 30)).toBeUndefined();
    expect(titleFontSizeExpression(scaleClip({
      scaleX: 0,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    }), 108, 1 / 30)).toBeUndefined();
    const single = titleFontSizeExpression(scaleClip({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    }), 108, 1 / 30);
    expect(single).toBeDefined();
    expect(single).not.toContain('min(');
  });

  it('clamps each axis to its first value before the first keyframe (preview parity)', () => {
    // Keys (60,1),(90,2) at 30fps: at frame 45 (1.5s) preview clamps to
    // factor 1, while the raw motionExpression first segment extrapolates
    // to 0.5. The title expression must clamp per axis before 2.000000s
    // and keep the segment interpolation between the keys unchanged.
    const clip = scaleClip({
      motionScaleX: [{ frame: 60, value: 1 }, { frame: 90, value: 2 }],
    });
    expect(titleTextScaleAt(clip, 45)).toBe(1);
    const expr = titleFontSizeExpression(clip, 108, 1 / 30);
    expect(expr).toBeDefined();
    expect(expr).toContain('if(lt(t,2.000000),1.0000,if(lte(t,3.000000),1.0000+1.000000*');
    expect(expr).toContain('max(8,');
  });
  it('exposes the guarded factor expression without the drawtext 8px floor', () => {
    const clip = scaleClip({
      motionScaleX: [{ frame: 60, value: 1 }, { frame: 90, value: 2 }],
    });
    const expr = titleTextScaleExpression(clip, 1 / 30);
    expect(expr).toBeDefined();
    // Same per-axis before-first-keyframe clamp as the drawtext path.
    expect(expr).toContain('if(lt(t,2.000000),1.0000,if(lte(t,3.000000),1.0000+1.000000*');
    expect(expr).toContain('if(gt(');
    expect(expr).not.toContain('max(8,');
    expect(titleTextScaleExpression(scaleClip(), 1 / 30)).toBeUndefined();
    expect(titleTextScaleExpression(scaleClip({
      scaleX: 0,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    }), 1 / 30)).toBeUndefined();
  });

  it('finds the peak factor at breakpoints, endpoints, and axis crossings', () => {
    // Growing single axis: peak at the last keyframe even when the clip
    // runs past it (clamped tail), earliest frame attaining it.
    const grown = scaleClip({
      startFrame: 0,
      durationFrames: 90,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    } as Partial<Clip>);
    expect(peakTitleTextScale(grown)).toEqual({ frame: 30, scale: 2 });
    // Shrinking only: the static size at the clip start is the peak.
    const shrunk = scaleClip({
      startFrame: 10,
      durationFrames: 30,
      motionScaleX: [{ frame: 10, value: 1 }, { frame: 40, value: 0.5 }],
    } as Partial<Clip>);
    expect(peakTitleTextScale(shrunk)).toEqual({ frame: 10, scale: 1 });
    // Opposite axes cross mid-segment: min(rx, ry) peaks at the crossing
    // (frame 15, factor 1.5), above every breakpoint value (1 at both ends).
    const crossed = scaleClip({
      startFrame: 0,
      durationFrames: 30,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      motionScaleY: [{ frame: 0, value: 2 }, { frame: 30, value: 1 }],
    } as Partial<Clip>);
    const peak = peakTitleTextScale(crossed);
    expect(peak.scale).toBeCloseTo(1.5, 6);
    expect(peak.frame).toBeCloseTo(15, 3);
    expect(titleTextScaleAt(crossed, peak.frame)).toBeCloseTo(peak.scale, 9);
    // Static and invalid-static clips peak at 1 on their start frame.
    expect(peakTitleTextScale(scaleClip({ startFrame: 5, durationFrames: 30 } as Partial<Clip>)))
      .toEqual({ frame: 5, scale: 1 });
    expect(peakTitleTextScale(scaleClip({
      startFrame: 5,
      durationFrames: 30,
      scaleX: 0,
      motionScaleX: [{ frame: 5, value: 1 }, { frame: 35, value: 2 }],
    } as Partial<Clip>))).toEqual({ frame: 5, scale: 1 });
  });

  it('finds the minimum factor the baker pads against', () => {
    const shrunk = scaleClip({
      startFrame: 10,
      durationFrames: 30,
      motionScaleX: [{ frame: 10, value: 1 }, { frame: 40, value: 0.5 }],
    } as Partial<Clip>);
    expect(minTitleTextScale(shrunk)).toEqual({ frame: 40, scale: 0.5 });
    const grown = scaleClip({
      startFrame: 0,
      durationFrames: 30,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      motionScaleY: [{ frame: 0, value: 2 }, { frame: 30, value: 1 }],
    } as Partial<Clip>);
    // Crossing axes: min-of-ratios dips to 1 at both ends, peaks mid-way.
    expect(minTitleTextScale(grown)).toEqual({ frame: 0, scale: 1 });
    expect(minTitleTextScale(scaleClip({ startFrame: 5, durationFrames: 30 } as Partial<Clip>)))
      .toEqual({ frame: 5, scale: 1 });
  });
});

describe('tilted title hit testing (#519)', () => {
  // Upstream PreviewSelectionTests.tiltedTextUsesProjectedHitTarget shape:
  // 320x180 canvas, centred 192x36 text box, 60 degree Y tilt.
  const canvas = { width: 320, height: 180 };
  const tilted = { x: 64, y: 72, width: 192, height: 36, titleTiltYDeg: 60 };

  it('contains the centre and misses where the axis box would hit', () => {
    expect(pointInTitleClip({ x: 160, y: 90 }, tilted, canvas)).toBe(true);
    // Inside the unprojected box (64..256, 72..108) but left of the
    // projected left edge, so the quad test misses where a box test hits.
    expect(pointInTitleClip({ x: 90, y: 90 }, tilted, canvas)).toBe(false);
  });

  it('includes points exactly on the projected boundary', () => {
    const corners = titleClipTiltCorners(tilted, canvas);
    const onTopEdge = {
      x: (corners.topLeft.x + corners.topRight.x) / 2,
      y: (corners.topLeft.y + corners.topRight.y) / 2,
    };
    expect(pointInTitleClip(onTopEdge, tilted, canvas)).toBe(true);
    expect(tiltCornersContainPoint(corners, corners.bottomLeft)).toBe(true);
  });

  it('keeps a near-axis boundary point inside despite projection noise', () => {
    // 1 degree tilt: the projected top-edge midpoint is mathematically on
    // the edge but its edge cross lands ~1e-15 outside without tolerance.
    const barely = { x: 64, y: 72, width: 192, height: 36, titleTiltYDeg: 1 };
    const corners = titleClipTiltCorners(barely, canvas);
    const onTopEdge = {
      x: (corners.topLeft.x + corners.topRight.x) / 2,
      y: (corners.topLeft.y + corners.topRight.y) / 2,
    };
    expect(pointInTitleClip(onTopEdge, barely, canvas)).toBe(true);
  });

  it('samples the renderer bilinear patch, not a direct rect projection', () => {
    // The renderer projects the full canvas and bilinearly interpolates;
    // the box right edge midpoint lands at x=228.5, where a direct
    // projection of the clip rect would put it at x=215.2.
    const corners = titleClipTiltCorners(tilted, canvas);
    const rightEdgeMidX = (corners.topRight.x + corners.bottomRight.x) / 2;
    expect(rightEdgeMidX).toBeCloseTo(228.53, 1);
    expect(pointInTitleClip({ x: 228, y: 90 }, tilted, canvas)).toBe(true);
    expect(pointInTitleClip({ x: 232, y: 90 }, tilted, canvas)).toBe(false);
  });

  it('is plain inclusive box containment when untilted (regression)', () => {
    const plain = { x: 64, y: 72, width: 192, height: 36 };
    expect(isTitleTilted({ titleTiltXDeg: undefined, titleTiltYDeg: undefined })).toBe(false);
    expect(isTitleTilted({ ...plain, titleTiltXDeg: 0, titleTiltYDeg: 0 })).toBe(false);
    expect(pointInTitleClip({ x: 64, y: 72 }, plain, canvas)).toBe(true);
    expect(pointInTitleClip({ x: 256, y: 108 }, plain, canvas)).toBe(true);
    expect(pointInTitleClip({ x: 90, y: 90 }, plain, canvas)).toBe(true);
    expect(pointInTitleClip({ x: 63, y: 90 }, plain, canvas)).toBe(false);
    expect(pointInTitleClip({ x: 160, y: 109 }, plain, canvas)).toBe(false);
  });

  it('detects either tilt axis and refuses a degenerate tilted box', () => {
    expect(isTitleTilted({ titleTiltXDeg: -1 })).toBe(true);
    expect(isTitleTilted({ titleTiltYDeg: 89 })).toBe(true);
    const degenerate = { x: 64, y: 72, width: 0, height: 36, titleTiltYDeg: 60 };
    expect(pointInTitleClip({ x: 64, y: 90 }, degenerate, canvas)).toBe(false);
  });

  it('matches upstream TextTiltCorners.contains on a plain quad', () => {
    const quad = {
      topLeft: { x: 0, y: 0 }, topRight: { x: 10, y: 0 },
      bottomRight: { x: 10, y: 10 }, bottomLeft: { x: 0, y: 10 },
    };
    expect(tiltCornersContainPoint(quad, { x: 5, y: 5 })).toBe(true);
    expect(tiltCornersContainPoint(quad, { x: 0, y: 5 })).toBe(true);
    expect(tiltCornersContainPoint(quad, { x: 10, y: 10 })).toBe(true);
    expect(tiltCornersContainPoint(quad, { x: -1, y: 5 })).toBe(false);
    expect(tiltCornersContainPoint(quad, { x: 5, y: 11 })).toBe(false);
  });
});

