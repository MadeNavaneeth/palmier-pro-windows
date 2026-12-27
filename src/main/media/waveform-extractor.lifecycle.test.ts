import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { extractWaveformPeaks } from './waveform-extractor';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ spawn: mocks.spawn }));

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly kill = vi.fn(() => true);
  constructor(readonly pid: number | undefined) { super(); }
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.spawn.mockReset();
});
afterEach(() => vi.useRealTimers());

function run(child: FakeChild) {
  mocks.spawn.mockReturnValueOnce(child);
  let settled = false;
  const promise = extractWaveformPeaks('synthetic waveform.wav', 2).then(
    value => { settled = true; return value; },
    error => { settled = true; return error; },
  );
  return { promise, settled: () => settled };
}

describe('waveform decoder process lifetime', () => {
  it('rejects a timeout only after child close, not on the kill request', async () => {
    const child = new FakeChild(1);
    const result = run(child);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(result.settled()).toBe(false);
    // A killed process may still drain stale data or emit errors before close.
    child.stdout.emit('data', Buffer.from([0, 0, 0]));
    child.emit('error', new Error('late child error'));
    await Promise.resolve();
    expect(result.settled()).toBe(false);
    child.emit('close', null, 'SIGKILL');
    expect(await result.promise).toMatchObject({ message: 'Waveform extraction timed out' });
  });

  it('preserves a pipe error while waiting for close even if kill throws', async () => {
    const child = new FakeChild(1);
    child.kill.mockImplementationOnce(() => { throw new Error('kill failed'); });
    const result = run(child);
    const reason = new Error('waveform pipe failed');
    child.stdout.emit('error', reason);
    child.emit('error', new Error('second child error'));
    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(result.settled()).toBe(false);
    child.emit('close', 1);
    expect(await result.promise).toBe(reason);
  });

  it('retains a failed spawn through error then close without killing a nonexistent pid', async () => {
    const child = new FakeChild(undefined);
    const result = run(child);
    const reason = new Error('ffmpeg missing');
    child.emit('error', reason);
    await Promise.resolve();
    expect(child.kill).not.toHaveBeenCalled();
    expect(result.settled()).toBe(false);
    child.emit('close', -2);
    expect(await result.promise).toBe(reason);
  });

  it('returns a valid curve only on successful close and reports unsuccessful exit', async () => {
    const child = new FakeChild(1);
    const result = run(child);
    const pcm = Buffer.alloc(8);
    pcm.writeFloatLE(-1, 4);
    child.stdout.emit('data', pcm);
    await Promise.resolve();
    expect(result.settled()).toBe(false);
    child.emit('close', 0);
    expect(await result.promise).toEqual([0, 1]);
    const failed = new FakeChild(1);
    const invalid = run(failed);
    failed.emit('close', 3);
    expect(await invalid.promise).toMatchObject({ message: 'FFmpeg waveform extraction failed (code 3)' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
