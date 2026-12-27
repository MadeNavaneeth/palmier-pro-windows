/**
 * Import path classification (upstream issue #453).
 *
 * A dropped folder used to be rejected as "not a supported media file"
 * because it has no media extension, silently importing none of the media
 * inside. This module expands directories recursively — bounded, so a huge
 * or cyclic tree cannot hang the IPC handler — and reports every top-level
 * item it had to skip, and reports unsupported folder contents when no
 * importable media was found.
 */

import path from 'path';
import fs from 'fs/promises';
import { fileKindOf } from '../../shared/media/file-kind';

/** Folder recursion stops below this depth (matches the relink walk). */
export const IMPORT_MAX_DEPTH = 8;
/** Hard ceiling on supported files one import may probe (ffprobe per file). */
export const IMPORT_MAX_FILES = 500;
/** Keep only a few nested names, even for a large unsupported folder. */
const MAX_NESTED_UNSUPPORTED_NAMES = 3;

/** Structural subset of node Dirent / Stats the walker relies on. */
interface EntryInfo {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface ImportExpansionIo {
  stat(filePath: string): Promise<EntryInfo>;
  readdir(dirPath: string): Promise<Array<{ name: string } & EntryInfo>>;
}

const defaultIo: ImportExpansionIo = {
  // Top-level entries must be classified without following a link. `stat`
  // would turn a dropped junction into its target before the walker sees it.
  stat: (filePath) => fs.lstat(filePath),
  readdir: (dirPath) => fs.readdir(dirPath, { withFileTypes: true }),
};

export interface ExpandedImportPaths {
  /** Supported media files ready for ffprobe probing, in stable order. */
  files: string[];
  /**
   * One readable reason per skipped *top-level* item, plus one notice each
   * for unreadable folders, depth and file-count truncation. Unsupported
   * files found *inside* dropped folders are reported only when the
   * selection contains no supported media. Camera sidecars should stay
   * quiet when a selection has media to probe (upstream #453/#454).
   */
  errors: string[];
}

interface WalkState {
  files: string[];
  errors: string[];
  truncatedByCount: boolean;
  truncatedByDepth: boolean;
  nestedUnsupportedCount: number;
  nestedUnsupportedNames: string[];
}

/**
 * Resolve raw drop/dialog paths into probrable media files. Top-level
 * unsupported items keep the existing refusal message; folders expand.
 * Explicitly picked files are admitted even after a folder hit the count
 * ceiling — the cap bounds expansion work, not the user's own selection.
 */
export async function expandImportPaths(
  filePaths: string[],
  io: ImportExpansionIo = defaultIo,
): Promise<ExpandedImportPaths> {
  const state: WalkState = {
    files: [], errors: [], truncatedByCount: false, truncatedByDepth: false,
    nestedUnsupportedCount: 0, nestedUnsupportedNames: [],
  };

  for (const filePath of [...new Set(filePaths)]) {
    let info: EntryInfo | null = null;
    try {
      info = await io.stat(filePath);
    } catch {
      info = null;
    }

    if (info === null) {
      // lstat failed. Do not silently lose a selected media file or send an
      // unclassified path to the probe (which could follow a link).
      if (fileKindOf(filePath)) {
        state.errors.push(`Could not access file ${path.basename(filePath)}`);
      } else {
        state.errors.push(`${path.basename(filePath)} is not a supported media file`);
      }
    } else if (info.isSymbolicLink()) {
      state.errors.push(`${path.basename(filePath)} is a symbolic link or junction and was skipped`);
    } else if (info.isDirectory()) {
      await walkFolder(filePath, 0, io, state);
    } else if (info.isFile() && fileKindOf(filePath)) {
      state.files.push(filePath);
    } else {
      state.errors.push(`${path.basename(filePath)} is not a supported media file`);
    }
  }

  if (state.truncatedByCount) {
    state.errors.push(`Folder import stopped after ${IMPORT_MAX_FILES} files`);
  }
  if (state.truncatedByDepth) {
    state.errors.push(`Skipped folders deeper than ${IMPORT_MAX_DEPTH} levels`);
  }

  // The public #454 scanner reports nested unsupported items only when
  // no supported media was discovered. Keep the count exact and the
  // examples bounded so a large sidecar-only folder cannot flood the UI.
  if (state.files.length === 0 && state.nestedUnsupportedCount > 0) {
    if (state.nestedUnsupportedCount === 1) {
      state.errors.push(`${state.nestedUnsupportedNames[0]} is not a supported media file`);
    } else {
      const remaining = state.nestedUnsupportedCount - state.nestedUnsupportedNames.length;
      const examples = state.nestedUnsupportedNames.join(', ');
      state.errors.push(
        `${state.nestedUnsupportedCount} files in dropped folders are not supported media files (${examples}${remaining > 0 ? `, +${remaining} more` : ''})`,
      );
    }
  }

  return { files: state.files, errors: state.errors };
}

async function walkFolder(
  dirPath: string,
  depth: number,
  io: ImportExpansionIo,
  state: WalkState,
): Promise<void> {
  let entries;
  try {
    entries = await io.readdir(dirPath);
  } catch {
    state.errors.push(`Could not read folder ${path.basename(dirPath)}`);
    return;
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    // Never follow links: a junction cycle must terminate via this rule
    // rather than by burning the depth budget invisibly.
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (depth + 1 > IMPORT_MAX_DEPTH) {
        state.truncatedByDepth = true;
        continue;
      }
      await walkFolder(full, depth + 1, io, state);
    } else if (entry.isFile()) {
      if (!fileKindOf(full)) {
        state.nestedUnsupportedCount += 1;
        if (state.nestedUnsupportedNames.length < MAX_NESTED_UNSUPPORTED_NAMES) {
          state.nestedUnsupportedNames.push(entry.name);
        }
        continue;
      }
      if (state.files.length >= IMPORT_MAX_FILES) {
        state.truncatedByCount = true;
        return;
      }
      state.files.push(full);
    }
  }
}
