import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CurveHistogramBackdrop, curveHistogramPath } from './CurveHistogramBackdrop';
import { samplePreviewHistogram } from '../../shared/preview/histogram';

describe('curve histogram backdrop', () => {
  it('renders four noninteractive channel paths from measured bins', () => {
    const histogram = samplePreviewHistogram(Uint8Array.of(255,0,0,255),1,1)!;
    const markup = renderToStaticMarkup(React.createElement('svg', null, React.createElement(CurveHistogramBackdrop, { histogram })));
    expect([...markup.matchAll(/data-curve-histogram-channel="([yrgb])"/g)].map(m => m[1])).toEqual(['y','r','g','b']);
    expect(markup).toContain('pointer-events="none"');
    expect(markup).toContain('aria-hidden="true"');
    const y = curveHistogramPath(histogram.y);
    expect(y).toMatch(/^M0 100/);
    expect(y).toContain('L21.18 0.00');
    expect(y).toMatch(/L100 100 Z$/);
    expect(curveHistogramPath([1])).toBeNull();
    expect(curveHistogramPath([...histogram.y.slice(0,255),NaN])).toBeNull();
    expect(renderToStaticMarkup(React.createElement(CurveHistogramBackdrop, { histogram: null }))).toBe('');
  });
});
