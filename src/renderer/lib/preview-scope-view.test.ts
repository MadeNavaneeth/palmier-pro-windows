import { describe, expect, it } from 'vitest';
import { readHistogramEvent, stampMatchesScopeView } from './preview-scope-view';
import { samplePreviewHistogram } from '../../shared/preview/histogram';

const stamp = { generation: 1, projectToken: 1, frameIndex: 0, width: 1, height: 1,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
describe('renderer histogram wire validation', () => {
  it('accepts actual dense normalized bins or a stamped no-scope result only', () => {
    const bins = samplePreviewHistogram(Uint8Array.of(255,0,0,255),1,1)!;
    expect(readHistogramEvent({ stamp, bins })).toEqual({ stamp, bins });
    expect(readHistogramEvent({ stamp, bins: null })).toEqual({ stamp, bins: null });
    expect(readHistogramEvent(null)).toBeNull();
    expect(readHistogramEvent({ stamp: { ...stamp, generation: NaN }, bins })).toBeNull();
    for (const channel of ['y','r','g','b'] as const) {
      for (const invalid of [new Array(256), [1], [...bins.r.slice(0,255), NaN], [...bins.r.slice(0,255),2], [...bins.r,1]]) {
        expect(readHistogramEvent({ stamp, bins: { ...bins, [channel]: invalid } })).toBeNull();
      }
    }
  });
  it('rejects stale project, frame, and canvas dimension metadata', () => {
    const view = { width: 1, height: 1, frameIndex: 0, createdAt: stamp.createdAt, updatedAt: stamp.updatedAt };
    expect(stampMatchesScopeView(stamp, view)).toBe(true);
    for (const changed of [{ width:2 }, { height:2 }, { frameIndex:1 }, { createdAt:'different' }, { updatedAt:'different' }]) {
      expect(stampMatchesScopeView(stamp, { ...view, ...changed })).toBe(false);
    }
  });
});
