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

describe('mirror refresh composite intents', () => {
  function seedVideo(): string[] {
    const { controller } = useTimelineStore.getState();
    controller.addMedia({
      id: 'refresh-video', path: '/refresh.mp4', filename: 'refresh.mp4',
      type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString(),
    });
    return [0, 100].map(startFrame => controller.addClip({
      assetId: 'refresh-video', trackId: 'v1', startFrame, durationFrames: 80,
    }));
  }

  it('uses the current paused root cursor in an open nest and never writes project, history or audio cursor', async () => {
    const [a, b] = seedVideo();
    const { controller } = useTimelineStore.getState();
    const nest = controller.nestClips([a, b]);
    expect(useTimelineStore.getState().openCompoundClip(nest.compoundClipId)).toBe(true);
    useTimelineStore.getState().setPlayhead(7);
    useTimelineStore.getState().setPlayhead(42, null);
    engine = new PlaybackEngine();
    const notify = vi.fn();
    const off = controller.subscribe(notify);
    const audio = vi.fn();
    const offAudio = engine.addTickListener(audio);
    const project = controller.getProject();
    const history = controller.getHistoryRevision();
    try {
      engine.refreshAfterMirror();
      expect(compositeFrame).toHaveBeenCalledExactlyOnceWith(42, []);
      expect(controller.getProject()).toBe(project);
      expect(controller.getHistoryRevision()).toBe(history);
      expect(useTimelineStore.getState().getPlayhead()).toBe(7);
      expect(notify).not.toHaveBeenCalled();
      expect(audio).not.toHaveBeenCalled();
      releaseComposite.shift()!();
      await flush();
      expect(compositeFrame).toHaveBeenCalledTimes(1);
    } finally {
      off();
      offAudio();
    }
  });

  it('re-reads the newest root cursor when a queued mirror refresh actually dispatches', async () => {
    engine = new PlaybackEngine();
    engine.seek(5);
    useTimelineStore.getState().setPlayhead(8, null);
    engine.refreshAfterMirror();
    useTimelineStore.getState().setPlayhead(13, null);
    expect(compositeFrame).toHaveBeenCalledTimes(1);
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame.mock.calls.map(([frame]) => frame)).toEqual([5, 13]);
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(2);
  });

  it('does not replace a queued explicit current-frame request with an optional refresh', async () => {
    engine = new PlaybackEngine();
    engine.seek(5);
    engine.seek(9);
    engine.refreshAfterMirror();
    // The queued explicit frame should still run if playback starts before
    // the mirror acknowledgement drains; only a refresh would be skipped.
    useTimelineStore.setState({ isPlaying: true });
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame.mock.calls.map(([frame]) => frame)).toEqual([5, 9]);
    releaseComposite.shift()!();
    await flush();
  });

  it('does not add a mirror composite during playback or if a queued refresh reaches an active staged drag', async () => {
    const [clipId] = seedVideo();
    engine = new PlaybackEngine();
    useTimelineStore.setState({ isPlaying: true });
    engine.refreshAfterMirror();
    expect(compositeFrame).not.toHaveBeenCalled();

    useTimelineStore.setState({ isPlaying: false });
    engine.seek(0);
    engine.refreshAfterMirror();
    const store = useTimelineStore.getState();
    store.startDrag('move', clipId, 0, 0);
    store.updateDrag(store.viewport.pixelsPerFrame * 10);
    expect(useTimelineStore.getState().isGestureFrameStaged()).toBe(true);
    engine.refreshAfterMirror(); // an event received while a frame is staged
    expect(compositeFrame).toHaveBeenCalledTimes(1);
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(1); // queued refresh discarded
    useTimelineStore.getState().cancelDrag();
    expect(useTimelineStore.getState().isGestureFrameStaged()).toBe(false);
    engine.refreshAfterMirror();
    expect(compositeFrame).toHaveBeenCalledTimes(2);
    releaseComposite.shift()!();
    await flush();
  });
  it('rechecks the histogram editorial gate for a queued optional refresh', async () => {
    let allowed = true;
    engine = new PlaybackEngine(frame => allowed && useTimelineStore.getState().project.timeline.playheadFrame === frame);
    useTimelineStore.getState().setPlayhead(5);
    engine.refreshRootFrame();
    engine.refreshAfterMirror();
    allowed = false; // a newer editorial/identity hold arrived before drain
    releaseComposite.shift()!();
    await flush();
    expect(compositeFrame).toHaveBeenCalledTimes(1);
    useTimelineStore.getState().setPlayhead(13, null);
    allowed = true;
    engine.refreshAfterMirror();
    expect(compositeFrame.mock.calls.map(([frame]) => frame)).toEqual([5, 13]);
    releaseComposite.shift()!();
    await flush();
  });
});
