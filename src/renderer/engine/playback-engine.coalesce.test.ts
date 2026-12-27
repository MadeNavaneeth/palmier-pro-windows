/**
 * PlaybackEngine composite coalescing.
 *
 * The tick loop issues composites detached every advanced tick. With the
 * native composite now asynchronous (libuv pool + serialized GPU work in
 * main), issuing one IPC per tick queues obsolete frames behind the GPU:
 * each completion is already superseded by a newer main-side request and
 * main's freshness gate discards it, so under sustained load nothing ever
 * publishes. The engine therefore keeps one composite in flight and
 * collapses everything requested during the flight to the newest frame,
 * dispatched when the flight lands. These tests pin that with a composite
 * mock whose resolution the test controls.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTimelineStore } from '../store/timeline';
import { PlaybackEngine } from './PlaybackEngine';

let engine: PlaybackEngine | undefined;
let nextFrame: FrameRequestCallback | undefined;
/** Resolvers for composite calls the test has not released yet, in order. */
let releaseComposite: Array<() => void>;
let compositeFrame: ReturnType<typeof vi.fn>;

let tickClock = 0;

function startPlayback(playhead: number): void {
  tickClock = performance.now();
  const store = useTimelineStore.getState();
  store.setPlayhead(playhead);
  store.setPlaybackRate(1);
  useTimelineStore.setState({ isPlaying: true });
  engine = new PlaybackEngine();
  engine.start();
}

function advanceOneFrame(): void {
  expect(nextFrame).toBeTypeOf('function');
  // Monotonic synthetic clock: reusing `performance.now() + 40` per call
  // would give every tick after the first a ~0 delta, because the engine
  // remembers the previous (synthetic, future) timestamp.
  tickClock += 40;
  nextFrame!(tickClock);
}

/** Let every queued microtask (promise continuations) run to quiescence. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  nextFrame = undefined;
  releaseComposite = [];
  compositeFrame = vi.fn(
    () => new Promise<void>((resolve) => { releaseComposite.push(resolve); }),
  );
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 1;
    }),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('window', {
    palmier: {
      preview: {
        compositeFrame,
        prefetch: vi.fn().mockResolvedValue(undefined),
      },
    },
  });

  useTimelineStore.getState().resetProject();
  useTimelineStore.setState({ isPlaying: false, playbackRate: 1, loopEnabled: false });
});

afterEach(() => {
  engine?.dispose();
  engine = undefined;
  vi.unstubAllGlobals();
});

describe('composite coalescing', () => {
  it('rechecks paused editorial readiness before draining a queued composite', async () => {
    const store = useTimelineStore.getState();
    store.controller.addClip({ assetId: 'asset-1', trackId: 'v1', startFrame: 0, durationFrames: 90 });
    let allowed = true;
    engine = new PlaybackEngine(frame => allowed && useTimelineStore.getState().project.timeline.playheadFrame === frame);
    store.setPlayhead(1);
    engine.refreshRootFrame();
    expect(compositeFrame).toHaveBeenCalledTimes(1);
    store.setPlayhead(2);
    engine.refreshRootFrame();
    allowed = false;
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(1);
    allowed = true;
    engine.refreshRootFrame();
    expect(compositeFrame.mock.calls.map(call => call[0])).toEqual([1, 2]);
  });

  it('keeps one composite in flight and dispatches only the newest queued frame', async () => {
    startPlayback(0);

    advanceOneFrame();
    expect(compositeFrame).toHaveBeenCalledTimes(1);
    const firstFrame = compositeFrame.mock.calls[0][0] as number;

    // Two more ticks while the first composite is outstanding: no new IPC,
    // however far the playhead has moved on.
    advanceOneFrame();
    advanceOneFrame();
    const newestFrame = useTimelineStore.getState().getPlayhead();
    expect(newestFrame).toBeGreaterThan(firstFrame);
    expect(compositeFrame).toHaveBeenCalledTimes(1);

    // The flight lands: exactly one follow-up dispatch, for the newest
    // queued frame — intermediates are dropped, never queued.
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(2);
    expect(compositeFrame.mock.calls[1][0]).toBe(newestFrame);

    // Nothing queued during the second flight: its completion dispatches
    // no third composite.
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(2);
  });

  it('dispatches a seek requested during flight as soon as the flight lands', async () => {
    startPlayback(0);
    advanceOneFrame();
    expect(compositeFrame).toHaveBeenCalledTimes(1);

    engine!.seek(42);
    expect(compositeFrame).toHaveBeenCalledTimes(1);

    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(2);
    expect(compositeFrame.mock.calls[1][0]).toBe(42);
  });
});
