import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyProject, type Clip, type Project } from '../../shared/types/project';
import { buildFfmpegArgs } from './export-args';

const run = promisify(execFile);
const SIZE = 64;
const FRAME_BYTES = SIZE * SIZE * 3;
// FFmpeg processes remain bounded even when a loaded Windows runner is slow.
// Setup launches five source encodes and one short direct decode; each test
// may launch two renders. Keep the existing setup budget.
const PROCESS_TIMEOUT = 45_000;
const DIRECT_REFERENCE_TIMEOUT = 20_000;
const DIRECT_REFERENCE_FRAMES = 61;
const TEST_TIMEOUT = 110_000;
const SETUP_TIMEOUT = 250_000;
const paths = new Map<string, string>();
let dir = '';
let directOrdinaryPixels: Buffer = Buffer.alloc(0);

/** Real, lossless clock-marked frames; no external media. */
async function source(key: string, rate: number, seconds: number, gray = false) {
  const file = path.join(dir, key + '.mkv');
  const fill = gray ? 'gray' : 'black';
  const input = 'color=c=' + fill + ':s=64x64:r=' + rate + ':d=' + seconds
    + (gray ? '' : ",format=rgb24,geq=r='mod(31*N+3*X,224)+16':g='mod(13*N+Y,224)+16':b='mod(7*N+X+Y,224)+16'");
  await run('ffmpeg', [
    '-y', '-v', 'error', '-filter_threads', '1', '-f', 'lavfi', '-i', input,
    '-c:v', 'ffv1', '-threads', '1', file,
  ], { timeout: PROCESS_TIMEOUT });
  paths.set(key, file);
}

/** An independent source-order reference: no export builder, trim, fps,
 * PTS reset/shift, overlay, or zero-based timeline comparison. Normalize
 * only the color formats to the same SDR 4:2:0 output as overlay. */
async function decodeOrdinaryReference(): Promise<Buffer> {
  const { stdout } = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-filter_threads', '1',
    '-i', paths.get('30')!, '-vf', 'format=rgba,format=yuva420p,format=yuv420p',
    '-an', '-frames:v', String(DIRECT_REFERENCE_FRAMES), '-f', 'rawvideo',
    '-pix_fmt', 'rgb24', '-threads', '1', 'pipe:1',
  ], {
    encoding: 'buffer', timeout: DIRECT_REFERENCE_TIMEOUT,
    maxBuffer: DIRECT_REFERENCE_FRAMES * FRAME_BYTES + 1024 * 1024,
  });
  expect(stdout.length).toBe(DIRECT_REFERENCE_FRAMES * FRAME_BYTES);
  return stdout;
}

interface Case {
  name: string;
  absoluteSource?: boolean;
  clip: Partial<Clip> & Pick<Clip, 'startFrame' | 'durationFrames' | 'inPoint' | 'outPoint'>;
  fps?: number;
  sourceKey?: string;
  sourceFps?: number;
  sourceDuration?: number;
  range?: { start: number; end: number };
  blend?: boolean;
}

const motion: Case['clip'] = {
  startFrame: 30, durationFrames: 30, inPoint: 0, outPoint: 30,
  x: 3, y: 5, width: 32, height: 32, anchorX: 8, anchorY: 8,
  motionX: [{ frame: 30, value: 3 }, { frame: 59, value: 15 }],
  motionScaleX: [{ frame: 30, value: 1 }, { frame: 59, value: 1.3 }],
  motionRot: [{ frame: 30, value: 0 }, { frame: 59, value: 30 }],
  fadeInFrames: 5, fadeOutFrames: 5,
};

const cases: Case[] = [
  { name: 'ordinary placement', absoluteSource: true, clip: { startFrame: 30, durationFrames: 60, inPoint: 0, outPoint: 60 } },
  { name: 'rounded start and exclusive end', clip: { startFrame: 2, durationFrames: 5, inPoint: 0, outPoint: 5 } },
  { name: '29.97fps placement', fps: 29.97, sourceKey: '29.97', clip: { startFrame: 7, durationFrames: 30, inPoint: 0, outPoint: 30 } },
  { name: '60fps source on 30fps timeline', sourceKey: '60', sourceFps: 60, clip: { startFrame: 17, durationFrames: 30, inPoint: 15, outPoint: 45 } },
  { name: '2x speed and trim', clip: { startFrame: 17, durationFrames: 30, inPoint: 15, outPoint: 75, speed: 2 } },
  { name: '.5x speed and trim', clip: { startFrame: 11, durationFrames: 60, inPoint: 15, outPoint: 45, speed: .5 } },
  { name: 'range starts before clip', clip: { startFrame: 17, durationFrames: 60, inPoint: 15, outPoint: 75 }, range: { start: 9, end: 80 } },
  { name: 'range starts inside clip', clip: { startFrame: 17, durationFrames: 60, inPoint: 15, outPoint: 75 }, range: { start: 30, end: 80 } },
  { name: 'clip-local fades and animated opacity', clip: {
    startFrame: 10, durationFrames: 30, inPoint: 0, outPoint: 30, fadeInFrames: 10, fadeOutFrames: 10,
    opacityTrack: [{ frame: 10, value: 1 }, { frame: 20, value: .5 }, { frame: 39, value: 1 }],
  } },
  { name: 'gated anchor with position, scale and rotation', clip: motion },
  { name: 'gated genuinely short source', clip: motion, sourceKey: 'short', sourceDuration: 15 },
  { name: 'gated range starts before clip', clip: motion, range: { start: 10, end: 63 } },
  { name: 'gated multiply', clip: { ...motion, blendMode: 'multiply' }, blend: true },
  { name: 'ordinary multiply', clip: { startFrame: 12, durationFrames: 30, inPoint: 0, outPoint: 30, blendMode: 'multiply' }, blend: true },
  { name: 'multiply with actual EOF inside clip', clip: { ...motion, blendMode: 'multiply' }, sourceKey: 'short', sourceDuration: 15, blend: true },
];

