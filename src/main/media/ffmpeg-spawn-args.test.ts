/**
 * Oversized filter graphs must reach FFmpeg via `-filter_complex_script`:
 * Windows rejects spawned command lines over 32,767 characters before
 * the process starts. These tests pin the transport substitution and
 * the pass-through for ordinary commands.
 */

import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import {
  estimateFfmpegCommandLineLength,
  prepareFfmpegArgsForSpawn,
} from './ffmpeg-spawn-args';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('prepareFfmpegArgsForSpawn', () => {
  it('estimates joined command-line length with quoting allowance', () => {
    // 'ffmpeg' (6) + ' a' (1+1+2 with quotes) + ' bc' (1+2+2).
    expect(estimateFfmpegCommandLineLength(['a', 'bc'])).toBe(15);
  });

  it('passes undersized args through unchanged', async () => {
    const args = ['-y', '-filter_complex', '[0:v]null[o]', '-map', '[o]'];
    const result = await prepareFfmpegArgsForSpawn(args);
    expect(result.args).toBe(args);
    expect(result.tempFile).toBeUndefined();
  });

  it('substitutes a temp script file for an oversized filter graph', async () => {
    const graph = `[0:v]${'scale=1:1,'.repeat(4000)}null[o]`;
    const args = ['-y', '-filter_complex', graph, '-map', '[o]'];
    const result = await prepareFfmpegArgsForSpawn(args);
    expect(result.tempFile).toBeDefined();
    tempDirs.push(path.dirname(result.tempFile!));
    const index = result.args.indexOf('-filter_complex_script');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(result.args).not.toContain('-filter_complex');
    expect(result.args[index + 1]).toBe(result.tempFile);
    expect(await fs.readFile(result.tempFile!, 'utf8')).toBe(graph);
    // The substituted command line is back under the Windows cap.
    expect(estimateFfmpegCommandLineLength(result.args)).toBeLessThan(32767);
  });

  it('removes the temp dir when the script write fails', async () => {
    const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');
    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    const graph = `[0:v]${'scale=1:1,'.repeat(4000)}null[o]`;
    const args = ['-y', '-filter_complex', graph, '-map', '[o]'];
    const result = await prepareFfmpegArgsForSpawn(args);
    // Fallback is the original args, and the directory created before the
    // failed write is gone (ownership never transferred to the caller).
    expect(result.args).toBe(args);
    expect(result.tempFile).toBeUndefined();
    const dir = (await mkdtempSpy.mock.results[0]!.value) as string;
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it('passes oversized args without a filter graph through unchanged', async () => {
    const args = ['-y', '-metadata', 'x'.repeat(40000)];
    const result = await prepareFfmpegArgsForSpawn(args);
    expect(result.args).toBe(args);
    expect(result.tempFile).toBeUndefined();
  });
});

