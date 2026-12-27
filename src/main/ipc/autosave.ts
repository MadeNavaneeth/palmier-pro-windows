/**
 * Autosave + crash recovery, per session (#137 Slice 1).
 *
 * The renderer debounces edits and pushes a snapshot here. Each main window
 * writes its own atomic recovery file, so two live sessions never clobber one
 * another. On startup the renderer asks this module to discover an orphaned
 * file: the current session UUID is not useful after a process restart, but
 * the file name still is a safe, enumerable identity.
 *
 * A recovery check is deliberately conservative. Only regular files with a
 * charset-guarded session name are considered, snapshots are schema-checked
 * before they cross the IPC boundary, and files belonging to any live session
 * in this process are neither offered nor pruned. The newest valid orphan is
 * returned for one explicit Restore/Discard decision. A bounded number of
 * other valid orphans is retained for later launches; invalid, proven
 * redundant, and overflow files are removed.
 *
 * The same pass also collects the recovery directory's abandoned atomic-write
 * staging files. They match no recovery name and hold no validated snapshot, so
 * nothing else would ever surface or remove them, and a hard kill between the
 * writer's `open` and `rename` can leave up to `MAX_RECOVERY_FILE_BYTES` behind
 * on every crash.
 *
 * The atomic + serialized write contract itself lives in
 * `main/services/project-writer.ts`, shared with explicit project saves.
 */

import { ipcMain, app } from 'electron';
import path from 'path';
import fs from 'fs/promises';
import type { Stats } from 'fs';
import { createHash } from 'crypto';
import {
  PROCESS_START_MS,
  isAtomicWriteTempName,
  enqueueWrite,
  pendingWriteCount,
  writeProjectFile,
} from '../services/project-writer';
import {
  NO_SESSION_ERROR,
  getSessionForSender,
  listSessions,
  type Session,
} from '../sessions';
import { hasPendingSessionProjectSave } from '../session-project-path';
import { sameProjectExceptPlayhead } from '../../shared/editor/controller';
import { isUsableProjectSnapshot } from '../../shared/project/usable-snapshot';
import type { Project } from '../../shared/types/project';

export interface RecoverySnapshot {
  savedAt: string; // ISO timestamp
  projectFilePath: string | null; // the .vproj this snapshot belongs to (if any)
  projectName: string;
  data: string; // serialized project JSON
  /** An older explicit save may finish after this snapshot was captured. */
  racingExplicitSave?: boolean;
}

export interface RecoveryCandidate {
  /** The session id encoded in the recovery filename. */
  recoveryId: string;
  snapshot: RecoverySnapshot;
}

export interface RecoveryDiscovery {
  /** Newest valid orphan, or null when there is nothing to offer. */
  candidate: RecoveryCandidate | null;
  /** Valid orphans retained after the bounded pruning pass. */
  retained: RecoveryCandidate[];
}

/** Keep enough distinct crashes recoverable without allowing unbounded growth. */
export const MAX_ORPHAN_RECOVERY_FILES = 10;

/** Recovery documents are project metadata, not media payloads. */
const MAX_RECOVERY_FILE_BYTES = 128 * 1024 * 1024;
// Redundant-snapshot proof is optional; don't allocate another huge project
// at startup just to remove a recovery that could safely be offered instead.
const MAX_SAVED_COMPARISON_BYTES = 16 * 1024 * 1024;
const MAX_RECOVERY_NAME_LENGTH = 512;
const MAX_RECOVERY_PATH_LENGTH = 4096;
const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
const RECOVERY_FILE_RE = /^([A-Za-z0-9_-]+)\.json$/;

// A hard history failure may hold work absent from the live main mirror.
// This separate recovery identity is scoped to a real session/window, not
// a renderer-supplied path. The random controller token is bounded before
// hashing. A fresh controller uses a new token; ordinary autosaves use none.
const CHECKPOINT_TOKEN_RE = /^[A-Za-z0-9_-]{21}$/;
const CHECKPOINT_ID_RE = /^preserved-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([1-9][0-9]*)-([0-9a-f]{64})$/i;
const checkpointSlots = new WeakMap<Session, Map<number, Set<string>>>();

