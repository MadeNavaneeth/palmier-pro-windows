import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import { buildFfmpegArgs, type ExportArgOptions } from './export-args';

const exec = promisify(execFile);
const W = 160;
const H = 96;
const FPS = 30;
const RATE = 48_000;
const CHILD_TIMEOUT = 30_000;
const child = { timeout: CHILD_TIMEOUT, killSignal: 'SIGKILL' as const, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
const ff = ['-nostdin', '-hide_banner', '-loglevel', 'error'];

function editor() {
  const project = createEmptyProject();
  Object.assign(project.settings, { width: W, height: H, fps: FPS });
  return new EditorController(project);
}
function addFootage(e: EditorController, source = 'footage.mp4', trackId = 'v1', id = 'v') {
  e.addMedia({ id, path: source, filename: id, type: 'video', duration: FPS, fps: FPS, width: W, height: H, fileSize: 1, addedAt: new Date().toISOString() });
  expect(e.addClip({ assetId: id, trackId, startFrame: 0, durationFrames: FPS })).toBeTruthy();
}
function addTone(e: EditorController, source = 'tone.wav', startFrame = 0) {
  e.addMedia({ id: 'a', path: source, filename: 'tone.wav', type: 'audio', duration: FPS, fps: FPS, fileSize: 1, addedAt: new Date().toISOString() });
  const id = e.addClip({ assetId: 'a', trackId: 'a1', startFrame, durationFrames: FPS });
  expect(id).toBeTruthy();
  return id;
}
function addTitle(e: EditorController, trackId = e.addTrack('video', 'Title')) {
  const id = e.addTitleClip({ trackId, startFrame: 0, durationFrames: FPS, text: 'Card' });
  expect(id).toBeTruthy();
  expect(e.getClips().find(c => c.id === id)?.assetId).toBe('__title__');
  return id;
}
function addShape(e: EditorController) {
  const id = e.addShapeClip({ trackId: e.addTrack('video', 'Shape'), startFrame: 0, durationFrames: FPS, x: 48, y: 24, width: 64, height: 48, shapeKind: 'rect', fillColor: '#ff0000ff', strokeWidth: 0 });
  expect(id).toBeTruthy();
  expect(e.getClips().find(c => c.id === id)?.assetId).toBe('__shape__');
  return id;
}
function args(e: EditorController, options: Partial<ExportArgOptions> = {}) {
  return buildFfmpegArgs(e.getProject(), { outputPath: 'out.mp4', format: 'mp4', quality: 'draft', ...options }, W, H, FPS, FPS);
}
function graph(a: string[]) {
  const i = a.indexOf('-filter_complex');
  return i < 0 ? '' : a[i + 1]!;
}
function maps(a: string[]) { return a.filter((_, i) => a[i - 1] === '-map'); }

it('produces the footage output before passing it to an upper title', () => {
  const e = editor(); addFootage(e); addTitle(e);
  const a = args(e);
  expect(graph(a).split(';').filter(node => node.endsWith('[vout]'))).toHaveLength(1);
  expect(graph(a)).toContain('[vout]drawtext=');
  expect(maps(a)).toEqual(['[vt0]']);
});
it('keeps ordinary footage routing and skips absent media without dangling final labels', () => {
  const e = editor(); addFootage(e);
  const ordinary = args(e);
  const missingTrack = e.addTrack('video', 'Missing');
  expect(e.addClip({ assetId: 'missing', type: 'video', trackId: missingTrack, startFrame: 0, durationFrames: FPS })).toBeTruthy();
  expect(args(e)).toEqual(ordinary);
  expect(maps(ordinary)).toEqual(['[vout]']);
});
it('keeps overlay indexes stable with an asset-less title between footage clips', () => {
  const e = editor(); addFootage(e); addTitle(e);
  addFootage(e, 'second.mp4', e.addTrack('video', 'Additional footage'), 'v2');
  const a = args(e);
  expect(graph(a)).toContain('[v0out][v2scaled]overlay=');
  expect(graph(a).split(';').filter(node => node.endsWith('[vout]'))).toHaveLength(1);
  expect(graph(a)).toContain('[vout]drawtext=');
  expect(maps(a)).toEqual(['[vt0]']);
});
it('maps raw canvas as an input stream, not a graph output, for empty, muted, and gap ranges', () => {
  const empty = editor(); expect(maps(args(empty))).toEqual(['0:v']);
  const muted = editor(); const id = addTone(muted);
  muted.applyClipProperties([id], 'Mute', c => { c.muted = true; return true; });
  expect(graph(args(muted))).toBe(''); expect(maps(args(muted))).toEqual(['0:v']);
  const gap = editor(); addTone(gap, 'tone.wav', 2 * FPS);
  const a = args(gap, { range: { start: 0, end: FPS } });
  expect(graph(a)).toBe(''); expect(maps(a)).toEqual(['0:v']);
});
it('distinguishes raw SDR canvas, HDR graph output, titles, and audio-only files', () => {
  const e = editor(); addTone(e);
  const a = args(e); expect(maps(a)).toEqual(['0:v', '[a0]']);
  const hdr = args(e, { hdr: 'hlg' });
  expect(graph(hdr)).toContain('[0:v]zscale=');
  expect(graph(hdr)).toMatch(/\[vhdr\]$/);
  expect(maps(hdr)).toEqual(['[vhdr]', '[a0]']);
  addTitle(e);
  const title = args(e);
  expect(graph(title)).toContain('[0:v]drawtext=');
  expect(maps(title)).toEqual(['[vt0]', '[a0]']);
  const audio = args(e, { outputPath: 'out.m4a', format: 'audio' });
  expect(maps(audio)).toEqual(['[a0]']);
  expect(graph(audio)).toContain('[0:a]atrim=');
  expect(graph(audio)).not.toContain('drawtext');
});

// Real one-second mono PCM fixture without an extra encoder/startup.
function wav() {
  const b = Buffer.alloc(44 + RATE * 2);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36);
  b.writeUInt32LE(RATE * 2, 40);
  for (let i = 0; i < RATE; i++) b.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 1000 * i / RATE)), 44 + 2 * i);
  return b;
}
async function render(a: string[]) { await exec('ffmpeg', [...ff, '-filter_complex_threads', '1', ...a], child); }
async function frames(output: string) {
  const { stdout } = await exec('ffmpeg', [...ff, '-i', output, '-map', '0:v', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { ...child, encoding: 'buffer' });
  expect(stdout.length).toBe(W * H * 3 * FPS);
  return stdout;
}
function pixel(rgb: Buffer, x: number, y: number, frame = 0) {
  const i = ((frame * H + y) * W + x) * 3;
  return [rgb[i]!, rgb[i + 1]!, rgb[i + 2]!];
}
function blue(p: number[]) { expect(p[0]).toBeLessThan(45); expect(p[1]).toBeLessThan(45); expect(p[2]).toBeGreaterThan(150); }
function red(p: number[]) { expect(p[0]).toBeGreaterThan(150); expect(p[1]).toBeLessThan(45); expect(p[2]).toBeLessThan(45); }

describe('real export routing', () => {
  let dir = '';
  let footage = '';
  let tone = '';
  let shape = '';
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-export-routing-'));
    footage = path.join(dir, 'blue.mp4'); tone = path.join(dir, 'tone.wav'); shape = path.join(dir, 'red.png');
    await fs.writeFile(tone, wav());
    await exec('ffmpeg', [...ff, '-y', '-f', 'lavfi', '-i', `color=c=blue:s=${W}x${H}:r=${FPS}:d=1`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', footage], child);
    await exec('ffmpeg', [...ff, '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:d=1', '-frames:v', '1', '-threads', '1', shape], child);
  }, 2 * CHILD_TIMEOUT + 5_000);
  afterAll(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); });

  it('retains blue footage underneath a baked upper shape at the start and end', async () => {
    const e = editor(); addFootage(e, footage); const id = addShape(e);
    const outputPath = path.join(dir, 'shape.mp4');
    await render(args(e, { outputPath, bakedTitles: [{ clipId: id, path: shape }] }));
    const rgb = await frames(outputPath);
    for (const f of [0, FPS - 1]) {
      blue(pixel(rgb, 8, 8, f)); red(pixel(rgb, W / 2, H / 2, f));
    }
  }, 2 * CHILD_TIMEOUT + 5_000);

  it('exports audible audio with the black canvas to a video container', async () => {
    const e = editor(); addTone(e, tone);
    // Opus avoids unrelated stock FFmpeg 9.1 AAC-encoder hangs.
    const outputPath = path.join(dir, 'audio.webm');
    await render(args(e, { outputPath, format: 'webm' }));
    const rgb = await frames(outputPath);
    expect(rgb.every(v => v < 12)).toBe(true);
    const { stdout: pcm } = await exec('ffmpeg', [...ff, '-i', outputPath, '-map', '0:a', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], { ...child, encoding: 'buffer' });
    const samples = pcm.length / 2;
    expect(samples).toBeGreaterThan(RATE - 960);
    expect(samples).toBeLessThan(RATE + 960);
    let sum = 0;
    for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
    expect(Math.sqrt(sum / samples)).toBeGreaterThan(1000);
  }, 3 * CHILD_TIMEOUT + 5_000);

  it('renders a black canvas for an empty export range without a filter graph', async () => {
    const e = editor(); addTone(e, tone, 2 * FPS);
    const outputPath = path.join(dir, 'gap.mp4');
    await render(args(e, { outputPath, range: { start: 0, end: FPS } }));
    const rgb = await frames(outputPath);
    expect(rgb.every(v => v < 12)).toBe(true);
  }, 2 * CHILD_TIMEOUT + 5_000);
});
