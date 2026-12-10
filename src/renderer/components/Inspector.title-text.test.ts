/**
 * The Inspector's title text style rows (upstream #525/#529/#519/#330/#509):
 * fill mode, blur, tilt, line spacing, tracking, font case, alignment,
 * and the drop shadow group (hidden sub-controls while disabled).
 *
 * Rendered to static markup because the contract is which controls exist
 * and which segment each clip state presses; the one-undo-step write
 * behind every row is pinned in `lib/title-text-controls.test.ts`. The
 * matte color row checks live here too: labelled Matte color in footage
 * mode (it IS the stencil matte, #530) and hidden for inverted, whose
 * glyphs ignore color.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../shared/types/project';
import type { EditorController } from '../../shared/editor/controller';

// The style/color controls take clip + controller as props; the store
// stand-in only keeps the module import inert (sibling sections read it).
vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) => selector({
    getScopeTimeline: () => ({ clips: [], playheadFrame: 0 }),
    controller: { applyClipProperties: () => {} },
  }),
}));

vi.mock('../store/grade-presets', () => ({
  useGradePresetsStore: (selector: (state: unknown) => unknown) => selector({
    presets: [],
    save: async () => null,
    remove: async () => false,
  }),
}));

const { TitleColorControls, TitleTextStyleControls } = await import('./Inspector');

const controller = { applyClipProperties: () => {} } as unknown as EditorController;

/** Only the fields the controls read matter; the rest of Clip is irrelevant. */
function clipWith(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    type: 'title',
    startFrame: 0,
    durationFrames: 90,
    scaleX: 1,
    scaleY: 1,
    text: 'Hello',
    ...overrides,
  } as Clip;
}

const renderStyle = (clip: Clip) =>
  renderToStaticMarkup(React.createElement(TitleTextStyleControls, { clipId: clip.id, clip, controller }));

const renderColor = (clip: Clip) =>
  renderToStaticMarkup(React.createElement(TitleColorControls, { clipId: clip.id, clip, controller }));

describe('Inspector title text style rows', () => {
  it('renders nothing for a non-title clip', () => {
    expect(renderStyle(clipWith({ type: 'video' }))).toBe('');
  });

  it('renders every row for a default title, defaults pressed', () => {
    const html = renderStyle(clipWith({}));
    // Fill segments.
    expect(html).toContain('aria-label="Title fill mode"');
    expect(html).toContain('data-title-fill-mode="color"');
    expect(html).toContain('data-title-fill-mode="footage"');
    expect(html).toContain('data-title-fill-mode="inverted"');
    expect(html).toContain('aria-pressed="true"');
    // Numeric sliders with their accessible names and spoken values.
    expect(html).toContain('aria-label="Title blur radius"');
    expect(html).toContain('aria-valuetext="0px"');
    expect(html).toContain('aria-label="Title tilt X"');
    expect(html).toContain('aria-label="Title tilt Y"');
    expect(html).toContain('aria-label="Title line spacing"');
    // Font case segments (the stored enum has no title-case value).
    expect(html).toContain('aria-label="Title font case"');
    expect(html).toContain('data-title-font-case="original"');
    expect(html).toContain('data-title-font-case="upper"');
    expect(html).toContain('data-title-font-case="lower"');
    // Alignment segments.
    expect(html).toContain('aria-label="Title alignment"');
    expect(html).toContain('data-title-align="left"');
    expect(html).toContain('data-title-align="center"');
    expect(html).toContain('data-title-align="right"');
  });

  it('presses the segments and slider positions the clip actually stores', () => {
    const html = renderStyle(clipWith({
      titleFillMode: 'footage',
      titleBlurRadius: 6,
      titleTiltXDeg: 30,
      titleTiltYDeg: -20,
      titleLineSpacing: 12,
      titleFontCase: 'upper',
      titleAlign: 'left',
    }));
    expect(html).toContain('value="6"');
    expect(html).toContain('aria-valuetext="6px"');
    expect(html).toContain('aria-valuetext="30°"');
    expect(html).toContain('aria-valuetext="-20°"');
    expect(html).toContain('aria-valuetext="12px"');
    // Exactly the stored segments are pressed: one per segmented row.
    expect(html.match(/aria-pressed="true"/g) ?? []).toHaveLength(3);
    expect(html).toContain('data-title-fill-mode="footage"');
    expect(html).toContain('data-title-font-case="upper"');
    expect(html).toContain('data-title-align="left"');
  });

  it('clamps a hand-edited out-of-range stored value onto its slider', () => {
    const html = renderStyle(clipWith({ titleBlurRadius: 100, titleTiltXDeg: 120 }));
    expect(html).toContain('aria-valuetext="64px"');
    expect(html).toContain('aria-valuetext="89°"');
  });
});

