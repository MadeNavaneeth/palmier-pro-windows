import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreviewScopeReporter, PREVIEW_SCOPE_INTERVAL_MS } from './preview-scope-reporter';
import type { PreviewFrameStamp, ScopePaintReport } from '../../shared/preview/histogram-wire';

const stamp = (generation: number): PreviewFrameStamp => ({ generation, projectToken: 1, frameIndex: generation, width: 2, height: 2, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
const clock = { now: () => Date.now(), set: (fn: () => void, ms: number) => setTimeout(fn,ms), clear: (id: ReturnType<typeof setTimeout>) => clearTimeout(id) };
function harness() {
  const resolve: Array<() => void> = [];
  const send = vi.fn((_: ScopePaintReport) => new Promise<void>(r => resolve.push(r)));
  const reporter = new PreviewScopeReporter(send, clock);
  return { send, reporter, finish: async () => { resolve.shift()!(); await Promise.resolve(); await Promise.resolve(); } };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => vi.useRealTimers());

describe('accepted preview scope reporting', () => {
  it('keeps one in flight; throttles and trails to newest stamp', async () => {
    const { send, reporter, finish } = harness();
    reporter.painted(stamp(1)); reporter.painted(stamp(2)); reporter.painted(stamp(3));
    expect(send.mock.calls).toEqual([[{ kind:'painted', stamp:stamp(1) }]]);
    await finish(); await vi.advanceTimersByTimeAsync(PREVIEW_SCOPE_INTERVAL_MS-1);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls[1]).toEqual([{ kind:'painted', stamp:stamp(3) }]);
    reporter.painted(stamp(2)); reporter.painted(stamp(3));
    await finish(); reporter.dispose();
    expect(send.mock.calls[2]).toEqual([{ kind:'clear', throughGeneration:3 }]);
    await finish(); expect(vi.getTimerCount()).toBe(0);
  });
  it('prioritizes clear over a newer queued paint and drops cleared generations', async () => {
    const { send, reporter, finish } = harness();
    reporter.painted(stamp(1)); reporter.painted(stamp(2)); reporter.clear();
    reporter.painted(stamp(2)); reporter.painted(stamp(3));
    await finish(); expect(send.mock.calls[1]).toEqual([{ kind:'clear', throughGeneration:2 }]);
    await finish(); await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls[2]).toEqual([{ kind:'painted', stamp:stamp(3) }]);
    await finish(); reporter.dispose(); await finish();
  });
  it('finishes scoped clear on dispose and stops pending timers/paint', async () => {
    const { send, reporter, finish } = harness();
    reporter.painted(stamp(1)); reporter.painted(stamp(2));
    await finish(); expect(vi.getTimerCount()).toBe(1);
    reporter.dispose(); reporter.painted(stamp(3));
    expect(send.mock.calls[1]).toEqual([{ kind:'clear', throughGeneration:2 }]);
    await finish(); await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0); expect(send).toHaveBeenCalledTimes(2);
  });
  it('handles rejected IPC and no-op clear without retrying stale paint', async () => {
    const send = vi.fn<(r: ScopePaintReport) => Promise<unknown>>().mockRejectedValueOnce(new Error('closed')).mockResolvedValue(undefined);
    const reporter = new PreviewScopeReporter(send, clock);
    reporter.clear(); expect(send).not.toHaveBeenCalled();
    reporter.painted(stamp(1)); await Promise.resolve(); await Promise.resolve();
    reporter.painted(stamp(2)); await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls[1]).toEqual([{ kind:'painted', stamp:stamp(2) }]);
    reporter.dispose(); await Promise.resolve();
  });
});
