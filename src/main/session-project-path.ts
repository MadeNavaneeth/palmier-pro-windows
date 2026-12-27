/**
 * Which .vproj a session holds, and whether its windows have been told.
 *
 * The renderer keeps the path in its project store, where every transition to a
 * new one lands (open, Save As, New, a recovery restore), and three of those
 * four are invisible to main: `createNew` writes no file and reaches no
 * main-owned channel, and a restore is a pure renderer-side load. So main's own
 * file operations record the path they used, the renderer reports its store's,
 * and the agent's document switches record theirs — each from whichever side
 * actually made the switch, and all of them into the one record below. That
 * record is what a reloaded window pulls alongside the project: without it the
 * window comes back to the right work and a Save that opens Save As over it.
 *
 * It lives here rather than in `ipc/project.ts` because it is no longer only
 * the project handlers' fact. The AI tool layer has to record into it too
 * (`ToolExecutor` holds a controller, and `sessionForController` is what turns
 * that into a session), and `main/ai/*` does not import `main/ipc/*` — so the
 * owner sits beside the session registry it is keyed by, and the project
 * handlers are one importer among three rather than the only way in.
 */

import type { ProjectSaveWitness } from '../shared/types/project';
import { getSessionForSender, type Session, type SessionSender, type SessionWindow } from './sessions';

/** Same bound autosave.ts applies to the path in a recovery snapshot. */
const MAX_SESSION_PATH_LENGTH = 4096;

/**
 * What a session holds, keyed by the session itself.
 *
 * A WeakMap rather than a field on the session, and that is the whole point:
 * "the window closed" clears the record by construction, because a removed
 * session is unreachable and the next session starts with no path. Nothing has
 * to remember to forget it on a teardown path that may not run, and no session
 * can ever read another's path. A plain map would keep a closed window's path
 * alive and would have to be pruned in step with the session registry.
 *
 * `announced` is what makes a push's path a change rather than a constant: a
 * write clears it, and a window applying the push clears it again. It is
 * consumed by APPLICATION, never by the push that carries it: a window
 * refuses an inbound push whenever a local write is still outstanding, and
 * clearing on send spent the announcement on a message that window never
 * read. Nothing re-armed it, so the record claimed a window had been told a
 * path it did not have, and a reloaded window came back holding one project's
 * state and another project's path.
 *
 * A session with no record has nothing to announce, which is the right answer
 * for a window that has only just mounted — it pulls the record — and for one
 * that was told of the last write. Deriving it by comparing pushes instead
 * would hand a window back the path it had just chosen and reported, whenever
 * main had not caught up to the report yet.
 */
interface SessionProjectPath {
  filePath: string | null;
  announced: boolean;
  /**
   * How many times a MAIN-initiated document switch (the agent's
   * new_project / open_project) has replaced this session's document.
   * Renderer-initiated switches do not move it: the window that made one
   * already cleared its own history locally, and this counter exists so the
   * OTHER windows — and any window the switch push reaches — can tell a true
   * document identity change from an ordinary edit on the current document,
   * which a filePath comparison cannot (an untitled-to-untitled switch is
   * null to null, and reopening the same file changes nothing a path can
   * see). It only ever moves in markSessionDocumentSwitch, beside the path
   * write that switch performs, so the two can never describe different
   * documents.
   */
  documentEpoch: number;
  /** Monotonic path/document write revision, for asynchronous save receipts. */
  revision: number;
  // Changes on every non-save path record. A validated owner Save promotion
  // may carry the same lineage forward, but an untrusted path report or
  // stale repair must not manufacture that continuity.
  lineage: number;
  savePromotion: boolean;
  // This lineage began at an actual accepted document replacement, not
  // at a path-only report. Preserved across confirmed Save promotions.
  replacementLineage: boolean;
}

const sessionProjectPaths = new WeakMap<Session, SessionProjectPath>();

interface SessionSavePathReceipt {
  owner: SessionWindow;
  filePath: string | null;
  revision: number;
  phase: 'reserved' | 'confirmed';
}
const sessionSavePathReceipts = new WeakMap<Session, SessionSavePathReceipt>();

/** The .vproj this session holds, or null when it holds none. */
export function sessionProjectPathOf(session: Session): string | null {
  return sessionProjectPaths.get(session)?.filePath ?? null;
}

/**
 * Whether the session record holds a path at all, as opposed to holding none
 * (which also reads as null above). A reply that must carry the held path
 * only when there is one to carry needs the distinction: with no record the
 * window's own path is the only word on it, and overwriting it with a null
 * this session never chose would unpoint it from its file.
 */
export function hasSessionProjectPath(session: Session): boolean {
  return sessionProjectPaths.has(session);
}

/** Trusted provenance for the committed record, never the reserved target. */
export function sessionPathProvenanceOf(session: Session): {
  sessionPathLineage?: number;
  sessionPathSavePromotion?: true;
  sessionPathReplacementLineage?: true;
} {
  const record = sessionProjectPaths.get(session);
  return record ? {
    sessionPathLineage: record.lineage,
    ...(record.savePromotion ? { sessionPathSavePromotion: true as const } : {}),
    ...(record.replacementLineage ? { sessionPathReplacementLineage: true as const } : {}),
  } : {};
}

