/**
 * Spawn transport for oversized FFmpeg filter graphs.
 *
 * Windows caps a spawned command line at 32,767 characters
 * (CreateProcessW). Export graphs with many animated corners grow
 * past that before FFmpeg ever starts, so over a conservative
 * threshold the `-filter_complex` graph is written to a temp file
 * and passed as `-filter_complex_script` instead. The graph string
 * itself is untouched — this only changes how it reaches the
 * process. The exporter owns cleanup of the returned temp file.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

/** Conservative joined-command-line budget, under the 32,767 Windows cap. */
export const FFMPEG_COMMAND_LINE_LIMIT = 30000;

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
 * Returns spawn-ready args, substituting `-filter_complex_script` for an
 * over-budget `-filter_complex` pair. Undersized commands (and commands
 * without a filter graph) pass through unchanged, by reference, and
 * SYNCHRONOUSLY: the exporter spawns in the same tick it is called, and
 * its cancel path depends on the process existing immediately. Only
 * the temp-file write (over-budget case) is async. A write failure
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
      const next = [...args];
      next[index] = '-filter_complex_script';
      next[index + 1] = tempFile;
      return { args: next, tempFile };
    } catch {
      // Ownership only transfers on success: if the write failed the
      // caller never learns the temp path, so remove the directory
      // (and any partial file) here before falling back.
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      return { args };
    }
  })();
}

