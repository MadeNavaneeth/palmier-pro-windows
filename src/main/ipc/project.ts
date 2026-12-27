/**
 * IPC handlers for project file operations.
 * .vproj files are JSON with a defined schema (see shared/types/project.ts).
 *
 * Which file a session holds is not kept here but in `../session-project-path`,
 * which every side of the boundary records into — this module's two file
 * operations, the renderer's own report of its store, and the agent's
 * document switches. This file is the IPC surface over that record.
 */

import { ipcMain, dialog, BrowserWindow } from 'electron';
import path from 'path';
import type { ProjectSaveWitness } from '../../shared/types/project';
import { writeProjectFile, pruneAbandonedWriteTemps } from '../services/project-writer';
import { loadRecentProjects, recordRecentProject } from '../services/recent-projects';
import { prepareProjectOpen, discardPreparedProjectOpen } from '../services/project-open';
import {
  NO_SESSION_ERROR,
  getSessionForSender,
} from '../sessions';
import {
  isSessionFilePath,
  hasSessionProjectPath,
  sessionProjectPathOf,
  settleSessionProjectSaveReceipt,
  consumeSessionProjectPathAnnouncement,
  recordSessionProjectPath,
  sessionPathRevisionOf,
  beginSessionProjectSave,
  completeSessionProjectSave,
  endSessionProjectSave,
} from '../session-project-path';

const VPROJ_EXTENSION = '.vproj';
const VPROJ_FILTER = { name: 'Palmier Project', extensions: ['vproj'] };

function isProjectSaveWitness(value:unknown):value is ProjectSaveWitness {
 if(typeof value!=='object'||value===null||Array.isArray(value))return false;
 const witness=value as {documentEpoch?:unknown;sessionPathReceipt?:unknown};
 const valid=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
 return valid(witness.documentEpoch)&&valid(witness.sessionPathReceipt);
}