/** A reported or chosen path is a plain path string or nothing at all. */
export function isSessionFilePath(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SESSION_PATH_LENGTH
    && !value.includes('\0');
}

/**
 * Record the file this session holds, or clear it with null.
 *
 * The one write every side of the boundary shares, so a reported path, a
 * chosen one and one the agent opened cannot end up validated differently. A
 * value that is not a path leaves the record untouched: the project handler has
 * already refused one at its channel with a reason, and a tool call that read
 * its path off disk has nothing left to refuse.
 */
export function recordSessionProjectPath(session: Session, filePath: string | null, announce = true): void {
  if (filePath !== null && !isSessionFilePath(filePath)) return;
  const documentEpoch = sessionProjectPaths.get(session)?.documentEpoch ?? 0;
  const revision = sessionPathRevisionOf(session) + 1;
  sessionSavePathReceipts.delete(session);
  sessionProjectPaths.set(session, {
    filePath, announced: !announce, documentEpoch, revision,
    lineage: revision, savePromotion: false, replacementLineage: false,
  });
}

/** Called only after the actual renderer replacement snapshot was accepted.
 * A preceding path-only report is not evidence that its bytes arrived. */
export function recordRendererDocumentReplacement(session: Session, filePath: string | null): void {
  if (filePath !== null && !isSessionFilePath(filePath)) return;
  recordSessionProjectPath(session, filePath);
  sessionProjectPaths.get(session)!.replacementLineage = true;
}

/**
 * Record a MAIN-initiated document switch: the path the session now holds,
 * and the next document epoch.
 *
 * The agent's new_project / open_project are the only callers. They run
 * in main against the session controller while every window keeps its own
 * history for the document being replaced, so the switch has to be said
 * explicitly — the path alone cannot say it (see the field). The epoch rides
 * every main-side broadcast from here on (editor-sync.ts), and a window
 * clears its history and adopts entry-free the first broadcast whose epoch
 * is newer than the one it last applied; later broadcasts carry the same
 * epoch and are ordinary edits on the new document.
 *
 * Returns the epoch drawn, or the current one when the path is unusable and
 * the record is left untouched, like recordSessionProjectPath.
 */
export function markSessionDocumentSwitch(session: Session, filePath: string | null): number {
  const current = sessionProjectPaths.get(session)?.documentEpoch ?? 0;
  if (filePath !== null && !isSessionFilePath(filePath)) return current;
  const documentEpoch = current + 1;
  const revision = sessionPathRevisionOf(session) + 1;
  sessionSavePathReceipts.delete(session);
  sessionProjectPaths.set(session, {
    filePath, announced: false, documentEpoch, revision,
    lineage: revision, savePromotion: false, replacementLineage: true,
  });
  return documentEpoch;
}

/**
 * The session's document epoch: how many main-initiated switches it has had.
 * Zero for a session no agent switch has touched, which is also what a push
 * from before this field existed carries by omission.
 */
export function sessionDocumentEpochOf(session: Session): number {
  return sessionProjectPaths.get(session)?.documentEpoch ?? 0;
}

/**
 * The path this session's windows have not been told yet, or undefined when
 * there is none to tell them.
 *
 * A peek, not a take: the value stays pending until a window reports the path it
 * now holds, which is the only evidence any window applied it. A session with no
 * windows to tell therefore leaves it pending for whichever window joins next
 * rather than dropping it on the floor, and a window that refuses this push
 * leaves it for the next one to carry.
 */
export function takeSessionProjectPathAnnouncement(session: Session): string | null | undefined {
  const record = sessionProjectPaths.get(session);
  if (!record || record.announced) return undefined;
  return record.filePath;
}

/**
 * A window reported the path it now holds, so a pending announcement is spent.
 *
 * The consuming half of the record, and deliberately NOT `recordSessionProjectPath`:
 * that ARMS, so routing a report through it would re-arm on every adoption and
 * carry the path forever instead of once. This clears the flag, and only when the
 * reported value is the one pending. A window reporting some OTHER path is
 * asserting a change of its own, which is a write, not a confirmation.
 *
 * A matching report is a CONFIRMATION rather than a write, which is what makes
 * the push that carried the path the last one to carry it: the window reports
 * because applying that push is what it did, so the report and the adoption are
 * the same event seen from two sides. A window that already held the path
 * reports it too, which is what keeps a session that is only ever pushed to
 * from re-announcing on every push.
 */
