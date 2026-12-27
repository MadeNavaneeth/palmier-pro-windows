import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { FrameDecoder, type DecodeRequest } from './frame-decoder';
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('child_process', () => ({ spawn: spawnMock }));
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const request = (assetPath: string): DecodeRequest => ({ assetPath, width: 1, height: 1, sourceSeconds: 0 });
const cases = [1, 2, 4].flatMap(slots => [false, true].map(failed => ({ slots, failed })));

describe('frame decoder FIFO slot transfer', () => {
  it.each(cases)('reserves the next slot before a late caller ($slots slots, failed=$failed)', async ({slots, failed}) => {
    const decoder = new FrameDecoder({ concurrency: slots, cacheSize: 16 });
    type Child = { name: string; proc: EventEmitter & { stdout: EventEmitter; kill: () => boolean }; closed: boolean };
    const children: Child[] = [], started: string[] = [];
    let running = 0, peak = 0;
    spawnMock.mockReset();
    spawnMock.mockImplementation((_bin: string, args: string[]) => {
      const name = args[args.indexOf('-i')+1]!;
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true });
      children.push({ name, proc, closed: false }); started.push(name);
      running++; peak = Math.max(peak, running); return proc;
    });
    function close(child: Child, ok = true) {
      child.closed = true; running--;
      if (ok) child.proc.stdout.emit('data', Buffer.from([0,1,2,255]));
      child.proc.emit('close', ok ? 0 : 1);
    }
    const activeNames = Array.from({ length: slots }, (_, i) => `active${i}`);
    const outstanding = activeNames.map(name => decoder.getFrame(request(name)));
    await flush();
    outstanding.push(decoder.getFrame(request('queuedB')), decoder.getFrame(request('queuedC')), decoder.getFrame(request('queuedB')));
    await flush();
    close(children[0]!, !failed);
    // The old decode finally runs before this microtask; the promoted waiter
    // resumes after it. A newcomer cannot steal the reserved slot.
    queueMicrotask(() => outstanding.push(decoder.getFrame(request('lateD'))));
    await flush();
    const observedAfterHandoff = [...started], peakAtHandoff = peak;
    // Drain all children before assertions, including erroneous extra ones.
    for (let i = 0; i < 10 && children.some(child => !child.closed); i++) {
      for (const child of [...children]) if (!child.closed) close(child);
      await flush();
    }
    expect(children.every(child => child.closed)).toBe(true);
    expect(started).toHaveLength(slots+3);
    const results = await Promise.all(outstanding);
    expect(observedAfterHandoff).toEqual([...activeNames, 'queuedB']);
    expect(peakAtHandoff).toBeLessThanOrEqual(slots);
    expect(peak).toBeLessThanOrEqual(slots);
    expect(started).toEqual([...activeNames,'queuedB','queuedC','lateD']);
    expect(results[slots]).toBe(results[slots+2]);
    if (failed) expect(results[0]).toBeNull();
    else expect(results[0]?.data).toEqual(Buffer.from([0,1,2,255]));
    expect(await decoder.getFrame(request('queuedB'))).toBe(results[slots]);
    expect(spawnMock).toHaveBeenCalledTimes(slots+3);
  });
});