export function registerProjectHandlers(): void {
  // ─── Save Project ────────────────────────────────────────────────────────────

  ipcMain.handle('project:save', async (event, projectJson: string, filePath?: string, witness?: unknown) => {
    // Count the whole explicit save, including the Save As dialog, so a
    // recovery captured during it can survive an older file's later mtime.
    if (witness!==undefined && witness!==null && !isProjectSaveWitness(witness)) {
      return {success:false,error:'Invalid project save witness.'};
    }
    const token=beginSessionProjectSave(event?.sender,witness);
    try {
      let targetPath = filePath;

      if (!targetPath) {
        const win = BrowserWindow.getFocusedWindow();
        const result = await dialog.showSaveDialog(win!, {
          title: 'Save Project',
          defaultPath: `Untitled${VPROJ_EXTENSION}`,
          filters: [VPROJ_FILTER],
        });
        if (result.canceled || !result.filePath) return { success: false, path: null };
        targetPath = result.filePath;
      }

      // Ensure extension. Case-insensitively: a Windows volume folds case, so a
      // user who chose CUT.VPROJ means the file we would call CUT.vproj, and a
      // case-sensitive test appended a second one beside it.
      if (!targetPath.toLowerCase().endsWith(VPROJ_EXTENSION)) {
        targetPath += VPROJ_EXTENSION;
      }

      // Refuse a payload that is not a project document before touching the file.
      // The write itself is atomic, so the previous project survives any failure,
      // but there is no reason to stage bytes we already know are unusable.
      if (typeof projectJson !== 'string' || !isParsableProject(projectJson)) {
        return { success: false, error: 'Refusing to save: project payload is not valid project JSON.' };
      }

      try {
        // Serialized + atomic: overlapping saves and autosaves for the same file
        // queue instead of racing, and a failed write leaves the last good
        // project on disk (upstream #337 / #403 / #422).
        await writeProjectFile(targetPath, projectJson);
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }

      // A hard kill during a previous save left a full-size staging file beside
      // this project, and nothing ever removed it. This is the only directory the
      // save path is about, so it is swept here rather than by a cleaner that
      // would have to walk wherever a project happens to live. The recovery
      // pipeline cannot cover it: it only ever visits its own directory. After the
      // write, so the sweep never adds a directory read to the failure path, and
      // best effort, so pruning can never turn a saved project into a failed save.
      await pruneAbandonedWriteTemps(path.dirname(targetPath));

      // File success is independent of whether this document is still active.
      const revision = completeSessionProjectSave(event?.sender, token, targetPath);
      // And it is a project this app has genuinely saved, which is what the
      // recent list and the launch sweep that depends on it are built from.
      recordRecentProject(targetPath);

      return {
        success: true, path: targetPath,
        ...(token ? revision === null ? { sessionPathSuperseded: true } : { sessionPathReceipt: revision } : {}),
      };
    } finally {
      endSessionProjectSave(token);
    }
  });

  // ─── Open Project ────────────────────────────────────────────────────────────

  ipcMain.handle('project:open', (event, baseline: unknown) => prepareProjectOpen(event?.sender, async () => {
    const win = BrowserWindow.getFocusedWindow();
    const result = await dialog.showOpenDialog(win!, {
      title: 'Open Project',
      filters: [VPROJ_FILTER],
      properties: ['openFile'],
    });
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  }, baseline));

  ipcMain.handle('project:discard-open', (event, token: unknown) =>
    discardPreparedProjectOpen(event?.sender, token));

  // ─── Session Project Path ───────────────────────────────────────────────────
  // The renderer owns the path in its project store and every transition to a
  // new one lands there, but main sees only the two above: `createNew` writes
  // no file and reaches no main-owned channel, and a recovery restore is a pure
  // renderer-side load. So the mirror reports the store's value when it changes,
  // and this is the record a reloaded window pulls back with the project. The
  // sender's session is the isolation boundary, exactly as for every other
  // handler: one window can never name another session's document.
  ipcMain.handle('project:set-session-path', (event, filePath: unknown, options?: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    if (filePath !== null && !isSessionFilePath(filePath)) return { success: false, error: 'Invalid project file path.' };
    const invalid = { success: false, error: 'Invalid project path report.' };
    const superseded = { success: false, error: 'Project path report was superseded.' };
    let documentSwitch = false;
    let expectedRevision: number | undefined;
    let saveReceipt: 'confirm' | 'repair' | undefined;
    if (options !== undefined) {
      if (typeof options !== 'object' || options === null || Array.isArray(options)) return invalid;
      const report = options as { documentSwitch?: unknown; expectedRevision?: unknown; saveReceipt?: unknown };
      if (report.documentSwitch !== undefined && report.documentSwitch !== true) return invalid;
      if (report.expectedRevision !== undefined
        && (typeof report.expectedRevision !== 'number'
          || !Number.isSafeInteger(report.expectedRevision) || report.expectedRevision < 0)) return invalid;
      if (report.saveReceipt !== undefined && report.saveReceipt !== 'confirm' && report.saveReceipt !== 'repair') return invalid;
      documentSwitch = report.documentSwitch === true;
      expectedRevision = report.expectedRevision as number | undefined;
      saveReceipt = report.saveReceipt as 'confirm' | 'repair' | undefined;
      if ((documentSwitch && expectedRevision !== undefined)
        || (saveReceipt !== undefined && (expectedRevision === undefined || documentSwitch))) return invalid;
    }
    if (saveReceipt !== undefined) {
      const revision = settleSessionProjectSaveReceipt(session, event.sender, filePath, expectedRevision!, saveReceipt);
      return revision === null ? superseded : { success: true, filePath, sessionPathReceipt: revision };
    }
    if (expectedRevision !== undefined) {
      // A received path announcement may only be acknowledged, never used
      // to write or confirm a proposed Save As (including by another window).
      if (expectedRevision !== sessionPathRevisionOf(session) || !hasSessionProjectPath(session)
        || sessionProjectPathOf(session) !== filePath) return superseded;
      consumeSessionProjectPathAnnouncement(session, filePath);
    } else if (documentSwitch) recordSessionProjectPath(session, filePath);
    else consumeSessionProjectPathAnnouncement(session, filePath);
    return { success: true, filePath, sessionPathReceipt: sessionPathRevisionOf(session) };
  });

  // ─── Recent Projects ─────────────────────────────────────────────────────────
  // Recorded by the two file-I/O handlers above, not by anything the renderer
  // reports, and persisted by `recent-projects.ts`. A bare path list because no
  // consumer exists yet: the preload exposes `getRecent` but no renderer calls
  // it, so nothing constrains the shape and there is nothing to pre-shape for.
  ipcMain.handle('project:get-recent', async () => loadRecentProjects());
}

/** A project document must at minimum parse as a JSON object. */
function isParsableProject(projectJson: string): boolean {
  try {
    const parsed = JSON.parse(projectJson);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}