function checkpointPrefix(sessionId: string, senderId: number): string {
  return `preserved-${sessionId}-${senderId}-`;
}
function checkpointId(session: Session, senderId: number, token: string): string {
  return checkpointPrefix(session.id, senderId) + createHash('sha256').update(token).digest('hex');
}
function checkpointOwner(recoveryId: string): { sessionId: string; senderId: number } | undefined {
  const match = CHECKPOINT_ID_RE.exec(recoveryId);
  if (!match) return;
  const senderId = Number(match[2]);
  if (!Number.isSafeInteger(senderId)) return;
  return { sessionId: match[1]!.toLowerCase(), senderId };
}
function reserveCheckpoint(session: Session, senderId: number, recoveryId: string): boolean {
  let windows = checkpointSlots.get(session);
  if (!windows) checkpointSlots.set(session, windows = new Map());
  let slots = windows.get(senderId);
  if (!slots) windows.set(senderId, slots = new Set());
  if (!slots.has(recoveryId) && slots.size >= MAX_ORPHAN_RECOVERY_FILES) return false;
  slots.add(recoveryId);
  return true;
}

// Clear and autosave must be ordered per session. Without this small queue,
// a clean-save clear can finish after a later autosave request and delete the
// newer snapshot. It also keeps a clear from racing the writer that precedes
// it, while allowing different sessions to proceed independently.
const recoveryOperations = new Map<string, Promise<void>>();

function recoveryIdKey(recoveryId: string): string {
  // Windows paths are case-insensitive, so an uppercase spelling of a live
  // UUID must not bypass the protection or create a second operation queue.
  return process.platform === 'win32' ? recoveryId.toLowerCase() : recoveryId;
}

function enqueueRecoveryOperation<T>(
  recoveryId: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = recoveryIdKey(recoveryId);
  const previous = recoveryOperations.get(key) ?? Promise.resolve();
  const result = previous.then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  recoveryOperations.set(key, tail);
  void tail.then(() => {
    if (recoveryOperations.get(key) === tail) recoveryOperations.delete(key);
  });
  return result;
}

function recoveryDir(): string {
  return path.join(app.getPath('userData'), 'recovery');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Basic project-shape check used before a user-writable recovery document is
 * returned to the renderer. Full migrations and domain narrowing still happen
 * through EditorController.deserialize in the recovery hook.
 */
function isProjectDocument(value: unknown): boolean {
  if (!isRecord(value) || typeof value.name !== 'string') return false;
  const timeline = value.timeline;
  return isRecord(value.settings)
    && Array.isArray(value.media)
    && isRecord(timeline)
    && Array.isArray(timeline.tracks)
    && Array.isArray(timeline.clips);
}

/** Whether a string is safe to use as a recovery filename identity. */
export function isRecoverySessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

/**
 * Pure path rule: one recovery file per session id.
 *
 * The id is minted in this process (crypto.randomUUID), never taken from the
 * renderer — the charset is still narrowed so even a hand-corrupted id can
 * never steer the path out of the recovery directory.
 */
export function recoveryFileForSession(dir: string, sessionId: string): string {
  if (!isRecoverySessionId(sessionId)) {
    throw new Error('Invalid session id for recovery path.');
  }
  return path.join(dir, `${sessionId}.json`);
}

/**
 * Extract a session id from a directory entry. Invalid names are ignored by
 * discovery rather than being turned into paths.
 */
export function recoverySessionIdFromFileName(fileName: string): string | null {
  const match = RECOVERY_FILE_RE.exec(fileName);
  return match?.[1] ?? null;
}

/** Parse and narrow one recovery document. Invalid JSON is never fatal. */
export function parseRecoverySnapshot(raw: string): RecoverySnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(value)) return null;
  if (typeof value.savedAt !== 'string' || !Number.isFinite(Date.parse(value.savedAt))) {
    return null;
  }
  if (
    typeof value.projectName !== 'string'
    || value.projectName.length > MAX_RECOVERY_NAME_LENGTH
  ) {
    return null;
  }
  if (
    value.projectFilePath !== null
    && (
      typeof value.projectFilePath !== 'string'
      || value.projectFilePath.length > MAX_RECOVERY_PATH_LENGTH
      || value.projectFilePath.includes('\0')
    )
  ) {
    return null;
  }
  if (value.racingExplicitSave !== undefined && typeof value.racingExplicitSave !== 'boolean') return null;
  if (typeof value.data !== 'string' || value.data.length > MAX_RECOVERY_FILE_BYTES) {
    return null;
  }

  let project: unknown;
  try {
    project = JSON.parse(value.data);
  } catch {
    return null;
  }
  if (!isProjectDocument(project)) return null;

  return {
    savedAt: value.savedAt,
    projectFilePath: value.projectFilePath as string | null,
    projectName: value.projectName,
    data: value.data,
    ...(value.racingExplicitSave === true ? { racingExplicitSave: true } : {}),
  };
}

