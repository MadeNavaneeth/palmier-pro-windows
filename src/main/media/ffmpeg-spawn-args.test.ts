/**
 * Oversized filter graphs must reach FFmpeg via a supported file option:
 * Windows rejects spawned command lines over 32,767 characters before
 * the process starts. These tests pin the transport substitution and
 * the pass-through for ordinary commands.
 */

import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import {
  estimateFfmpegCommandLineLength,
  prepareFfmpegArgsForSpawn,
} from './ffmpeg-spawn-args';

const { probeExecFile } = vi.hoisted(() => ({
  probeExecFile: vi.fn(),
}));

vi.mock('child_process', () => ({ execFile: probeExecFile }));

type ProbeCallback = (error: Error | null, stdout: string, stderr: string) => void;

const legacyHelp = [
  '-filter_complex <graph_description> create a complex filtergraph',
  '-filter_complex_script <filename> deprecated',
].join('\n');

const modernHelp = [
  '-filter_complex <graph_description> create a complex filtergraph',
  '-filter_complex_threads number of threads',
  'Note: -filter_complex_script was removed.',
].join('\r\n');

beforeEach(() => {
  probeExecFile.mockReset();
  probeExecFile.mockImplementation(
    (_program, _args, _options, callback: ProbeCallback) => {
      callback(null, legacyHelp, '');
    },
  );
});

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
    const prepared = prepareFfmpegArgsForSpawn(args);
    expect(prepared).not.toBeInstanceOf(Promise);
    const result = await prepared;
    expect(result.args).toBe(args);
    expect(result.tempFile).toBeUndefined();
    expect(probeExecFile).not.toHaveBeenCalled();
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
    expect(probeExecFile).toHaveBeenCalledTimes(1);
    expect(probeExecFile).toHaveBeenCalledWith(
      'ffmpeg',
      ['-hide_banner', '-h', 'long'],
      {
        encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
        windowsHide: true, maxBuffer: 512 * 1024,
      },
      expect.any(Function),
    );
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
    expect(probeExecFile).not.toHaveBeenCalled();
  });

  it('uses modern option-file syntax when legacy script support is absent', async () => {
    probeExecFile.mockImplementationOnce(
      (_program, _args, _options, callback: ProbeCallback) => {
        callback(null, '', modernHelp);
      },
    );
    const graph = "[0:v]drawtext=text='FIRST\nSECOND'[o]";
    const args = ['-y', '-filter_complex', graph, '-map', '[o]'];
    const result = await prepareFfmpegArgsForSpawn(args, 0);
    expect(result.tempFile).toBeDefined();
    tempDirs.push(path.dirname(result.tempFile!));
    expect(result.args).toEqual(['-y', '-/filter_complex', result.tempFile!, '-map', '[o]']);
    expect(await fs.readFile(result.tempFile!, 'utf8')).toBe(graph);
  });

  it.each(['probe error', 'unknown help'] as const)(
    'cleans the script and retains original args on %s',
    async (failure) => {
      const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');
      probeExecFile.mockImplementationOnce(
        (_program, _args, _options, callback: ProbeCallback) => {
          if (failure === 'probe error') {
            callback(Object.assign(new Error('probe timed out'), { code: 'ETIMEDOUT' }), '', '');
          } else {
            callback(null, '-filter_complex_threads description', '');
          }
        },
      );
      const args = ['-y', '-filter_complex', '[0:v]null[o]', '-map', '[o]'];
      const result = await prepareFfmpegArgsForSpawn(args, 0);
      expect(result.args).toBe(args);
      expect(result.tempFile).toBeUndefined();
      const dirs = await Promise.all(mkdtempSpy.mock.results.map((entry) => entry.value));
      expect(dirs).toHaveLength(1);
      for (const dir of dirs) await expect(fs.stat(dir)).rejects.toThrow();
    },
  );

  it('passes oversized args without a filter graph through unchanged', async () => {
    const args = ['-y', '-metadata', 'x'.repeat(40000)];
    const prepared = prepareFfmpegArgsForSpawn(args);
    expect(prepared).not.toBeInstanceOf(Promise);
    const result = await prepared;
    expect(result.args).toBe(args);
    expect(result.tempFile).toBeUndefined();
    expect(probeExecFile).not.toHaveBeenCalled();
  });
});

