import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useTimelineStore } from '../store/timeline';
import { PlaybackEngine } from './PlaybackEngine';

let engine: PlaybackEngine | undefined;
let nextFrame: FrameRequestCallback | undefined;
let clock = 0;
const compositeFrame = vi.fn().mockResolvedValue(undefined);
const prefetch = vi.fn().mockResolvedValue(undefined);
const onTick = vi.fn();

beforeEach(() => {
  clock = 0;
  nextFrame = undefined;
  compositeFrame.mockClear();
  prefetch.mockClear();
  onTick.mockClear();
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    nextFrame = callback;
    return 1;
  }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('window', { palmier: { preview: { compositeFrame, prefetch } } });

  useTimelineStore.getState().resetProject();
  useTimelineStore.setState({ isPlaying: false, playbackRate: 1, loopEnabled: false });
  const { controller } = useTimelineStore.getState();
  controller.addMedia({
    id: 'v', path: '/v.mp4', filename: 'v.mp4', type: 'video',
    duration: 6000, fileSize: 1, addedAt: new Date().toISOString(),
  });
  const a = controller.addClip({ assetId: 'v', trackId: 'v1', startFrame: 30, durationFrames: 60 });
  const b = controller.addClip({ assetId: 'v', trackId: 'v1', startFrame: 90, durationFrames: 60 });
  const receipt = controller.nestClips([a, b], { name: 'Intro' });
  expect(receipt).toBeTruthy();
  expect(useTimelineStore.getState().openCompoundClip(receipt!.compoundClipId)).toBe(true);
  useTimelineStore.getState().setPlayhead(10);
  useTimelineStore.getState().setPlayhead(40, null);
  engine = new PlaybackEngine();
  engine.addTickListener(onTick);
});

afterEach(() => {
  engine?.dispose();
  engine = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function advance(ms: number): Promise<void> {
  expect(nextFrame).toBeTypeOf('function');
  clock += ms;
  nextFrame!(clock);
  await flush();
}

function expectRootFrame(frame: number): void {
  const store = useTimelineStore.getState();
  expect(store.project.timeline.playheadFrame).toBe(frame);
  expect(store.getPlayhead()).toBe(10);
  expect(compositeFrame).toHaveBeenLastCalledWith(frame, []);
  expect(onTick).toHaveBeenLastCalledWith(frame);
}

function start(rate = 1): void {
  useTimelineStore.getState().setPlaybackRate(rate);
  useTimelineStore.setState({ isPlaying: true });
  engine!.start();
}

describe('preview transport with a compound timeline open', () => {
  it('recomposites the root cursor without moving the nested cursor', async () => {
    engine!.seek(40);
    await flush();
    expectRootFrame(40);
    engine!.seek(55);
    await flush();
    expectRootFrame(55);
  });

  it('advances and prefetches root frames, including multi-frame catch-up', async () => {
    start();
    await advance(40);
    expectRootFrame(41);
    expect(prefetch).toHaveBeenLastCalledWith(Array.from({ length: 15 }, (_, i) => 42 + i));
    await advance(100);
    expectRootFrame(44);
  });

  it.each([[1, 44, 40], [-1, 41, 44]])('wraps the root marked region at rate %s', async (rate, from, to) => {
    useTimelineStore.getState().setPlayhead(from, null);
    engine!.setLoopRange(true, 40, 45);
    start(rate);
    await advance(40);
    expectRootFrame(to);
    expect(engine!.isPlaying()).toBe(true);
  });

  it('stops at the root project end, leaving the nested cursor unchanged', async () => {
    const duration = useTimelineStore.getState().getProjectDuration();
    useTimelineStore.getState().setPlayhead(duration - 1, null);
    start();
    await advance(40);
    expectRootFrame(duration);
    expect(engine!.isPlaying()).toBe(false);
    expect(useTimelineStore.getState().isPlaying).toBe(false);
  });
});
