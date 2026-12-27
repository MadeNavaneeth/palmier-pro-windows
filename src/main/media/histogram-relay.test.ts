import { describe, expect, it, vi } from 'vitest';
import { HistogramRelay } from './histogram-relay';
import type { PreviewFrameStamp, PreviewHistogramEvent } from '../../shared/preview/histogram-wire';

const stamp = (generation: number, overrides: Partial<PreviewFrameStamp> = {}): PreviewFrameStamp => ({
  generation, projectToken: 1, frameIndex: 0, width: 1, height: 1,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
});
const red = Uint8Array.of(255, 0, 0, 255);
const green = Uint8Array.of(0, 255, 0, 255);
function fixture(owner = 1) {
  const members = new Set([owner, owner + 1, owner + 2]);
  const cache = new Map<string, { entryId: number; pixels: Uint8Array }>();
  const readPixels = vi.fn((key: string, entryId: number) => {
    const entry = cache.get(key);
    return entry && entry.entryId === entryId ? entry.pixels : undefined;
  });
  let current: PreviewFrameStamp | null = null;
  const relay = new HistogramRelay({
    isProducer: id => id === owner,
    isMember: id => members.has(id),
    isCurrent: (id, s) => id === owner && current !== null && current.generation === s.generation
      && current.projectToken === s.projectToken,
    readPixels,
  });
  function publish(s: PreviewFrameStamp, key: string, pixels?: Uint8Array, entryId = s.generation) {
    current = s;
    if (pixels) cache.set(key, { entryId, pixels });
    expect(relay.notePublished(owner, s, key, entryId)).toBe(true);
  }
  function consumer(id: number) {
    let destroyed = false;
    const receive = vi.fn<(e: PreviewHistogramEvent) => void>();
    const sub = { id, isDestroyed: () => destroyed, receive };
    return { sub, receive, destroy: () => { destroyed = true; }, last: () => receive.mock.calls.at(-1)?.[0] };
  }
  return { relay, publish, consumer, cache, readPixels, members, setCurrent: (s: PreviewFrameStamp | null) => { current = s; } };
}

