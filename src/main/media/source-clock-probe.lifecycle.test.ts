import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import { isSourceClockLocalPath, probeSourceClock } from './source-clock-probe';

interface FakeJob {
  child: EventEmitter;
  resolve: (value: { stdout: string; stderr: string }) => void;
  reject: (error: unknown) => void;
}
const mocks = vi.hoisted(() => ({ lstat: vi.fn(), start: vi.fn() }));
vi.mock('fs/promises', () => ({ default: { lstat: mocks.lstat } }));
vi.mock('child_process', () => {
  const execFile = vi.fn();
  Object.defineProperty(execFile, Symbol.for('nodejs.util.promisify.custom'), { value: mocks.start });
  return { execFile };
});

const regular = {
  isFile: () => true, dev: 1, ino: 2, size: 100, mtimeMs: 3, ctimeMs: 4,
};
const jobs: FakeJob[] = [];
const movie = path.resolve('synthetic-clock.mov');

beforeEach(() => {
  jobs.length = 0;
  mocks.lstat.mockReset().mockResolvedValue(regular);
  mocks.start.mockReset().mockImplementation((_file: string, _args: string[], options: { signal?: AbortSignal }) => {
    const child = new EventEmitter();
    let resolve!: FakeJob['resolve'];
    let reject!: FakeJob['reject'];
    const running = new Promise<{ stdout: string; stderr: string }>((yes, no) => { resolve = yes; reject = no; });
    jobs.push({ child, resolve, reject });
    // Node's execFile callback may reject on AbortError before child close.
    options.signal?.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
    return Object.assign(running, { child });
  });
});
afterEach(() => {
  // No real child is spawned; always unblock any test double on a failure.
  for (const job of jobs) { job.reject(new Error('test cleanup')); job.child.emit('close', 1); }
});

describe('source-clock local path and process lifetime', () => {
  it('accepts only fully qualified native paths; blocks Win32 roots, namespaces, ADS and DOS aliases', () => {
    for (const good of ['C:\\media\\clock.mov', 'd:/media/source.mp4']) {
      expect(isSourceClockLocalPath(good, 'win32')).toBe(true);
    }
    for (const bad of [
      '\\media\\clock.mov', '/media/clock.mov', 'C:clock.mov',
      '\\\\server\\share\\clock.mov', '\\\\?\\UNC\\server\\share\\clock.mov',
      '\\\\?\\C:\\media\\clock.mov', '\\\\.\\C:\\clock.mov',
      'C:\\media\\clock.mov:alternate.mov', 'C:\\media\\NUL.mov',
      'C:\\AUX\\clock.mov', 'C:\\media\\COM1.mov', 'C:\\media\\LPT¹.mov',
      'C:\\media\\CON .mov', 'C:\\media\\clock?.mov', 'C:\\media\\x\0.mov',
    ]) expect(isSourceClockLocalPath(bad, 'win32')).toBe(false);
    expect(isSourceClockLocalPath('/synthetic/clock.mov', 'linux')).toBe(true);
    expect(isSourceClockLocalPath('//server/share/clock.mov', 'linux')).toBe(false);
    expect(isSourceClockLocalPath('file:///clock.mov', 'linux')).toBe(false);
  });

  it('refuses a symlink/nonregular lstat result before spawning a probe', async () => {
    mocks.lstat.mockResolvedValue({ ...regular, isFile: () => false, isSymbolicLink: () => true });
    expect(await probeSourceClock({ type: 'video', path: movie })).toBeNull();
    expect(mocks.lstat).toHaveBeenCalledOnce();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('keeps an aborted probe pending until actual child close and preserves the cancellation reason', async () => {
    const controller = new AbortController();
    let settled = false;
    const pending = probeSourceClock({ type: 'video', path: movie }, controller.signal)
      .then(value => { settled = true; return value; }, error => { settled = true; return error; });
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    expect(mocks.start.mock.calls[0][2]).toMatchObject({
      timeout: 5000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL', signal: controller.signal,
    });
    const reason = new Error('cancelled by user');
    controller.abort(reason);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    try { expect(settled).toBe(false); }
    finally { jobs[0].child.emit('close', 1); }
    expect(await pending).toBe(reason);
  });

  it('waits for normal child close and keeps ordinary malformed-output refusal', async () => {
    let settled = false;
    const pending = probeSourceClock({ type: 'video', path: movie })
      .then(value => { settled = true; return value; });
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    jobs[0].resolve({ stdout: '{}', stderr: '' });
    await new Promise<void>(resolve => { setImmediate(resolve); });
    try { expect(settled).toBe(false); }
    finally { jobs[0].child.emit('close', 0); }
    expect(await pending).toBeNull();
  });

  it('refuses an immediate spawn failure with no child to wait for', async () => {
    mocks.start.mockImplementationOnce(() => Promise.reject(new Error('spawn failed')));
    expect(await probeSourceClock({ type: 'video', path: movie })).toBeNull();
  });
});
