import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTimelineStore as store } from '../store/timeline';
import { sameSlipViewerIntent, slipViewerIntent, type SlipViewerIntent } from './slip-preview-request';
import { createSlipPreviewQueue, narrowSlipPair, slipViewerStateForIntent, type SlipViewerState } from './slip-preview-queue';
import type { SlipSourceFrameDraft, SlipSourceFrameRequest } from '../../shared/media/slip-preview-ipc';

function seed() {
  const state = store.getState();
  state.resetProject();
  state.setZoom(4);
  state.setToolMode('trim');
  const c = state.controller;
  c.addMedia({
    id: 'av', path: '/test/synthetic.mp4', filename: 'synthetic.mp4', type: 'video', fps: 60,
    duration: 300, audioCodec: 'aac', fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  const video = c.addClip({ assetId: 'av', trackId: 'v1', startFrame: 100, durationFrames: 100 });
  const audio = c.getClips().find(clip => clip.type === 'audio')!.id;
  c.trimClip(video, 30, 130);
  return { state, c, video, audio };
}

function intent(gestureId: symbol, first: number, sourceIdentityMaterial = 'synthetic-source-material'): SlipViewerIntent {
  const request: SlipSourceFrameDraft = {
    scopeId: null, clipId: 'clip', assetId: 'asset',
    projectCreatedAt: 'create', projectUpdatedAt: 'update', projectFps: 30,
    firstSourceFrame: first, lastSourceFrame: first + 99,
  };
  return { gestureId, key: JSON.stringify([request, sourceIdentityMaterial]), request, sourceIdentityMaterial };
}
function ready(request: Pick<SlipSourceFrameDraft, 'firstSourceFrame' | 'lastSourceFrame'>) {
  const pane = { width: 2, height: 1, rgba: new Uint8Array(8) };
  return {
    status: 'ready', firstSourceFrame: request.firstSourceFrame,
    lastSourceFrame: request.lastSourceFrame, first: pane, last: pane,
  };
}
function deferred() {
  let resolve!: (raw: unknown) => void;
  const promise = new Promise<unknown>(ok => { resolve = ok; });
  return { promise, resolve };
}
async function turns(n = 10) { for (let i = 0; i < n; i++) await Promise.resolve(); }

afterEach(() => { vi.useRealTimers(); store.getState().cancelDrag(); });

describe('local slip viewer intent', () => {
  it('derives exact source bounds from the linked plan without path, root playhead, or project mutation', () => {
    const { state, c, video, audio } = seed();
    const before = c.getProject();
    state.startDrag('slip', audio, 200, 100);
    const first = slipViewerIntent(store.getState())!;
    expect(first.request).toEqual({
      scopeId: null, clipId: video, assetId: 'av',
      projectCreatedAt: before.createdAt, projectUpdatedAt: before.updatedAt, projectFps: 30,
      firstSourceFrame: 30, lastSourceFrame: 129,
    });
    state.updateDrag(240);
    const next = slipViewerIntent(store.getState())!;
    expect(next.request.firstSourceFrame).toBe(20);
    expect(next.request.lastSourceFrame).toBe(119);
    expect(next.gestureId).toBe(first.gestureId);
    expect(JSON.stringify(next.request)).not.toContain('synthetic.mp4');
    expect(next.sourceIdentityMaterial).toBe(first.sourceIdentityMaterial);
    expect(c.getProject()).toBe(before);
    state.cancelDrag();
    expect(slipViewerIntent(store.getState())).toBeNull();
    state.startDrag('slip', audio, 200, 100, false, true);
    expect(slipViewerIntent(store.getState())).toBeNull(); // isolated audio, no fabricated image
    state.cancelDrag();
    state.startDrag('slip', audio, 200, 100);
    const replacement = slipViewerIntent(store.getState())!;
    expect(replacement.key).toBe(first.key);
    expect(sameSlipViewerIntent(replacement, first)).toBe(false);
  });

  it('distinguishes same-timestamp batch relink before a new gesture without sending the source path', () => {
    const { state, c, video } = seed();
    state.startDrag('slip', video, 200, 100);
    const first = slipViewerIntent(store.getState())!;
    state.cancelDrag();
    c.relinkAssetsBatch({ av: '/test/relinked.mp4' });
    state.startDrag('slip', video, 200, 100);
    const next = slipViewerIntent(store.getState())!;
    expect(next.request).toEqual(first.request);
    expect(next.sourceIdentityMaterial).not.toBe(first.sourceIdentityMaterial);
    expect(next.key).not.toBe(first.key);
    expect(JSON.stringify(next.request)).not.toContain('relinked.mp4');
  });

  it('refuses silent project adoption before any React or store synchronization', () => {
    const { state, c, video } = seed();
    state.startDrag('slip', video, 200, 100);
    expect(slipViewerIntent(store.getState())).not.toBeNull();
    c.setProjectSilent(structuredClone(c.getProject()));
    expect(slipViewerIntent(store.getState())).toBeNull();
  });
});

describe('bounded viewer reply parser', () => {
  it('validates requested frame identities and exact bytes, allowing one unavailable pane', () => {
    const { request } = intent(Symbol(), 20);
    const good = ready(request);
    expect(narrowSlipPair(good, request)?.first?.rgba.byteLength).toBe(8);
    expect(narrowSlipPair({ ...good, firstSourceFrame: 21 }, request)).toBeNull();
    const bad = { width: 481, height: 1, rgba: new Uint8Array(481 * 4) };
    expect(narrowSlipPair({ ...good, first: bad, last: bad }, request)).toBeNull();
    expect(narrowSlipPair({ ...good, first: { width: 2, height: 1, rgba: new Uint8Array(7) } }, request)?.first)
      .toBeNull();
    expect(narrowSlipPair({ ...good, first: null }, request)?.last).not.toBeNull();
  });

  it('shows an old pair as updating when only the live key changes', () => {
    const gesture = Symbol('gesture');
    const old = intent(gesture, 20);
    const shown = { intent: old, result: narrowSlipPair(ready(old.request), old.request)! };
    const previous: SlipViewerState = { intent: old, status: 'ready', displayed: shown };
    expect(slipViewerStateForIntent(previous, old)).toBe(previous);
    const next = intent(gesture, 30);
    expect(slipViewerStateForIntent(previous, next)).toEqual({ intent: next, status: 'loading', displayed: shown });
    const replacement = intent(Symbol('new gesture'), 20);
    expect(slipViewerStateForIntent(previous, replacement)).toEqual({ intent: replacement, status: 'loading', displayed: null });
    const relinked = intent(gesture, 20, 'different-source');
    expect(slipViewerStateForIntent(previous, relinked)).toEqual({ intent: relinked, status: 'loading', displayed: null });
  });
});

describe('slip preview latest queue', () => {
  it('clears same-gesture changed source pixels and repeats preparation, but not on frame movement', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const gesture = Symbol('gesture');
    let live = intent(gesture, 20, 'source-a');
    const prepare = vi.fn(async () => undefined);
    const hash = vi.fn(async (material: string) => (material === 'source-a' ? 'a' : 'b').repeat(64));
    const read = vi.fn(async (request: SlipSourceFrameRequest) => ready(request));
    const views: (SlipViewerState | null)[] = [];
    const queue = createSlipPreviewQueue(read, () => live, view => views.push(view), prepare, hash);
    try {
      queue.update(live);
      await turns(20);
      expect(views.at(-1)?.status).toBe('ready');
      const old = views.at(-1)?.displayed;
      live = intent(gesture, 21, 'source-a'); queue.update(live);
      expect(views.at(-1)?.displayed).toBe(old);
      await vi.advanceTimersByTimeAsync(67);
      await turns(20);
      expect(views.at(-1)?.status).toBe('ready');
      expect(prepare).toHaveBeenCalledOnce();
      expect(hash).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
      live = intent(gesture, 21, 'source-b'); queue.update(live);
      expect(views.at(-1)).toEqual({ intent: live, status: 'loading', displayed: null });
      await vi.advanceTimersByTimeAsync(67);
      await turns(20);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(hash.mock.calls).toEqual([['source-a'], ['source-b']]);
      expect(read).toHaveBeenLastCalledWith({ ...live.request, sourceIdentity: 'b'.repeat(64) });
      expect(views.at(-1)?.displayed?.intent.sourceIdentityMaterial).toBe('source-b');
    } finally { queue.dispose(); }
  });

  function setup() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const gesture = Symbol('gesture');
    let live: SlipViewerIntent | null = intent(gesture, 20);
    const calls: { request: SlipSourceFrameRequest; done: ReturnType<typeof deferred> }[] = [];
    const views: (SlipViewerState | null)[] = [];
    const queue = createSlipPreviewQueue(request => {
      const done = deferred();
      calls.push({ request, done });
      return done.promise;
    }, () => live, view => views.push(view), undefined, async () => 'a'.repeat(64));
    const update = (next: SlipViewerIntent | null) => { live = next; queue.update(next); };
    return { gesture, calls, views, queue, update, setLive: (next: SlipViewerIntent | null) => { live = next; } };
  }

  it('coalesces rapid updates to the latest pair, spaces work by 67ms, and keeps old labels with old pixels', async () => {
    const { gesture, calls, views, queue, update } = setup();
    try {
      update(intent(gesture, 20));
      await turns();
      for (let i = 21; i <= 100; i++) update(intent(gesture, i));
      expect(calls).toHaveLength(1);
      calls[0].done.resolve(ready(calls[0].request));
      await turns();
      expect(views.at(-1)?.displayed).toBeNull();
      await vi.advanceTimersByTimeAsync(66);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(2);
      expect(calls[1].request.firstSourceFrame).toBe(100);
      calls[1].done.resolve(ready(calls[1].request));
      await turns();
      expect(views.at(-1)?.status).toBe('ready');
      expect(views.at(-1)?.displayed?.intent.request.firstSourceFrame).toBe(100);
      update(intent(gesture, 101));
      expect(views.at(-1)?.intent.request.firstSourceFrame).toBe(101);
      expect(views.at(-1)?.displayed?.intent.request.firstSourceFrame).toBe(100);
    } finally { queue.dispose(); }
  });

  it('does not publish after cancellation, replacement gesture, or viewer disposal', async () => {
    const { gesture, calls, views, queue, update, setLive } = setup();
    update(intent(gesture, 20));
    await turns();
    // The controller changed before the store/React subscription observed it.
    setLive(null);
    calls[0].done.resolve(ready(calls[0].request));
    await turns();
    expect(views.at(-1)).toBeNull();

    const replacement = Symbol('replacement');
    update(intent(replacement, 20));
    await vi.advanceTimersByTimeAsync(67);
    expect(calls).toHaveLength(2);
    const another = Symbol('another');
    update(intent(another, 20)); // identical source pair, distinct gesture
    calls[1].done.resolve(ready(calls[1].request));
    await turns();
    expect(views.at(-1)?.displayed).toBeNull();
    await vi.advanceTimersByTimeAsync(67);
    expect(calls).toHaveLength(3);
    const count = views.length;
    queue.dispose();
    calls[2].done.resolve(ready(calls[2].request));
    await turns();
    expect(views).toHaveLength(count);
  });

  it('waits for an accepted mirror and current digest, coalescing stale preparation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const gesture = Symbol('gesture');
    let live: SlipViewerIntent | null = intent(gesture, 20);
    let barrier = deferred();
    const hashBarrier = deferred();
    const prepare = vi.fn(() => barrier.promise.then(() => undefined));
    const hash = vi.fn((_material: string) => hashBarrier.promise.then(() => 'a'.repeat(64)));
    const calls: { request: SlipSourceFrameRequest; done: ReturnType<typeof deferred> }[] = [];
    const views: (SlipViewerState | null)[] = [];
    const queue = createSlipPreviewQueue(request => {
      const done = deferred(); calls.push({ request, done }); return done.promise;
    }, () => live, view => views.push(view), prepare, hash);
    try {
      queue.update(live);
      await turns();
      expect(prepare).toHaveBeenCalledOnce();
      expect(hash).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
      live = intent(gesture, 21); queue.update(live);
      barrier.resolve(null);
      await turns();
      expect(calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(67);
      expect(prepare).toHaveBeenCalledOnce();
      expect(hash).toHaveBeenCalledExactlyOnceWith(live.sourceIdentityMaterial);
      expect(calls).toHaveLength(0);
      live = intent(gesture, 22); queue.update(live);
      hashBarrier.resolve(null);
      await turns();
      expect(calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(67);
      expect(prepare).toHaveBeenCalledOnce();
      expect(hash).toHaveBeenCalledOnce();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.request).toEqual({ ...live.request, sourceIdentity: 'a'.repeat(64) });
      expect(JSON.stringify(calls[0]!.request)).not.toContain(live.sourceIdentityMaterial);
      calls[0]!.done.resolve(ready(calls[0]!.request));
      await turns();
      expect(views.at(-1)?.status).toBe('ready');
      barrier = deferred();
      live = intent(Symbol('new gesture'), 22, 'different-source'); queue.update(live);
      await vi.advanceTimersByTimeAsync(67);
      expect(prepare).toHaveBeenCalledTimes(2);
      live = null; queue.update(null);
      barrier.resolve(null);
      await turns();
      expect(calls).toHaveLength(1);
      expect(hash).toHaveBeenCalledOnce();
      expect(views.at(-1)).toBeNull();
    } finally { queue.dispose(); }
  });

  it('reports a refused mirror as unavailable without dispatch or polling', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const live = intent(Symbol(), 20);
    const read = vi.fn();
    const hash = vi.fn(async () => 'b'.repeat(64));
    const views: (SlipViewerState | null)[] = [];
    const prepare = vi.fn(async () => { throw new Error('mirror refused'); });
    const queue = createSlipPreviewQueue(read, () => live, view => views.push(view), prepare, hash);
    try {
      queue.update(live); await turns();
      expect(views.at(-1)).toEqual({ intent: live, status: 'unavailable', displayed: null });
      await vi.advanceTimersByTimeAsync(1000);
      expect(prepare).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
      expect(hash).not.toHaveBeenCalled();
    } finally { queue.dispose(); }
  });

  it('retries busy or stale responses twice, then settles unavailable without polling', async () => {
    const { gesture, calls, views, queue, update } = setup();
    try {
      update(intent(gesture, 20));
      await turns();
      calls[0].done.resolve({ status: 'busy' });
      await turns();
      await vi.advanceTimersByTimeAsync(67);
      calls[1].done.resolve({ status: 'stale' });
      await turns();
      await vi.advanceTimersByTimeAsync(67);
      calls[2].done.resolve({ status: 'busy' });
      await turns();
      expect(views.at(-1)?.status).toBe('unavailable');
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(3);
      update(intent(gesture, 20));
      expect(calls).toHaveLength(3); // identical intent is settled, not an infinite retry
    } finally { queue.dispose(); }
  });
});