describe('accepted-frame histogram relay', () => {
  it('never samples published-before-painted pixels; samples once for the exact accepted stamp', () => {
    const { relay, publish, consumer, readPixels } = fixture();
    const a = consumer(1), b = consumer(2);
    expect(relay.subscribe(a.sub)).toBe(true);
    expect(a.last()).toBeNull();
    const s = stamp(1);
    publish(s, 'frame-a', red);
    expect(readPixels).not.toHaveBeenCalled();
    expect(relay.reportPainted(1, s)).toBe(true);
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(readPixels).toHaveBeenCalledWith('frame-a', 1);
    expect(a.last()?.stamp).toEqual(s);
    expect(a.last()?.bins?.y[54]).toBe(1);
    expect(relay.subscribe(b.sub)).toBe(true);
    expect(b.last()).toEqual(a.last());
    expect(relay.reportPainted(1, s)).toBe(true);
    expect(readPixels).toHaveBeenCalledTimes(1);
  });

  it('records painted metadata without reading pixels until a same-session consumer appears', () => {
    const { relay, publish, consumer, readPixels } = fixture();
    const s = stamp(1);
    publish(s, 'painted', green);
    expect(relay.reportPainted(1, s)).toBe(true);
    expect(readPixels).not.toHaveBeenCalled();
    const detached = consumer(2);
    expect(relay.subscribe(detached.sub)).toBe(true);
    expect(detached.last()?.bins?.y[182]).toBe(1);
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(readPixels).toHaveBeenCalledWith('painted', 1);
  });

  it('refuses foreign producers, members and mismatching stamps; never reads a supplied cache key', () => {
    const { relay, publish, consumer, cache, readPixels } = fixture();
    const a = consumer(2), foreign = consumer(99);
    expect(relay.subscribe(a.sub)).toBe(true);
    expect(relay.subscribe(foreign.sub)).toBe(false);
    const s = stamp(1);
    publish(s, 'trusted', red);
    cache.set('forged', { entryId: 2, pixels: green });
    expect(relay.notePublished(2, stamp(2), 'forged', 2)).toBe(false);
    expect(relay.reportPainted(99, s)).toBe(false);
    expect(relay.reportPainted(2, s)).toBe(false);
    for (const raw of [null, {}, { ...s, projectToken: 9 }, { ...s, generation: 9 },
      { ...s, frameIndex: 2 }, { ...s, width: 2 }, { ...s, height: 2 }, { ...s, createdAt: 'other' }, { ...s, updatedAt: 'other' }]) {
      expect(relay.reportPainted(1, raw)).toBe(false);
    }
    expect(readPixels).not.toHaveBeenCalled();
    expect(relay.reportPainted(1, { ...s, cacheKey: 'forged', sessionId: 'foreign' })).toBe(true);
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(readPixels).toHaveBeenCalledWith('trusted', 1);
    expect(a.last()?.bins?.y[54]).toBe(1);
    expect(foreign.receive).not.toHaveBeenCalled();
  });

  it('clears old scope on new publish and rejects stale paint plus late old clear', () => {
    const { relay, publish, consumer, readPixels } = fixture();
    const a = consumer(2); relay.subscribe(a.sub);
    const s1 = stamp(1), s2 = stamp(2, { frameIndex: 1 });
    publish(s1, 'red', red); expect(relay.reportPainted(1, s1)).toBe(true);
    publish(s2, 'green', green);
    expect(a.last()).toBeNull();
    expect(relay.reportPainted(1, s1)).toBe(false);
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(relay.reportPainted(1, s2)).toBe(true);
    expect(relay.clearThrough(1, 1)).toBe(true);
    expect(a.last()?.bins?.y[182]).toBe(1);
    expect(readPixels).toHaveBeenCalledTimes(2);
    expect(relay.clearThrough(1, 2)).toBe(true);
    expect(a.last()).toBeNull();
    expect(relay.reportPainted(1, s2)).toBe(false);
    expect(readPixels).toHaveBeenCalledTimes(2);
  });

  it('rejects a late paint after clear-before-paint, and rejects forged future clear watermark', () => {
    const { relay, publish, consumer, readPixels } = fixture();
    relay.subscribe(consumer(2).sub);
    const s1 = stamp(1), s2 = stamp(2);
    publish(s1, 'one', red);
    expect(relay.clearThrough(1, 1)).toBe(true);
    expect(relay.reportPainted(1, s1)).toBe(false);
    expect(relay.clearThrough(1, Infinity)).toBe(false);
    expect(relay.clearThrough(1, Number.MAX_SAFE_INTEGER)).toBe(false);
    publish(s2, 'two', green);
    expect(relay.reportPainted(1, s2)).toBe(true);
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(readPixels).toHaveBeenCalledWith('two', 2);
  });

  it('gates project/current request changes and accepts a new generation after invalidation', () => {
    const { relay, publish, consumer, readPixels, setCurrent } = fixture();
    const a = consumer(2); relay.subscribe(a.sub);
    const old = stamp(1), next = stamp(2, { projectToken: 2 });
    publish(old, 'old', red); setCurrent(next);
    expect(relay.reportPainted(1, old)).toBe(false);
    expect(readPixels).not.toHaveBeenCalled();
    relay.invalidate();
    expect(relay.notePublished(1, old, 'old', 1)).toBe(false);
    publish(next, 'new', green);
    expect(relay.reportPainted(1, next)).toBe(true);
    expect(a.last()?.stamp).toEqual(next);
    relay.invalidate(); expect(a.last()).toBeNull();
    expect(relay.reportPainted(1, next)).toBe(false);
  });

  it('handles cache eviction and empty samples without replacement decode', () => {
    const { relay, publish, consumer, cache, readPixels } = fixture();
    const a = consumer(2); relay.subscribe(a.sub);
    const s1 = stamp(1); publish(s1, 'evicted', red); cache.delete('evicted');
    expect(relay.reportPainted(1, s1)).toBe(true);
    expect(a.last()).toEqual({ stamp: s1, bins: null });
    const b = consumer(3); relay.subscribe(b.sub);
    expect(b.last()).toEqual(a.last());
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(readPixels).toHaveBeenCalledWith('evicted', 1);
    const s2 = stamp(2); publish(s2, 'transparent', new Uint8Array(4));
    expect(relay.reportPainted(1, s2)).toBe(true);
    expect(a.last()).toEqual({ stamp: s2, bins: null });
    expect(readPixels).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('refuses a replaced same-key cache entry after publish/paint (painted=%s)', (painted) => {
    const { relay, publish, consumer, cache, readPixels } = fixture();
    const s = stamp(1);
    const detached = consumer(2);
    if (!painted) relay.subscribe(detached.sub);
    publish(s, 'same-key', red);
    if (painted) {
      expect(relay.reportPainted(1, s)).toBe(true);
      expect(readPixels).not.toHaveBeenCalled();
    }
    cache.set('same-key', { entryId: 2, pixels: green });
    if (painted) relay.subscribe(detached.sub);
    else expect(relay.reportPainted(1, s)).toBe(true);
    expect(detached.last()).toEqual({ stamp: s, bins: null });
    expect(readPixels).toHaveBeenCalledTimes(1);
    expect(readPixels).toHaveBeenCalledWith('same-key', 1);
  });

  it('reuses already measured accepted bins after a cache replacement without another read', () => {
    const { relay, publish, consumer, cache, readPixels } = fixture();
    const s = stamp(1);
    const a = consumer(2), b = consumer(3);
    relay.subscribe(a.sub);
    publish(s, 'same-key', red);
    expect(relay.reportPainted(1, s)).toBe(true);
    expect(a.last()?.bins?.y[54]).toBe(1);
    cache.set('same-key', { entryId: 2, pixels: green });
    relay.subscribe(b.sub);
    expect(b.last()).toEqual(a.last());
    expect(readPixels).toHaveBeenCalledTimes(1);
  });

  it('isolates a cache read failure from preview and clears bins without retry', () => {
    const { relay, publish, consumer, readPixels } = fixture();
    const s = stamp(1);
    const a = consumer(2), b = consumer(3);
    relay.subscribe(a.sub);
    publish(s, 'broken', red);
    readPixels.mockImplementationOnce(() => { throw new Error('cache unavailable'); });
    expect(relay.reportPainted(1, s)).toBe(true);
    expect(a.last()).toEqual({ stamp: s, bins: null });
    relay.subscribe(b.sub);
    expect(b.last()).toEqual(a.last());
    expect(readPixels).toHaveBeenCalledTimes(1);
  });

  it('does not offer a stale accepted paint after its primary leaves the session', () => {
    const { relay, publish, consumer, members, readPixels } = fixture();
    const s = stamp(1);
    publish(s, 'old-owner', red);
    expect(relay.reportPainted(1, s)).toBe(true);
    members.delete(1);
    const detached = consumer(2);
    relay.subscribe(detached.sub);
    expect(detached.last()).toBeNull();
    expect(readPixels).not.toHaveBeenCalled();
  });

  it('keeps identical generation/cache keys isolated across sessions', () => {
    const a = fixture(1), b = fixture(11);
    const ac = a.consumer(2), bc = b.consumer(12);
    a.relay.subscribe(ac.sub); b.relay.subscribe(bc.sub);
    const s = stamp(1); a.publish(s, 'same-key', red); b.publish(s, 'same-key', green);
    expect(a.relay.reportPainted(11, s)).toBe(false);
    expect(b.relay.reportPainted(1, s)).toBe(false);
    expect(a.relay.reportPainted(1, s)).toBe(true);
    expect(bc.last()).toBeNull(); expect(b.readPixels).not.toHaveBeenCalled();
    expect(b.relay.reportPainted(11, s)).toBe(true);
    expect(ac.last()?.bins?.y[54]).toBe(1);
    expect(bc.last()?.bins?.y[182]).toBe(1);
  });

  it('prunes destroyed/nonmember consumers and stops work after unsubscribe or dispose', () => {
    const { relay, publish, consumer, members, readPixels } = fixture();
    const a = consumer(1), b = consumer(2), c = consumer(3);
    relay.subscribe(a.sub); relay.subscribe(b.sub); relay.subscribe(c.sub);
    relay.unsubscribe(1); b.destroy(); members.delete(3);
    const s = stamp(1); publish(s, 'no-demand', red);
    expect(relay.reportPainted(1, s)).toBe(true);
    expect(readPixels).not.toHaveBeenCalled();
    expect(a.receive).toHaveBeenCalledTimes(1);
    expect(b.receive).toHaveBeenCalledTimes(1);
    expect(c.receive).toHaveBeenCalledTimes(1);
    relay.dispose();
    expect(relay.subscribe(a.sub)).toBe(false);
    expect(relay.reportPainted(1, s)).toBe(false);
  });
});