export function consumeSessionProjectPathAnnouncement(
  session: Session,
  filePath: string | null,
): void {
  const record = sessionProjectPaths.get(session);
  // No record, or a different path, is the window asserting a change of its
  // own rather than confirming one: a write, which arms. A report is also how
  // a first document reaches the record at all, since `createNew` and a
  // recovery restore reach no main-owned file handler.
  if (!record || record.filePath !== filePath) {
    recordSessionProjectPath(session, filePath);
    return;
  }
  // The same path, so the window holds what was pending, and the announcement is
  // spent. A detached panel shares the session but not the store and never
  // reports, so this must not wait for one — it would wait forever, and the path
  // would ride every later push for the life of the session. A panel that has
  // not been told pulls the record when it mounts, which is how it learns the
  // path in the first place.
  record.announced = true;
}

/**
 * Record the path for the sender's session, if it has one.
 *
 * The file operation itself never depends on a session — it has already
 * happened by the time this is called — so a sender that resolves to nothing
 * simply leaves the record alone rather than failing the write.
 */
export function rememberSessionPath(sender: SessionSender | null | undefined, filePath: string): void {
  const session = getSessionForSender(sender);
  if (session) recordSessionProjectPath(session, filePath);
}

/** Changes even when a document is reopened at the same path. */
export function sessionPathRevisionOf(session: Session): number {
  return Math.max(sessionProjectPaths.get(session)?.revision ?? 0,
    sessionSavePathReceipts.get(session)?.revision ?? 0);
}

interface SessionProjectSave {
  session: Session;
  owner: SessionWindow;
  revision: number;
  adoptable: boolean;
}
const pendingProjectSaves = new WeakMap<Session, number>();

export function beginSessionProjectSave(sender: SessionSender | null | undefined, witness?: ProjectSaveWitness | null): SessionProjectSave | null {
  const session = getSessionForSender(sender);
  const owner = sender && session?.windows.get(sender.id);
  if (!session || !owner || owner.isDestroyed()) return null;
  pendingProjectSaves.set(session, (pendingProjectSaves.get(session) ?? 0) + 1);
  const revision = sessionPathRevisionOf(session);
  const adoptable = witness === undefined || (witness !== null
    && witness.sessionPathReceipt === revision && witness.documentEpoch === sessionDocumentEpochOf(session));
  return { session, owner, revision, adoptable };
}

export function endSessionProjectSave(token: SessionProjectSave | null): void {
  if (!token) return;
  const count = (pendingProjectSaves.get(token.session) ?? 1) - 1;
  if (count > 0) pendingProjectSaves.set(token.session, count);
  else pendingProjectSaves.delete(token.session);
}

export function hasPendingSessionProjectSave(session: Session): boolean {
  return (pendingProjectSaves.get(session) ?? 0) > 0;
}

/** A completed file write reserves an exact receipt, not authoritative path. */
export function completeSessionProjectSave(
  sender: SessionSender | null | undefined,
  token: SessionProjectSave | null,
  filePath: string,
): number | null {
  if (!token || !token.adoptable || !sender || getSessionForSender(sender) !== token.session
    || token.session.windows.get(sender.id) !== token.owner || token.owner.isDestroyed()
    || sessionPathRevisionOf(token.session) !== token.revision
    || !isSessionFilePath(filePath)) return null;
  const revision = token.revision + 1;
  sessionSavePathReceipts.set(token.session, { owner: token.owner, filePath, revision, phase: 'reserved' });
  return revision;
}

/** Promote or repair a save reservation only for its initiating live window.
 * The new revision invalidates a picker/announcement created during reservation.
 * An unconfirmed target never becomes part of the session's public identity. */
export function settleSessionProjectSaveReceipt(
  session: Session,
  sender: SessionSender,
  filePath: string | null,
  expectedRevision: number,
  action: 'confirm' | 'repair',
): number | null {
  const receipt = sessionSavePathReceipts.get(session);
  if (!receipt || getSessionForSender(sender) !== session
    || session.windows.get(sender.id) !== receipt.owner || receipt.owner.isDestroyed()
    || receipt.revision !== expectedRevision || sessionPathRevisionOf(session) !== expectedRevision
    || (filePath !== null && !isSessionFilePath(filePath))) return null;
  if (action === 'confirm' && (receipt.phase !== 'reserved' || receipt.filePath !== filePath)) return null;
  const previous = sessionProjectPaths.get(session);
  // A Save confirmation is delivered directly to its owner; no legacy
  // announcement is armed. Only a repair may re-arm a path report.
  const announce = action === 'repair' && (!previous || previous.filePath !== filePath || !previous.announced);
  recordSessionProjectPath(session, filePath, announce);
  const revision = sessionPathRevisionOf(session);
  if (action === 'confirm') {
    // Only the validated owner promotion can carry a prior committed
    // lineage into the new path. An unknown initial record proves none.
    if (previous) {
      const promoted = sessionProjectPaths.get(session)!;
      promoted.lineage = previous.lineage;
      promoted.savePromotion = true;
      promoted.replacementLineage = previous.replacementLineage;
    }
    // Exact owner-only repair remains possible after the CAS response crosses
    // IPC; any other authoritative write supersedes it.
    sessionSavePathReceipts.set(session, { owner: receipt.owner, filePath, revision, phase: 'confirmed' });
  }
  return revision;
}
