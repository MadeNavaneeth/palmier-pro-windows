import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '../../shared/types/project';
import { useTimelineStore } from '../store/timeline';
import { bindPreviewHistogram } from './preview-histogram-subscription';

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

beforeEach(() => {
  const store = useTimelineStore.getState();
  store.controller.loadProject(createEmptyProject('Replay'));
  store.syncFromController();
});

describe('tagged histogram subscriptions', () => {
  it('coalesces authored replays, stops after failure, retries on a later edit, and cleans up while pending', async () => {
    let ready = true;
    let onReady: (() => void) | undefined;
    let onScope: ((event: unknown, id: unknown) => void) | undefined;
    const resolve: Array<(ok: boolean) => void> = [];
    const subscribe = vi.fn((enabled: boolean, _id?: number) => enabled
      ? new Promise<boolean>(done => resolve.push(done)) : Promise.resolve(true));
    const publish = vi.fn();
    const store = useTimelineStore.getState();
    const stop = bindPreviewHistogram({
      subscribe,
      listen: cb => { onScope = cb; return () => { onScope = undefined; }; },
      isReady: () => ready,
      onReady: cb => { onReady = cb; return () => { onReady = undefined; }; },
      publish,
    });
    expect(subscribe).toHaveBeenCalledTimes(1);
    const oldId = subscribe.mock.calls[0]![1];
    ready = false;
    store.controller.addClip({ assetId: 'asset-a', trackId: 'v1', startFrame: 0 });
    store.controller.addClip({ assetId: 'asset-b', trackId: 'v1', startFrame: 100 });
    await flush();
    expect(subscribe).toHaveBeenCalledTimes(1);
    const clearCount = publish.mock.calls.length;
    onScope?.(null, oldId);
    expect(publish).toHaveBeenCalledTimes(clearCount);
    ready = true;
    onReady?.(); onReady?.();
    expect(subscribe).toHaveBeenCalledTimes(1);
    resolve.shift()!(true);
    await flush();
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(subscribe.mock.calls[1]![1]).not.toBe(oldId);
    resolve.shift()!(false);
    await flush();
    onReady?.(); onReady?.();
    expect(subscribe).toHaveBeenCalledTimes(2);
    store.controller.addClip({ assetId: 'asset-c', trackId: 'v1', startFrame: 200 });
    await flush();
    expect(subscribe).toHaveBeenCalledTimes(3);
    stop();
    expect(subscribe.mock.calls.at(-1)).toEqual([false]);
    expect(onReady).toBeUndefined();
    expect(onScope).toBeUndefined();
    resolve.shift()!(true);
    await flush();
    expect(subscribe).toHaveBeenCalledTimes(4);
  });
});