function makeProject(spec: Case, clip: Case['clip'], total: number): Project {
  const project = createEmptyProject();
  const fps = spec.fps ?? 30;
  project.settings = { ...project.settings, width: SIZE, height: SIZE, fps };
  project.media = [{
    id: 'source', path: paths.get(spec.sourceKey ?? '30')!, filename: 'synthetic.mkv',
    type: 'video', duration: spec.sourceDuration ?? Math.round(4 * fps),
    width: SIZE, height: SIZE, fps: spec.sourceFps ?? fps, fileSize: 1, addedAt: new Date(0).toISOString(),
  }];
  const layer: Clip = {
    id: 'clip', assetId: 'source', trackId: 'v1', type: 'video',
    x: 0, y: 0, width: SIZE, height: SIZE, anchorX: 0, anchorY: 0,
    rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, volume: 1, muted: false,
    ...clip,
  };
  project.timeline.clips = [layer];
  if (spec.blend) {
    project.media.push({
      ...project.media[0]!, id: 'base', path: paths.get('gray')!, duration: 120, fps: 30,
    });
    project.timeline.tracks.push({
      id: 'v2', name: 'Video 2', type: 'video', order: 2, visible: true, locked: false, syncLocked: false,
    });
    layer.trackId = 'v2';
    project.timeline.clips.unshift({
      id: 'base', assetId: 'base', trackId: 'v1', type: 'video',
      startFrame: 0, durationFrames: total, inPoint: 0, outPoint: total,
      x: 0, y: 0, width: SIZE, height: SIZE, anchorX: 0, anchorY: 0,
      rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, volume: 1, muted: false,
    });
  }
  return project;
}

async function render(project: Project, total: number, range?: Case['range']) {
  const fps = project.settings.fps;
  const frames = range ? range.end - range.start : total;
  const args = buildFfmpegArgs(project, {
    outputPath: 'unused.mp4', format: 'mp4', quality: 'draft', ...(range ? { range } : {}),
  }, SIZE, SIZE, fps, total);
  const graph = args[args.indexOf('-filter_complex') + 1]!;
  // Consume the actual generated graph and stream map, with uncompressed
  // output to avoid comparing independent lossy H.264 encoder decisions.
  // Sources are real generated files; the clip/filter/timestamp path is
  // unchanged from normal delivery.
  const { stdout } = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-filter_complex_threads', '1',
    ...args.slice(0, args.indexOf('-c:v')),
    '-an', '-frames:v', String(frames), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-threads', '1', 'pipe:1',
  ], { encoding: 'buffer', timeout: PROCESS_TIMEOUT, maxBuffer: frames * FRAME_BYTES + 1024 * 1024 });
  expect(stdout.length).toBe(frames * FRAME_BYTES);
  return { pixels: stdout, graph };
}

function shiftedToZero(clip: Case['clip']): Case['clip'] {
  const offset = clip.startFrame;
  const zero: Case['clip'] = { ...clip, startFrame: 0 };
  for (const key of ['motionX', 'motionY', 'motionRot', 'motionScaleX', 'motionScaleY', 'opacityTrack'] as const) {
    const track = clip[key];
    if (track) zero[key] = track.map((point) => ({ ...point, frame: point.frame - offset }));
  }
  return zero;
}

function frame(pixels: Buffer, index: number): Buffer {
  return pixels.subarray(index * FRAME_BYTES, (index + 1) * FRAME_BYTES);
}

/** Small color conversion rounding is allowed, not an incorrect frame. */
function meanFrameError(actual: Buffer, expected: Buffer): number {
  expect(actual.length).toBe(FRAME_BYTES);
  expect(expected.length).toBe(FRAME_BYTES);
  let sum = 0;
  for (let i = 0; i < actual.length; i++) sum += Math.abs(actual[i]! - expected[i]!);
  return sum / actual.length;
}

