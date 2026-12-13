/**
 * Captions close-gaps slider (#510). No DOM harness exists, so the field is
 * rendered to static markup like the audio-track picker next to it: the
 * untouched plan must read as the planner default (0.5s, so generation
 * sends what it always sent), 0 must read as off with gaps staying exact,
 * and a chosen value must survive the same narrowing the transcribe and
 * placement paths apply to the plan the panel sends.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CaptionCloseGapField, resolveCaptionCloseGapSec } from './MediaBin';
import {
  CAPTION_CLOSE_GAP_DEFAULT_SEC,
  normalizeCaptionPlanOptions,
  type CaptionPlanOptions,
} from '../../shared/captions/planner';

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

function render(value: number | undefined, disabled = false): string {
  return renderToStaticMarkup(React.createElement(CaptionCloseGapField, {
    value,
    onChange: () => {},
    disabled,
  }));
}

describe('CaptionCloseGapField (#510)', () => {
  it('shows the planner default while the stored plan has no value', () => {
    const markup = render(undefined);

    expect(markup).toContain('Close gaps');
    expect(markup).toContain('data-caption-close-gap');
    expect(markup).toContain('aria-label="Close gaps in seconds"');
    expect(markup).toContain(`value="${CAPTION_CLOSE_GAP_DEFAULT_SEC}"`);
    expect(markup).toContain('0.5 s');
    expect(markup).toContain('aria-valuetext="0.5 seconds"');
    expect(markup).toContain('Set 0 to keep gaps exact.');
  });

  it('offers the full 0-2s range in 0.05s steps', () => {
    const markup = render(undefined);

    expect(markup).toContain('min="0"');
    expect(markup).toContain('max="2"');
    expect(markup).toContain('step="0.05"');
  });

  it('reads 0 as off, with gaps staying exact', () => {
    const markup = render(0);

    expect(markup).toContain('value="0"');
    expect(markup).toContain('0 s');
    expect(markup).toContain('aria-valuetext="0 seconds, off. Gaps stay exact"');
    expect(markup).toContain('Off. Gaps stay exact.');
  });

  it('shows a chosen fractional budget with its unit', () => {
    const markup = render(1.25);

    expect(markup).toContain('value="1.25"');
    expect(markup).toContain('1.25 s');
    expect(markup).toContain('aria-valuetext="1.25 seconds"');
  });

  it('falls back to the default for an unusable stored value', () => {
    expect(render(2.1)).toContain('aria-valuetext="0.5 seconds"');
    expect(render(Number.NaN)).toContain('aria-valuetext="0.5 seconds"');
    expect(resolveCaptionCloseGapSec(undefined)).toBe(CAPTION_CLOSE_GAP_DEFAULT_SEC);
    expect(resolveCaptionCloseGapSec(0)).toBe(0);
    expect(resolveCaptionCloseGapSec(0.25)).toBe(0.25);
  });

  it('follows the busy state of the panel', () => {
    expect(render(0.5, true)).toContain('disabled=""');
    expect(render(0.5, false)).not.toContain('disabled=""');
  });
});

describe('the close-gaps value in the panel plan', () => {
  // The panel stores the slider number in the same plan object it sends to
  // media:transcribe and narrows for placement, persisted under
  // palmier.captions.plan and narrowed on read by loadCaptionPlan. These
  // hold that object-level contract: a change flows through unchanged,
  // 0 survives as a real choice, and an untouched plan sends no field so
  // the planner default applies downstream exactly as before.
  const planWith = (closeGapSec: number): CaptionPlanOptions => ({ maxLines: 2, closeGapSec });

  it('carries a chosen value into the narrowed transcribe plan', () => {
    expect(normalizeCaptionPlanOptions(planWith(1.25))).toEqual({ maxLines: 2, closeGapSec: 1.25 });
    expect(normalizeCaptionPlanOptions(JSON.parse(JSON.stringify(planWith(1.25))) as CaptionPlanOptions))
      .toEqual({ maxLines: 2, closeGapSec: 1.25 });
  });

  it('keeps 0 through narrowing and the persisted round trip', () => {
    expect(normalizeCaptionPlanOptions(planWith(0))).toEqual({ maxLines: 2, closeGapSec: 0 });
    expect(normalizeCaptionPlanOptions(JSON.parse(JSON.stringify(planWith(0))) as CaptionPlanOptions))
      .toEqual({ maxLines: 2, closeGapSec: 0 });
  });

  it('sends no close-gaps field while untouched, so the default applies', () => {
    const untouched: CaptionPlanOptions = { maxLines: 2 };

    expect(normalizeCaptionPlanOptions(untouched)).toEqual({ maxLines: 2 });
    expect(resolveCaptionCloseGapSec(untouched.closeGapSec)).toBe(CAPTION_CLOSE_GAP_DEFAULT_SEC);
  });
});
