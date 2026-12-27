/**
 * Real FFmpeg/ffprobe through the production preload + main extraction IPC.
 * Synthetic signed DC bursts only; no speech or music fixtures.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import type * as ChildProcessModule from 'child_process';
import type { ChildProcess, ExecFileOptionsWithStringEncoding } from 'child_process';
import { promises as fs, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import type { PalmierAPI } from '../../preload/index';
import type { MediaProbeResult } from '../media/probe';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => Promise<unknown>;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  exposed: new Map<string, unknown>(),
  userData: '',
  // Tiny local synthetic fixtures should never require long-running media
  // work. This is a test-only watchdog; production media may be hours long.
  processTimeoutMs: 20000,
  operations: new Set<Promise<unknown>>(),
  childClosures: new Map<ChildProcess, Promise<void>>(),
  processFailures: [] as string[],
  stopping: false,
}));
// Keep the actual native process, argv, and production promisify(execFile)
// path. A Vitest timeout alone doesn't terminate an outstanding IPC handler
// or its child; bound each real subprocess and expose the exact failed stage.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  const { promisify } = await import('util');
  const native = promisify(actual.execFile);
  const wrapped = (...args: unknown[]) => Reflect.apply(actual.execFile, undefined, args);
  Object.defineProperty(wrapped, promisify.custom, {
    value: (file: string, args: string[] = [], options?: ExecFileOptionsWithStringEncoding) => {
      if (mocks.stopping) return Promise.reject(new Error('Extraction fixture is stopping'));
      const started = Date.now();
      const running = native(file, args, {
        ...options, encoding: 'utf8', windowsHide: true,
        timeout: mocks.processTimeoutMs, killSignal: 'SIGKILL',
      });
      const child = running.child;
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      mocks.childClosures.set(child, closed);
      void closed.then(() => mocks.childClosures.delete(child));
      const checked = running.catch((error: unknown) => {
        const message = `${file} ${JSON.stringify(args)} failed after ${Date.now() - started} ms: ${error instanceof Error ? error.message : String(error)}`;
        mocks.processFailures.push(message);
        throw new Error(message, { cause: error });
      });
      return Object.assign(checked, { child });
    },
  });
  return { ...actual, execFile: wrapped };
});
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler) => mocks.handlers.set(channel, fn) },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = mocks.handlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      const operation = Promise.resolve(handler({ sender: { id: 1 } }, ...args));
      mocks.operations.add(operation);
      const complete = () => { mocks.operations.delete(operation); };
      void operation.then(complete, complete);
      return operation;
    },
  },
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => mocks.exposed.set(key, api) },
  dialog: {},
  BrowserWindow: { getFocusedWindow: () => null },
  app: { getPath: () => mocks.userData },
  webUtils: { getPathForFile: () => '' },
}));
const { registerMediaHandlers } = await import('./media');
await import('../../preload/index');
const api = mocks.exposed.get('palmier') as PalmierAPI;
// Type the response, but keep the request unknown to exercise the actual
// IPC boundary (including malformed requests and the pre-fix baseline).
type ExtractionResult = { success: true; asset: MediaProbeResult } | { success: false; error: string };
const extract = api.media.extractAudio as unknown as (source: string, window?: unknown) => Promise<ExtractionResult>;

const available = ['ffmpeg', 'ffprobe'].every(tool => {
  const result = spawnSync(tool, ['-version'], {
    windowsHide: true, timeout: 5000, killSignal: 'SIGKILL',
  });
  if (result.error && (result.error as NodeJS.ErrnoException).code !== 'ENOENT') throw result.error;
  return result.status === 0;
});
if (process.env.CI && !available) throw new Error('FFmpeg/ffprobe unavailable in extraction CI fixture');
const testTimeoutMs = 90000;
const cleanupTimeoutMs = 90000;
const sampleRate = 48000;
let dir = '', video = '', noAudio = '';
function ffmpeg(args: string[]): Buffer {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], {
    windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    timeout: mocks.processTimeoutMs, killSignal: 'SIGKILL',
  });
}
function sourceWave(): Buffer {
  const frames = sampleRate * 4;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const level = (t >= 0.25 && t < 0.5) || (t >= 3.25 && t < 3.5) ? 0.7
      : t >= 1.25 && t < 1.75 ? 0.35 : t >= 2.25 && t < 2.75 ? -0.25 : 0;
    wav.writeInt16LE(Math.round(level * 32767), 44 + i * 2);
  }
  return wav;
}
function samplesAt(file: string): Buffer {
  return ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1']);
}
function mean(samples: Buffer, start: number, end: number): number {
  const a = Math.round(start * sampleRate);
  const b = Math.min(samples.length / 4, Math.round(end * sampleRate));
  if (b <= a) throw new Error('Missing expected synthetic samples');
  let sum = 0;
  for (let i = a; i < b; i++) sum += samples.readFloatLE(4 * i);
  return sum / (b - a);
}
function peak(samples: Buffer): number {
  let max = 0;
  for (let i = 0; i + 4 <= samples.length; i += 4) max = Math.max(max, Math.abs(samples.readFloatLE(i)));
  return max;
}
async function extracted(window?: unknown): Promise<MediaProbeResult> {
  const result = await extract(video, window);
  if (!result.success) throw new Error(result.error);
  expect(result.asset.type).toBe('audio');
  expect(result.asset.audioCodec).toBe('aac');
  expect(existsSync(result.asset.path)).toBe(true);
  return result.asset;
}
function retimed(startSec: number, endSec: number, timelineFrames: number, speed: number) {
  return { startSec, endSec, retime: { timelineFrames, fps: 30, speed } };
}
async function stopOutstandingWork(): Promise<void> {
  mocks.stopping = true;
  try {
    // Kill only children owned by this fixture; wait for both close events
    // and the handlers (including their partial-output cleanup) before rm.
    for (const child of mocks.childClosures.keys()) child.kill('SIGKILL');
    while (mocks.operations.size || mocks.childClosures.size) {
      await Promise.allSettled([...mocks.operations, ...mocks.childClosures.values()]);
    }
  } finally {
    mocks.stopping = false;
  }
}

describe.skipIf(!available)('media:extract-audio source speed baking (#562)', () => {
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-extract-retime-'));
    mocks.userData = dir;
    registerMediaHandlers();
    const wav = path.join(dir, 'synthetic.wav');
    video = path.join(dir, 'synthetic.mkv');
    noAudio = path.join(dir, 'silent-video.mkv');
    await fs.writeFile(wav, sourceWave());
    ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=30:d=4',
      '-i', wav, '-c:v', 'ffv1', '-c:a', 'pcm_s16le', '-shortest', video]);
    ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=30:d=1', '-c:v', 'ffv1', noAudio]);
  }, cleanupTimeoutMs);
  afterEach(async () => {
    await stopOutstandingWork();
    // A refused malformed request must not silently pass because its real
    // ffprobe stalled or failed rather than the intended validation.
    expect(mocks.processFailures.splice(0), 'unexpected native media process failure').toEqual([]);
  }, cleanupTimeoutMs);
  afterAll(async () => {
    await stopOutstandingWork();
    if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, cleanupTimeoutMs);

  it('bakes a two-times source trim to one second, with the right source bursts', async () => {
    const asset = await extracted(retimed(1, 3, 30, 2));
    expect(Math.abs(asset.duration - 1)).toBeLessThan(0.05);
    const samples = samplesAt(asset.path);
    expect(mean(samples, 0.18, 0.30)).toBeGreaterThan(0.18);
    expect(mean(samples, 0.66, 0.78)).toBeLessThan(-0.12);
    // The much louder bursts outside the chosen source range never enter it.
    expect(peak(samples)).toBeLessThan(0.55);
  }, testTimeoutMs);

  it('bakes a quarter-speed source trim to four seconds, without the next source burst', async () => {
    const asset = await extracted(retimed(1, 2, 120, 0.25));
    expect(Math.abs(asset.duration - 4)).toBeLessThan(0.05);
    const samples = samplesAt(asset.path);
    expect(mean(samples, 1.4, 2.4)).toBeGreaterThan(0.18);
    expect(peak(samples)).toBeLessThan(0.55);
    expect(mean(samples, 3.3, 3.8)).toBeCloseTo(0, 1);
  }, testTimeoutMs);

  it('keeps nonempty audio when a short quantized window retimes below 0.25 actual tempo', async () => {
    // round(5 * 0.25) = 1 source frame; true span / duration = 0.2.
    const asset = await extracted(retimed(39 / 30, 40 / 30, 5, 0.25));
    expect(Math.abs(asset.duration - 5 / 30)).toBeLessThan(0.045);
    expect(peak(samplesAt(asset.path))).toBeGreaterThan(0.10);
  }, testTimeoutMs);

  it('keeps ordinary trim extraction unchanged', async () => {
    const trim = await extracted({ startSec: 1, endSec: 3 });
    expect(Math.abs(trim.duration - 2)).toBeLessThan(0.05);
    const samples = samplesAt(trim.path);
    expect(mean(samples, 0.4, 0.6)).toBeGreaterThan(0.18);
    expect(mean(samples, 1.4, 1.6)).toBeLessThan(-0.12);
  }, testTimeoutMs);

  it('keeps full-library extraction unchanged', async () => {
    const full = await extracted();
    expect(Math.abs(full.duration - 4)).toBeLessThan(0.05);
  }, testTimeoutMs);

  it('refuses malformed, inconsistent, beyond-source and audio-less retimes without output', async () => {
    const outputDir = path.join(dir, 'extracted-audio');
    const count = async () => existsSync(outputDir) ? (await fs.readdir(outputDir)).length : 0;
    const before = await count();
    const bad = [
      { startSec: 1, endSec: 3, retime: null },
      { startSec: 1, endSec: 3, retime: { timelineFrames: 0.5, fps: 30, speed: 2 } },
      { startSec: 1, endSec: 3, retime: { timelineFrames: 30, fps: 0, speed: 2 } },
      retimed(1, 3, 30, 9),
      retimed(1, 3, 300, 2),
      retimed(3.5, 5.5, 30, 2),
    ];
    for (const request of bad) expect(await extract(video, request)).toMatchObject({ success: false });
    expect(await extract(noAudio, retimed(0, 1, 15, 2))).toMatchObject({ success: false, error: expect.stringMatching(/no audio/i) });
    expect(await count()).toBe(before);
  }, testTimeoutMs);
});