/** Newest first, with a stable id tie-breaker for deterministic tests/UI. */
function compareCandidates(left: RecoveryCandidate, right: RecoveryCandidate): number {
  const timeDelta = Date.parse(right.snapshot.savedAt) - Date.parse(left.snapshot.savedAt);
  if (timeDelta !== 0) return timeDelta;
  return left.recoveryId.localeCompare(right.recoveryId);
}

function sameSavedFileStamp(a: Stats, b: Stats): boolean {
  return a.isFile() && b.isFile()
    && !a.isSymbolicLink() && !b.isSymbolicLink()
    && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Only compare a normal absolute project path through real directories.
 * Checking ancestors by lstat also handles Windows short-name aliases
 * without following a directory symlink/junction to another file. */
async function plainSavedProjectParents(filePath: string): Promise<boolean> {
  const root = path.parse(filePath).root;
  let dir = path.dirname(filePath);
  // A very deep or redirected path need not be read to preserve recovery.
  for (let depth = 0; dir !== root && depth < 64; depth++) {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const next = path.dirname(dir);
    if (next === dir) return false;
    dir = next;
  }
  return dir === root;
}

/**
 * A later mtime is only evidence that a file changed, not that this
 * recovery's work was saved. A separate session may have saved another
 * branch to the same destination. Prove redundancy using a bounded, stable
 * ordinary project read; no disk content is returned to the renderer.
 */
function ordinarySavedProjectPath(filePath: string): string | null {
  if (!path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== '.vproj'
    || filePath.split(/[\\/]/).some(part => part === '.' || part === '..')) return null;
  const target = path.resolve(filePath);
  // No new read of UNC/device paths. They can still be offered as copies.
  if (process.platform === 'win32' && !/^[a-z]:\\$/i.test(path.parse(target).root)) return null;
  return target;
}

interface SavedProjectEvidence {
  project: Project;
  modified: number;
}

/** This runs inside the caller's per-destination writer queue. No recursive
 * readProjectFile/writeProjectFile/enqueueWrite call is permitted here. */
async function readStableSavedProject(target: string): Promise<SavedProjectEvidence | null> {
  if (!(await plainSavedProjectParents(target))) return null;
  const before = await fs.lstat(target);
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_SAVED_COMPARISON_BYTES) return null;
  const handle = await fs.open(target, 'r');
  try {
    const opened = await handle.stat();
    if (!sameSavedFileStamp(before, opened)) return null;
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    // Overflow, truncation, replacement and ordinary concurrent writes
    // invalidate the proof. No unbounded read of a growing file.
    if (offset !== opened.size || !sameSavedFileStamp(opened, await handle.stat())
      || !(await plainSavedProjectParents(target))
      || !sameSavedFileStamp(opened, await fs.lstat(target))) return null;
    const saved: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
    if (!isUsableProjectSnapshot(saved)) return null;
    return { project: saved, modified: Math.floor(opened.mtimeMs) };
  } finally {
    await handle.close();
  }
}

function unsavedRecoveryCopy(snapshot: RecoverySnapshot): RecoverySnapshot {
  const suffix = ' (recovery copy)';
  return {
    ...snapshot,
    projectFilePath: null,
    projectName: snapshot.projectName.slice(0, MAX_RECOVERY_NAME_LENGTH - suffix.length) + suffix,
  };
}

