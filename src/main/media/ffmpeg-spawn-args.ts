/**
 * Spawn transport for oversized FFmpeg filter graphs.
 *
 * Windows caps a spawned command line at 32,767 characters
 * (CreateProcessW). Export graphs with many animated corners grow
 * past that before FFmpeg ever starts, so over a conservative
 * threshold the `-filter_complex` graph is written to a temp file
 * and passed using the installed FFmpeg's file option instead. The graph string
 * itself is untouched — this only changes how it reaches the
 * process. The exporter owns cleanup of the returned temp file.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

/** Conservative joined-command-line budget, under the 32,767 Windows cap. */
export const FFMPEG_COMMAND_LINE_LIMIT = 30000;

type FilterScriptOption = '-filter_complex_script' | '-/filter_complex';

const FILTER_SCRIPT_PROBE_TIMEOUT_MS = 10_000;

/**
 * FFmpeg 6–8 advertise the legacy script option. FFmpeg 9 removes it
 * and accepts the generic option-file syntax instead.
 *
 * Probe the actual PATH-provided executable only for an oversized graph.
 * Do not cache its capabilities: the executable can change between exports.
 */
async function filterScriptOption(): Promise<FilterScriptOption> {
  const { execFile } = await import('child_process');

  const help = await new Promise<string>((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-hide_banner', '-h', 'long'],
      {
        encoding: 'utf8',
        timeout: FILTER_SCRIPT_PROBE_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 512 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve(`${stdout}\n${stderr}`);
      },
    );
  });

  // Require a genuine filter-complex option in the help before choosing
  // either syntax; tolerate both LF and Windows CRLF.
  if (!/^[ \t]*-filter_complex(?:[ \t\r]|$)/m.test(help)) {
    throw new Error('Could not determine FFmpeg filter-script support.');
  }

  return /^[ \t]*-filter_complex_script(?:[ \t\r]|$)/m.test(help)
    ? '-filter_complex_script'
    : '-/filter_complex';
}

/**
 * Estimated joined command-line length for `ffmpeg <args>`: program
 * name plus each argument with a space separator and a two-character
 * quoting allowance (Node quotes arguments that need it on Windows).
 */
export function estimateFfmpegCommandLineLength(args: readonly string[], program = 'ffmpeg'): number {
  let length = program.length;
  for (const arg of args) length += 1 + arg.length + 2;
  return length;
}

export interface PreparedFfmpegArgs {
  args: string[];
  /** Temp script file to delete after the spawn settles, when set. */
  tempFile?: string;
}

/**
 * Returns spawn-ready args, substituting a supported file option for an
 * over-budget `-filter_complex` pair. Undersized commands (and commands
 * without a filter graph) pass through unchanged, by reference, and
 * SYNCHRONOUSLY: the exporter spawns in the same tick it is called, and
 * its cancel path depends on the process existing immediately. Only
 * the temp-file write and capability probe (over-budget case) are async. A preparation failure
 * falls back to the original args rather than failing an export that
 * might still fit.
 */
export function prepareFfmpegArgsForSpawn(
  args: string[],
  limit: number = FFMPEG_COMMAND_LINE_LIMIT,
): PreparedFfmpegArgs | Promise<PreparedFfmpegArgs> {
  if (estimateFfmpegCommandLineLength(args) <= limit) return { args };
  const index = args.indexOf('-filter_complex');
  if (index < 0 || index + 1 >= args.length) return { args };
  const graph = args[index + 1]!;
  return (async (): Promise<PreparedFfmpegArgs> => {
    let dir: string | undefined;
    try {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-filter-'));
      const tempFile = path.join(dir, 'filter_complex.txt');
      await fs.writeFile(tempFile, graph, 'utf8');
      const option = await filterScriptOption();
      const next = [...args];
      next[index] = option;
      next[index + 1] = tempFile;
      return { args: next, tempFile };
    } catch {
      // Ownership only transfers on success: if preparation failed the
      // caller never learns the temp path, so remove the directory
      // (and any partial file) here before falling back.
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      return { args };
    }
  })();
}