async function cleanup() {
  if (!dir) return;
  // execFile settles after child pipes close; retry short-lived Windows
  // scanner/handle contention, but never remove anything outside our temp dir.
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  dir = '';
  directOrdinaryPixels = Buffer.alloc(0);
}

describe('footage placement on the output timeline (real ffmpeg)', { timeout: TEST_TIMEOUT }, () => {
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-video-placement-'));
    try {
      await source('30', 30, 4);
      await source('60', 60, 4);
      await source('29.97', 29.97, 4);
      await source('short', 30, .5);
      await source('gray', 30, 4, true);
      directOrdinaryPixels = await decodeOrdinaryReference();
    } catch (error) {
      // A failed fixture may leave a partial container. Clean it before
      // propagating the setup error, and retain both errors if cleanup fails.
      try {
        await cleanup();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Fixture setup and cleanup failed');
      }
      throw error;
    }
  }, SETUP_TIMEOUT);
  afterAll(cleanup, PROCESS_TIMEOUT);

  it.each(cases)('$name preserves every frame in the placed interval', async (spec) => {
    const { clip, range, blend } = spec;
    const total = Math.max(clip.startFrame + clip.durationFrames + 3, range?.end ?? 0);
    const actual = await render(makeProject(spec, clip, total), total, range);
    const zeroTotal = clip.durationFrames + 3;
    const zero = await render(makeProject(spec, shiftedToZero(clip), zeroTotal), zeroTotal);
    const offset = Math.max(0, clip.startFrame - (range?.start ?? 0));
    const trimOffset = Math.max(0, (range?.start ?? 0) - clip.startFrame);
    const count = Math.min(clip.durationFrames - trimOffset, (range?.end ?? total) - (range?.start ?? 0) - offset);
    for (let local = 0; local < count; local++) {
      expect(frame(actual.pixels, offset + local).equals(frame(zero.pixels, trimOffset + local)),
        'different pixels at output frame ' + (offset + local)).toBe(true);
    }
    if (spec.absoluteSource) {
      // The relative zero-placement comparison above could pass if both
      // renders began at the same wrong source frame. Check every frame
      // against the independently decoded real source ordinal as well.
      expect([offset, trimOffset, count]).toEqual([30, 0, 60]);
      for (let local = 0; local < count; local++) {
        const expected = frame(directOrdinaryPixels, local);
        const next = frame(directOrdinaryPixels, local + 1);
        const output = frame(actual.pixels, offset + local);
        const distance = meanFrameError(output, expected);
        // The clock-marked source genuinely differs between adjacent
        // frames. A slight RGB/chroma rounding difference cannot make the
        // wrong source ordinal look like a successful placement.
        expect(meanFrameError(expected, next), 'fixture source clock at ' + local).toBeGreaterThan(15);
        expect(distance, 'absolute source frame ' + local).toBeLessThanOrEqual(6);
        expect(meanFrameError(output, next) - distance, 'next-frame separation at ' + local).toBeGreaterThan(4);
      }
    }
    if (!blend) {
      for (let i = 0; i < offset; i++) expect(frame(actual.pixels, i).every(v => v < 3)).toBe(true);
      for (let i = offset + count; i < actual.pixels.length / FRAME_BYTES; i++) {
        expect(frame(actual.pixels, i).every(v => v < 3)).toBe(true);
      }
    }
    if (offset > 0) expect(actual.graph).toContain('setpts=PTS+' + offset + '[v' + (blend ? 1 : 0) + 'placed]');
    // Delays alone must not trigger explicit EOF clone padding. The actual
    // short nonblend source retains the prior hold/position behavior.
    expect(actual.graph.includes('tpad=stop_mode=clone')).toBe(spec.sourceKey === 'short' && !blend);
  });

  it('plays both uses of a shared input from their requested start', async () => {
    const spec: Case = { name: 'repeat', clip: { startFrame: 0, durationFrames: 10, inPoint: 0, outPoint: 10 } };
    const project = makeProject(spec, spec.clip, 35);
    project.timeline.clips.push({ ...project.timeline.clips[0]!, id: 'again', startFrame: 20 });
    const { pixels, graph } = await render(project, 35);
    expect(graph).toContain('[1:v]trim=');
    expect(graph).not.toContain('[2:v]trim=');
    for (let i = 0; i < 10; i++) expect(frame(pixels, i).equals(frame(pixels, 20 + i))).toBe(true);
    for (let i = 10; i < 20; i++) expect(frame(pixels, i).every(v => v < 3)).toBe(true);
    for (let i = 30; i < 35; i++) expect(frame(pixels, i).every(v => v < 3)).toBe(true);
  });
});
