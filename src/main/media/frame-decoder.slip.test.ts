import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { FrameDecoder, decodeRequestKey, type DecodeRequest } from './frame-decoder';
import { MAX_SLIP_FRAME_SIDE, MAX_SLIP_PAM_BYTES } from './slip-frame';

vi.mock('child_process', () => ({ spawn: vi.fn() }));
const spawnMock = vi.mocked(spawn);

class FakeProcess extends EventEmitter {
  stdout = new EventEmitter();
  pid: number | undefined = 123;
  kill = vi.fn(() => true);
  done(bytes: Buffer, code = 0) {
    this.stdout.emit('data', bytes);
    this.emit('close', code);
  }
}
function installFakeProcesses(): FakeProcess[] {
  const children: FakeProcess[] = [];
  spawnMock.mockImplementation(() => {
    const child = new FakeProcess();
    children.push(child);
    return child as unknown as ReturnType<typeof spawn>;
  });
  return children;
}
function pam(): Buffer {
  return Buffer.concat([Buffer.from('P7\nWIDTH 2\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n'),
    Buffer.from([255, 0, 0, 255, 0, 0, 255, 255])]);
}
const request: DecodeRequest = {
  assetPath: 'C:/test/v.mp4', width: MAX_SLIP_FRAME_SIDE, height: MAX_SLIP_FRAME_SIDE, sourceSeconds: 2, fit: 'contain',
};
async function turns(n = 3) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}
afterEach(() => { spawnMock.mockReset(); vi.useRealTimers(); });

describe('FrameDecoder bounded contain path', () => {
  it('parses actual dimensions across pipe chunks and does not retain frames at cacheSize 0', async () => {
    const children = installFakeProcesses();
    const decoder = new FrameDecoder({ cacheSize: 0, concurrency: 1 });
    const pending = decoder.getFrame(request);
    await turns();
    const bytes = pam();
    children[0].stdout.emit('data', bytes.subarray(0, 9));
    children[0].done(bytes.subarray(9));
    const frame = await pending;
    expect(frame?.width).toBe(2);
    expect(frame?.height).toBe(1);
    expect(frame?.data).toEqual(bytes.subarray(bytes.length - 8));
    expect(decoder.getCacheSize()).toBe(0);
    const again = decoder.getFrame(request);
    await turns();
    expect(children).toHaveLength(2);
    children[1].done(bytes);
    expect((await again)?.width).toBe(2);
  });

  it('caps output before retaining an oversized chunk and never accepts a bad header', async () => {
    const children = installFakeProcesses();
    const decoder = new FrameDecoder({ cacheSize: 0, concurrency: 1 });
    const pending = decoder.getFrame(request);
    await turns();
    children[0].stdout.emit('data', Buffer.alloc(MAX_SLIP_PAM_BYTES));
    children[0].stdout.emit('data', Buffer.alloc(1));
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    children[0].emit('close', 0);
    expect(await pending).toBeNull();

    const malformed = decoder.getFrame(request);
    await turns();
    children[1].done(Buffer.from('Not a PAM'));
    expect(await malformed).toBeNull();
    expect(decoder.getCacheSize()).toBe(0);
  });

  it('retains a contain slot until actual child close after overflow or a failed kill', async () => {
    const children = installFakeProcesses();
    const decoder = new FrameDecoder({ cacheSize: 0, concurrency: 1 });
    let settled = false;
    const first = decoder.getFrame(request).then(frame => { settled = true; return frame; });
    const second = decoder.getFrame({ ...request, sourceSeconds: 3 });
    await turns();
    expect(children).toHaveLength(1);
    children[0].kill.mockImplementationOnce(() => { throw Error('kill failed'); });
    children[0].stdout.emit('data', Buffer.alloc(MAX_SLIP_PAM_BYTES + 1));
    // A child-side error after PID assignment does not prove it exited.
    children[0].emit('error', Error('kill failed'));
    await turns(8);
    expect(settled).toBe(false);
    expect(children).toHaveLength(1);
    children[0].emit('close', 1);
    expect(await first).toBeNull();
    await turns(8);
    expect(children).toHaveLength(2);
    children[1].done(pam());
    expect((await second)?.width).toBe(2);
  });

  it('retains a timed-out contain slot until close, but releases a failed spawn', async () => {
    vi.useFakeTimers();
    const children = installFakeProcesses();
    const decoder = new FrameDecoder({ cacheSize: 0, concurrency: 1 });
    let settled = false;
    const stalled = decoder.getFrame(request).then(frame => { settled = true; return frame; });
    const waiting = decoder.getFrame({ ...request, sourceSeconds: 3 });
    const third = decoder.getFrame({ ...request, sourceSeconds: 4 });
    await turns();
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(settled).toBe(false);
    expect(children).toHaveLength(1);
    children[0].emit('close', 1);
    expect(await stalled).toBeNull();
    await turns(8);
    expect(children).toHaveLength(2);
    // Node emits error with no PID when spawning itself failed.
    children[1].pid = undefined;
    children[1].emit('error', Error('spawn failed'));
    expect(await waiting).toBeNull();
    await turns(8);
    expect(children).toHaveLength(3);
    children[2].done(pam());
    expect((await third)?.width).toBe(2);
  });

  it('separates retain/contain modes and uses actual FFmpeg seek precision', async () => {
    const decoder = new FrameDecoder({ cacheSize: 0 });
    expect(decodeRequestKey(request)).not.toBe(decodeRequestKey({ ...request, fit: undefined }));
    expect(decodeRequestKey(request)).not.toBe(decodeRequestKey({ ...request, sourceVersion: 'new-file' }));
    expect(decodeRequestKey(request)).not.toBe(decodeRequestKey({ ...request, sourceSeconds: 2.0002 }));
    expect(decodeRequestKey(request)).toBe(decodeRequestKey({ ...request, sourceSeconds: 2.00001 }));
    expect(await decoder.getFrame({ ...request, width: 481 })).toBeNull();
    expect(await decoder.getFrame({ ...request, height: 1 })).toBeNull();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('hands off a reserved slot before new arrivals can overtake a waiting frame', async () => {
    const children = installFakeProcesses();
    const decoder = new FrameDecoder({ cacheSize: 0, concurrency: 1 });
    const first = decoder.getFrame(request);
    const second = decoder.getFrame({ ...request, sourceSeconds: 3 });
    await turns();
    expect(children).toHaveLength(1);
    children[0].done(pam());
    // releaseSlot has resolved the waiter, but the waiter has not resumed.
    await Promise.resolve();
    const third = decoder.getFrame({ ...request, sourceSeconds: 4 });
    await turns();
    expect(children).toHaveLength(2);
    children[1].done(pam());
    await turns(6);
    expect(children).toHaveLength(3);
    children[2].done(pam());
    expect((await Promise.all([first, second, third])).every(Boolean)).toBe(true);
  });
});
