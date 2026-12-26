/**
 * Caption preview overlay (#511) and its panel switch, rendered to static
 * markup like the neighbouring Captions panel fields (no DOM harness
 * exists). The pure view is rendered with explicit props — the
 * store-bound wrapper reads its initial snapshot under server rendering,
 * so engagement/dismissal gating is covered at the store level in
 * ui-caption-preview.test.ts and the wrapper's initial (unengaged) null
 * here. The sample must read with the default title style generation
 * writes, carry its position for assistive tech, show center guides only
 * at the snapped center, and keep pointer events on the sample and the
 * close button alone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CaptionPreviewOverlay,
  CaptionPreviewOverlayView,
  captionPreviewSampleStyle,
} from './CaptionPreviewOverlay';
import { CaptionPreviewToggle } from '../MediaBin';
import { DEFAULT_TITLE_STYLE } from '../../../shared/editor/title';
import { CAPTION_PREVIEW_SAMPLE_TEXT } from '../../../shared/captions/preview';

const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

beforeEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['en-US'], language: 'en-US' },
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
  });
});

function renderView(center: { x: number; y: number } = { x: 0.5, y: 0.9 }) {
  return renderToStaticMarkup(React.createElement(CaptionPreviewOverlayView, {
    displayWidth: 800,
    displayHeight: 450,
    center,
    onCenterChange: () => {},
    onDismiss: () => {},
    animation: 'off',
    highlightColor: '#ffd900ff',
  }));
}

describe('CaptionPreviewOverlay (#511)', () => {
  it('renders the sample caption with the generated-caption style', () => {
    const markup = renderView();

    expect(markup).toContain('data-caption-preview-overlay');
    expect(markup).toContain('data-caption-preview-sample');
    expect(markup).toContain(CAPTION_PREVIEW_SAMPLE_TEXT);
    expect(markup).toContain(`color:${DEFAULT_TITLE_STYLE.colorHex}`);
    // sizeRatio of the display height: 0.09 * 450.
    expect(markup).toContain(`font-size:${DEFAULT_TITLE_STYLE.sizeRatio * 450}px`);
    // Default center: horizontally centered (left 50%), near the bottom.
    expect(markup).toContain('left:50%');
    expect(markup).toContain('top:90%');
    // Position-independent layout width, so dragging cannot reflow it.
    expect(markup).toContain('width:max-content');
  });

  it('styles the sample at project scale from the title style', () => {
    const style = captionPreviewSampleStyle(1080);
    expect(style.color).toBe(DEFAULT_TITLE_STYLE.colorHex);
    expect(style.fontSize).toBe(`${DEFAULT_TITLE_STYLE.sizeRatio * 1080}px`);
  });

  it('is labelled for keyboard use and reports its position', () => {
    const markup = renderView();

    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain('Caption preview position');
    expect(markup).toContain('arrow keys');
    expect(markup).toContain('aria-valuetext="Horizontal 50%, vertical 90%"');
    expect(markup).toContain('data-caption-preview-close');
    expect(markup).toContain('aria-label="Hide caption preview"');
  });

  it('keeps pointer events on the sample and close button only', () => {
    const markup = renderView();

    expect(markup).toContain('pointer-events-none');
    expect(markup).toContain('pointer-events-auto');
  });

  it('shows a center guide only on a snapped axis', () => {
    // Default center (0.5, 0.9): vertical guide only.
    expect(renderView().match(/bg-accent/g)).toHaveLength(1);
    // Both axes snapped: both guides.
    expect(renderView({ x: 0.5, y: 0.5 }).match(/bg-accent/g)).toHaveLength(2);
    expect(renderView({ x: 0.3, y: 0.9 })).not.toContain('bg-accent');
  });

  it('the store-bound wrapper renders nothing while unengaged', () => {
    const markup = renderToStaticMarkup(React.createElement(CaptionPreviewOverlay, {
      displayWidth: 800,
      displayHeight: 450,
    }));
    expect(markup).toBe('');
  });
});

describe('CaptionPreviewToggle (#511)', () => {
  function renderToggle(value: boolean, disabled = false): string {
    return renderToStaticMarkup(React.createElement(CaptionPreviewToggle, {
      value,
      onChange: () => {},
      disabled,
    }));
  }

  it('shows the Preview switch on', () => {
    const markup = renderToggle(true);
    expect(markup).toContain('data-caption-preview-toggle');
    expect(markup).toContain('Preview');
    expect(markup).toContain('data-caption-preview-switch');
    expect(markup).toContain('aria-label="Preview captions over the timeline footage"');
    expect(markup).toContain('checked=""');
  });

  it('shows the Preview switch off and follows the busy state', () => {
    expect(renderToggle(false)).not.toContain('checked=""');
    expect(renderToggle(true, true)).toContain('disabled=""');
  });
});
describe('CaptionPreviewOverlay animation (#524)', () => {
  it('renders per-word tokens with their own state for a per-word preset', () => {
    const markup = renderToStaticMarkup(React.createElement(CaptionPreviewOverlayView, {
      displayWidth: 800,
      displayHeight: 450,
      center: { x: 0.5, y: 0.9 },
      onCenterChange: () => {},
      onDismiss: () => {},
      animation: 'wordReveal',
      highlightColor: '#ffd900ff',
    }));
    expect(markup).toContain('data-caption-preview-word="0"');
    expect(markup).toContain('data-caption-preview-word="4"');
  });

  it('renders the typewriter substring for the typewriter preset', () => {
    const markup = renderToStaticMarkup(React.createElement(CaptionPreviewOverlayView, {
      displayWidth: 800,
      displayHeight: 450,
      center: { x: 0.5, y: 0.9 },
      onCenterChange: () => {},
      onDismiss: () => {},
      animation: 'typewriter',
      highlightColor: '#ffd900ff',
    }));
    // The full sample is reserved invisibly for layout; only the prefix shows.
    expect(markup).toContain('visibility:hidden');
    const visible = /<span class="absolute inset-0 text-left">([^<]*)<\/span>/.exec(markup);
    expect(visible).not.toBeNull();
    expect(visible![1]!.length).toBeLessThan('Captions will look like this'.length);
    expect('Captions will look like this'.startsWith(visible![1]!.replaceAll('|', ''))).toBe(true);
    expect(markup).not.toContain('data-caption-preview-word');
  });
});