describe('Inspector title tracking and drop shadow rows (#330)', () => {
  it('renders the tracking slider and an unchecked drop shadow toggle for a default title, sub-controls hidden', () => {
    const html = renderStyle(clipWith({}));
    expect(html).toContain('aria-label="Title tracking"');
    expect(html).toContain('aria-valuetext="0px"');
    expect(html).toContain('aria-label="Title drop shadow"');
    expect(html).toContain('Drop shadow');
    // React omits the attribute for an unchecked controlled input, so
    // the absence of checked is the default-off proof. While disabled
    // the whole sub-group hides, like the chroma key sliders.
    expect(html).not.toContain('checked');
    expect(html).not.toContain('aria-label="Title shadow color"');
    expect(html).not.toContain('aria-label="Title shadow opacity"');
    expect(html).not.toContain('aria-label="Title shadow offset X"');
    expect(html).not.toContain('aria-label="Title shadow offset Y"');
    expect(html).not.toContain('aria-label="Title shadow blur"');
  });

  it('hides the shadow sub-controls even when subfields are stored but disabled', () => {
    const html = renderStyle(clipWith({
      titleShadowColor: '#11223380',
      titleShadowOffsetX: 10,
      titleShadowBlur: 12,
    }));
    expect(html).toContain('aria-label="Title drop shadow"');
    expect(html).not.toContain('checked');
    expect(html).not.toContain('aria-label="Title shadow color"');
  });

  it('shows the stored shadow when enabled: six-digit color, opacity percent, offsets, and blur', () => {
    const html = renderStyle(clipWith({
      titleTracking: 14,
      titleShadowEnabled: true,
      titleShadowColor: '#11223380',
      titleShadowOffsetX: 10,
      titleShadowOffsetY: 4,
      titleShadowBlur: 12,
    }));
    expect(html).toContain('checked');
    // The native color input takes the six-digit RGB; the alpha byte
    // (0x80) lives on the opacity slider as a rounded percent.
    expect(html).toContain('aria-label="Title shadow color"');
    expect(html).toContain('value="#112233"');
    expect(html).toContain('aria-label="Title shadow opacity"');
    expect(html).toContain('aria-valuetext="50%"');
    expect(html).toContain('aria-label="Title shadow offset X"');
    expect(html).toContain('aria-valuetext="10px"');
    expect(html).toContain('aria-label="Title shadow offset Y"');
    expect(html).toContain('aria-valuetext="4px"');
    expect(html).toContain('aria-label="Title shadow blur"');
    // Each spoken value is asserted on its own input, so a slider
    // showing another field's value (or its default) still fails:
    // tracking is 14px here, the stored shadow blur is 12px.
    const inputTag = (label: string) =>
      html.match(new RegExp('<input[^>]*aria-label="' + label + '"[^>]*>'))?.[0] ?? '';
    expect(inputTag('Title tracking')).toContain('aria-valuetext="14px"');
    expect(inputTag('Title shadow blur')).toContain('aria-valuetext="12px"');
  });

  it('shows the upstream shadow defaults when enabled with nothing stored', () => {
    const html = renderStyle(clipWith({ titleShadowEnabled: true }));
    expect(html).toContain('value="#000000"');
    expect(html).toContain('aria-valuetext="60%"');
    expect(html).toContain('aria-valuetext="0px"');
    expect(html).toContain('aria-valuetext="-2px"');
    expect(html).toContain('aria-valuetext="6px"');
  });

  it('clamps a hand-edited out-of-range tracking value onto its slider', () => {
    const html = renderStyle(clipWith({ titleTracking: 500 }));
    expect(html).toContain('aria-valuetext="100px"');
  });
});


describe('Inspector title color row visibility (#530)', () => {
  it('labels the row Title color for a solid title', () => {
    const html = renderColor(clipWith({ titleColor: '#ffffff' }));
    expect(html).toContain('Title color');
    expect(html).not.toContain('Matte color');
  });

  it('labels the row Matte color in footage mode, live with the matte value', () => {
    const html = renderColor(clipWith({ titleFillMode: 'footage', titleColor: '#ff0000' }));
    expect(html).toContain('Matte color');
    expect(html).toContain('value="#ff0000"');
    expect(html).toContain('aria-label="Title matte color"');
  });

  it('hides the row entirely for inverted fill', () => {
    expect(renderColor(clipWith({ titleFillMode: 'inverted' }))).toBe('');
  });
});