/**
 * A file mtime is not proof of ancestry, even when the recovery is newer.
 * The snapshot has no persisted disk-content lineage and another session
 * may save before the user acts on the recovery prompt. Every named
 * survivor is therefore offered as an explicitly unsaved copy; remove only
 * a strictly older unmarked recovery proved redundant by stable contents.
 */
async function recoveryAgainstLastSave(
  snapshot: RecoverySnapshot,
  pruneRedundant: () => Promise<boolean>,
): Promise<RecoverySnapshot | null> {
  if (snapshot.projectFilePath === null) return snapshot;
  const target = ordinarySavedProjectPath(snapshot.projectFilePath);
  if (target === null) return unsavedRecoveryCopy(snapshot);
  try {
    // Classify the source only inside the existing target queue. An older
    // file observed before a queued write is not the file Restore will
    // encounter. Both the keep-path and redundant-content decisions use the
    // same stable, bounded project read after earlier writes have settled.
    return await enqueueWrite(target, async () => {
      const saved = await readStableSavedProject(target);
      if (!saved) return unsavedRecoveryCopy(snapshot);
      const time = Date.parse(snapshot.savedAt);
      // Retain the established newer/equal and flagged save-race policy,
      // but do not attach a surviving orphan to a path that can change
      // while the recovery prompt is open.
      if (snapshot.racingExplicitSave === true || time >= saved.modified
        || Buffer.byteLength(snapshot.data, 'utf8') > MAX_SAVED_COMPARISON_BYTES) {
        return unsavedRecoveryCopy(snapshot);
      }
      const recovered: unknown = JSON.parse(snapshot.data);
      if (!isUsableProjectSnapshot(recovered)) return unsavedRecoveryCopy(snapshot);
      // Same exact comparison as the successful explicit-save clear:
      // preserve marks and all authored data, ignore only playhead/time.
      const identical = sameProjectExceptPlayhead({
        ...recovered, name: snapshot.projectName, updatedAt: saved.project.updatedAt,
      }, saved.project);
      // A second same-target operation queued during the stable read may
      // replace this exact disk copy. Retain recovery in that case. Even
      // when no one is waiting, complete removal while this queue is held:
      // releasing it before unlink would let an already-queued save win.
      if (!identical || pendingWriteCount(target) !== 1) return unsavedRecoveryCopy(snapshot);
      return await pruneRedundant() ? null : unsavedRecoveryCopy(snapshot);
    });
  } catch {
    return unsavedRecoveryCopy(snapshot);
  }
}

async function readSnapshotFile(
  dir: string,
  recoveryId: string,
): Promise<RecoverySnapshot | null> {
  const filePath = recoveryFileForSession(dir, recoveryId);
  try {
    // lstat rejects symlinks and other user-created indirections. The name
    // charset plus this check keeps discovery inside the recovery directory.
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_RECOVERY_FILE_BYTES) return null;
    return parseRecoverySnapshot(await fs.readFile(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

async function removeIfStillOrphan(
  filePath: string,
  recoveryId: string,
  isSessionLive: (recoveryId: string) => boolean,
): Promise<boolean> {
  // Re-check immediately before removal: a session may have been created
  // while the directory was being read.
  if (isSessionLive(recoveryId)) return false;
  try {
    await fs.rm(filePath, { force: true });
    return true;
  } catch {
    // Pruning is best effort; an unreadable/hostile file must not make launch
    // fail, and a later check can try again.
    return false;
  }
}

/**
 * Remove one atomic-write staging file abandoned by an earlier process.
 *
 * Age is the only safe test, and it is a complete one. A staging name is unique
 * per write and never reused, so a file whose mtime predates this process can
 * never become an in-flight write again, while a staging file a live write in
 * this process is using was necessarily created after this process started.
 * Deleting an abandoned file therefore cannot disturb a write that still needs
 * it; deleting a *recent* one would, which is why the age test is not a cleanup
 * heuristic that may be relaxed.
 */
async function removeAbandonedWriteTemp(filePath: string): Promise<void> {
  try {
    // lstat, as in the snapshot read: a symlink planted under a staging name is
    // not writer residue, so it is left alone.
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.mtimeMs >= PROCESS_START_MS) return;
    await fs.rm(filePath, { force: true });
  } catch {
    // Best effort, like every other pruning step: a vanished or unreadable
    // entry must not make launch fail, and the next launch can try again.
  }
}

/**
 * Enumerate, validate, and prune recovery files.
 *
 * `isSessionLive` is injectable so the handler can re-check the live registry
 * immediately before every delete. The default is useful for pure callers and
 * tests that pass a fixed set of active ids.
 */
export async function inspectRecoveryDirectory(
  dir: string,
  activeSessionIds: Iterable<string>,
  isSessionLive: (recoveryId: string) => boolean = (() => false),
  recoveryPriority: (recoveryId: string) => number = (() => 0),
): Promise<RecoveryDiscovery> {
  const initialActive = new Set(
    [...activeSessionIds].map((recoveryId) => recoveryIdKey(recoveryId)),
  );
  let entries: Array<{ name: string; isFile: () => boolean }>;
  try {
    // lstat prevents a user-created junction/symlink at `recovery` itself from
    // redirecting the scan outside userData.
    const dirStat = await fs.lstat(dir);
    if (!dirStat.isDirectory()) return { candidate: null, retained: [] };
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    // A first launch has no recovery directory yet.
    return { candidate: null, retained: [] };
  }

  const candidates: RecoveryCandidate[] = [];
  for (const entry of entries) {
    // Staging residue is not a snapshot and carries no session id, so it is
    // collected before the recovery-name rules and never enters the orphan cap.
    if (isAtomicWriteTempName(entry.name)) {
      await removeAbandonedWriteTemp(path.join(dir, entry.name));
      continue;
    }
    const recoveryId = recoverySessionIdFromFileName(entry.name);
    if (
      recoveryId === null
      || !entry.isFile()
      || initialActive.has(recoveryIdKey(recoveryId))
      || isSessionLive(recoveryId)
    ) {
      continue;
    }

    const rawSnapshot = await readSnapshotFile(dir, recoveryId);
    const prune = () => removeIfStillOrphan(
      recoveryFileForSession(dir, recoveryId),
      recoveryId,
      isSessionLive,
    );
    if (rawSnapshot === null) {
      await prune();
      continue;
    }
    const snapshot = await recoveryAgainstLastSave(rawSnapshot, prune);
    if (snapshot === null) continue;

    // A new window can have claimed this id while the file was being read.
    if (isSessionLive(recoveryId)) continue;
    candidates.push({ recoveryId, snapshot });
  }

  candidates.sort((left, right) => recoveryPriority(right.recoveryId)
    - recoveryPriority(left.recoveryId) || compareCandidates(left, right));
  const retained = candidates.slice(0, MAX_ORPHAN_RECOVERY_FILES);
  const overflow = candidates.slice(MAX_ORPHAN_RECOVERY_FILES);
  await Promise.all(
    overflow.map((candidate) => removeIfStillOrphan(
      recoveryFileForSession(dir, candidate.recoveryId),
      candidate.recoveryId,
      isSessionLive,
    )),
  );

  // A session created during the pass can protect a retained file after the
  // initial scan. Filter once more before exposing anything to the renderer.
  const liveRetained = retained.filter((candidate) => !isSessionLive(candidate.recoveryId));
  return {
    candidate: liveRetained[0] ?? null,
    retained: liveRetained,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasLiveSession(recoveryId: string): boolean {
  const key = recoveryIdKey(recoveryId);
  return listSessions().some((session) => recoveryIdKey(session.id) === key);
}

/** A live branch copy is recoverable by its own reloaded window, never a
 * different live session. A closed detached window's copy can be offered
 * to its surviving workspace; after process restart it is an orphan. */
function protectedRecovery(recoveryId: string, requester: Session, senderId: number): boolean {
  if (hasLiveSession(recoveryId)) return true;
  const owner = checkpointOwner(recoveryId);
  if (!owner) return false;
  const live = listSessions().find(session => session.id.toLowerCase() === owner.sessionId);
  if (!live) return false;
  if (live.id !== requester.id) return true;
  if (owner.senderId === senderId) return false;
  const window = live.windows.get(owner.senderId);
  return window !== undefined && !window.isDestroyed();
}

export function registerAutosaveHandlers(): void {
  // Renderer pushes a debounced snapshot of the current project.
  ipcMain.handle(
    'project:autosave',
    async (event, projectName: unknown, projectFilePath: unknown, data: unknown, checkpointToken?: unknown) => {
      const session = getSessionForSender(event.sender);
      if (!session) return { success: false, error: NO_SESSION_ERROR };
      let recoveryId = session.id;
      if (checkpointToken !== undefined) {
        if (typeof checkpointToken !== 'string' || !CHECKPOINT_TOKEN_RE.test(checkpointToken)
          || projectFilePath !== null || !Number.isSafeInteger(event.sender.id) || event.sender.id < 1) {
          return { success: false, error: 'Invalid local recovery checkpoint.' };
        }
        recoveryId = checkpointId(session, event.sender.id, checkpointToken);
      }
      if (
        typeof projectName !== 'string'
        || projectName.length > MAX_RECOVERY_NAME_LENGTH
        || (
          projectFilePath !== null
          && (
            typeof projectFilePath !== 'string'
            || projectFilePath.length > MAX_RECOVERY_PATH_LENGTH
            || projectFilePath.includes('\0')
          )
        )
        || typeof data !== 'string'
        || data.length > MAX_RECOVERY_FILE_BYTES
      ) {
        return { success: false, error: 'Invalid crash-recovery snapshot payload.' };
      }
      try {
        // Do not persist a malformed document just because it arrived through
        // the renderer bridge. The same shape check is repeated on recovery
        // read because the recovery directory is user-writable.
        if (!isProjectDocument(JSON.parse(data))) {
          return { success: false, error: 'Invalid crash-recovery project data.' };
        }
        const snapshot: RecoverySnapshot = {
          savedAt: new Date().toISOString(),
          projectFilePath: projectFilePath as string | null,
          projectName: checkpointToken === undefined ? projectName
            : projectName.slice(0, MAX_RECOVERY_NAME_LENGTH - ' (local recovery)'.length) + ' (local recovery)',
          data,
          ...(checkpointToken === undefined && hasPendingSessionProjectSave(session) ? { racingExplicitSave: true } : {}),
        };
        const serialized = JSON.stringify(snapshot);
        if (checkpointToken !== undefined) {
          // Discovery reads bounded regular files. A successful checkpoint
          // must actually be readable, including JSON escaping/UTF-8 bytes.
          if (Buffer.byteLength(serialized, 'utf8') > MAX_RECOVERY_FILE_BYTES
            || !reserveCheckpoint(session, event.sender.id, recoveryId)) {
            return { success: false, error: 'Local recovery checkpoint is too large or the recovery limit was reached.' };
          }
        }
        // Serialized through the shared write coordinator: each snapshot
        // lands whole. A hard-conflict checkpoint uses a separate file and
        // cannot be replaced or cleared by the live session's autosave.
        const filePath = recoveryFileForSession(recoveryDir(), recoveryId);
        await enqueueRecoveryOperation(recoveryId, async () => {
          if (checkpointToken !== undefined) {
            // Discovery rejects redirected recovery directories. Do not
            // acknowledge a new checkpoint in a directory it cannot offer.
            const dir = recoveryDir();
            await fs.mkdir(dir, { recursive: true });
            if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Invalid recovery directory.');
          }
          await writeProjectFile(filePath, serialized);
        });
        return { success: true, savedAt: snapshot.savedAt };
      } catch (err: unknown) {
        return { success: false, error: errorMessage(err) };
      }
    },
  );

  // On startup the renderer asks for one orphaned snapshot. The sender must
  // still belong to a live session, but the candidate may belong to a session
  // that existed in an earlier process.
  ipcMain.handle('project:recovery-check', async (event) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { hasRecovery: false };
    try {
      // A reload retains the same WebContents id. Wait for already queued
      // checkpoint writes from its old renderer before selecting recovery.
      const prefix = recoveryIdKey(checkpointPrefix(session.id, event.sender.id));
      await Promise.all([...recoveryOperations].filter(([id]) => id.startsWith(prefix))
        .map(([, pending]) => pending));
      const protectedForSender = (id: string) => protectedRecovery(id, session, event.sender.id);
      const discovery = await inspectRecoveryDirectory(
        recoveryDir(),
        listSessions().map((live) => live.id),
        protectedForSender,
        id => {
          const owner = checkpointOwner(id);
          return owner?.sessionId === session.id.toLowerCase()
            ? owner.senderId === event.sender.id ? 2 : 1
            : 0;
        },
      );
      const candidate = discovery.candidate;
      if (!candidate) return { hasRecovery: false };
      return {
        hasRecovery: true,
        recoveryId: candidate.recoveryId,
        snapshot: candidate.snapshot,
      };
    } catch {
      return { hasRecovery: false };
    }
  });

  // Clear the current file after a clean save, or a specifically named orphan
  // after the user restores/discards it. A renderer can never clear a live
  // session's file through the explicit-id form.
  ipcMain.handle('project:recovery-clear', async (event, recoveryId?: unknown, savedProjectData?: unknown, savedFilePath?: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    if (recoveryId !== undefined && !isRecoverySessionId(recoveryId)) {
      return { success: false, error: 'Invalid recovery id.' };
    }
    let proof: Project | undefined;
    if (savedProjectData !== undefined) {
      // Explicit automatic clears must identify the content that was saved;
      // named orphan recovery/discard keeps its separate existing contract.
      if (recoveryId !== undefined || typeof savedProjectData !== 'string' || savedProjectData.length > MAX_RECOVERY_FILE_BYTES
        || (savedFilePath !== null && (typeof savedFilePath !== 'string'
          || savedFilePath.length > MAX_RECOVERY_PATH_LENGTH || savedFilePath.includes('\0')))) {
        return { success: false, error: 'Invalid saved project proof.' };
      }
      try {
        const value: unknown = JSON.parse(savedProjectData);
        if (!isProjectDocument(value)) return { success: false, error: 'Invalid saved project proof.' };
        proof = value as Project;
      } catch {
        return { success: false, error: 'Invalid saved project proof.' };
      }
    }
    const targetId = recoveryId ?? session.id;
    const ownFile = recoveryIdKey(targetId) === recoveryIdKey(session.id);
    if (!ownFile && protectedRecovery(targetId, session, event.sender.id)) {
      return { success: false, error: 'That recovery belongs to a live session.' };
    }
    try {
      const filePath = recoveryFileForSession(recoveryDir(), targetId);
      const cleared = await enqueueRecoveryOperation(targetId, async () => {
        // The session may have been created while this clear waited behind an
        // earlier autosave. Never remove a file that became live in the
        // meantime.
        if (!ownFile && protectedRecovery(targetId, session, event.sender.id)) return false;
        if (proof) {
          // Compare inside the same ordered queue as autosave. An older clean
          // save cannot delete differing newer recovery from a sibling window.
          const snapshot = await readSnapshotFile(recoveryDir(), targetId);
          if (!snapshot) return true; // Nothing we can safely prove superseded.
          try {
            const recovered = JSON.parse(snapshot.data) as Project;
            if ((snapshot.projectFilePath !== null && snapshot.projectFilePath !== savedFilePath)
              || !sameProjectExceptPlayhead({
                ...recovered, name: snapshot.projectName, updatedAt: proof.updatedAt,
              }, proof)) return true;
          } catch {
            return true;
          }
        }
        await fs.rm(filePath, { force: true });
        return true;
      });
      if (!cleared) {
        return { success: false, error: 'That recovery belongs to a live session.' };
      }
      const owner = checkpointOwner(targetId);
      if (owner?.sessionId === session.id.toLowerCase()) {
        checkpointSlots.get(session)?.get(owner.senderId)?.delete(recoveryIdKey(targetId));
      }
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errorMessage(err) };
    }
  });
}
