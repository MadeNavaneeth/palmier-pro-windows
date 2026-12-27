/**
 * Editor state sync (renderer <-> main), routed per session (#137 Slice 1).
 *
 * Each window's renderer timeline controller is the authoritative source of
 * truth for its session, so UI editing stays local and fast. This module
 * keeps that session's main-process controller mirrored to it, and pushes
 * agent/MCP edits back — to that session's windows only:
 *
 *   renderer edits  -> editor:sync-from-renderer -> session.controller.setProjectSilent (no echo)
 *                      -> tagged editor:apply-from-main -> sibling renderers (silent adoption)
 *   agent/MCP edits -> session.controller change  -> editor:apply-from-main
 *                       -> main window + detached panels of THAT session
 *
 * setProjectSilent does not notify, so mirroring the renderer never triggers a
 * push back; only genuine main-side (agent/MCP) edits use the ordinary
 * controller subscription below. Renderer-origin propagation is explicit in
 * the sync handler and carries a sequence in the second event argument. The
 * first argument is always the project JSON; the second says WHERE the state
 * came from, in two shapes the receiving side tells apart:
 *
 *   { source: 'renderer', sequence }  a sibling window's write
 *   { source: 'main', kind, sequence }  a main-side (agent/MCP) notification
 *
 * Both shapes draw their sequence from the one per-session counter below:
 * renderer broadcasts, main broadcasts and the undo/redo reply watermark are
 * points on a single order, so a window can tell a snapshot broadcast before
 * a delegated step from one broadcast after it, whichever direction sent it.
 *
 * A main-side `edit` also carries `mainEntryId`, the id of the main history
 * entry it published (see `CommandHistory`). The window tags the one undoable
 * step it adopts with it, so a later UI undo can be handed back to the history
 * that owns the command instead of reversing the adopted snapshot locally.
 * When the 30ms debounce collapsed several main commands into this one push,
 * the tag instead carries `mainEntryIds`: every entry the burst published,
 * oldest first, with `mainEntryId` naming the top one. The window adopts the
 * burst as one grouped step; see the emission site for when a burst is
 * provably enumerated that way and when it stays untagged.
 *
 * The main-side kind is the controller's own verdict, forwarded rather than
 * re-derived. The renderer already has `sameProjectExceptPlayhead` for the
 * sibling case, where no sender volunteered a verdict, but on the main-side
 * path a value comparison could not tell a cursor move from an agent call that
 * changed nothing, and it is the only party that knows which happened: an
 * `adoptProject` from the agent tool executor publishes a command, a
 * `setPlayhead` does not. So the receiving window adopts a tagged `edit` as the
 * one undoable step it always was, and a tagged `playhead` as the view update
 * it is, and the untagged form stays the conservative undoable default for any
 * push that arrives without one.
 *
 * A main-side push also carries `documentEpoch`, drawn only by a true
 * document switch in main (the agent's `new_project` / `open_project`, via
 * `markSessionDocumentSwitch`). It rides every main broadcast once drawn --
 * the same value on ordinary edits of the new document — so a window can
 * tell the switch broadcast (and any later broadcast that reaches it first)
 * from an ordinary edit by the epoch advancing past the one it last
 * applied, and clear its history instead of adopting the replacement
 * document on top of the old document's entries. A path comparison cannot
 * say that: untitled-to-untitled is null to null and a same-path reopen
 * changes nothing. Zero (no switch yet) is omitted, so a push from a
 * session that never switched is byte-identical to the pre-epoch tag.
 *
 * A main-side push also carries `filePath`, and only when the session's record
 * of the file it holds has not been announced to its windows yet — the agent's
 * `open_project` and `new_project` switch documents, and the project document
 * cannot carry its own path, so the window's store would otherwise keep naming
 * the file the agent replaced. It rides this push rather than a channel of its
 * own so that a window can never be told the path of a document whose project
 * it did not get: a push this window refuses arrives without the path, exactly
 * like the project it came with.
 */

import { ipcMain, BrowserWindow } from 'electron';
import { ToolExecutor } from '../ai/executor';
import { commitPreparedProjectOpen } from '../services/project-open';
import {
  hasSessionProjectPath,
  sessionProjectPathOf,
  sessionDocumentEpochOf,
  sessionPathRevisionOf,
  recordRendererDocumentReplacement,
  sessionPathProvenanceOf,
  takeSessionProjectPathAnnouncement,
  consumeSessionProjectPathAnnouncement,
  isSessionFilePath,
} from '../session-project-path';
import {
  carriesAuthoredChange,
  type EditorController,
  type StateChangeKind,
} from '../../shared/editor/controller';
import { republishMediaSelection } from './media-selection-sync';
import { createTimecodeSyncService } from './timecode-sync';
import {
  narrowHistoryRegistration,
  type HistoryRegistration,
} from '../../shared/editor/history-sync';
import type { HistorySnapshotEntry } from '../../shared/editor/commands';
import type { Project } from '../../shared/types/project';
import {
  NO_SESSION_ERROR,
  getSessionForSender,
  type Session,
  type SessionSender,
} from '../sessions';

const RENDERER_SYNC_SOURCE = 'renderer';
const MAIN_SYNC_SOURCE = 'main';

/**
 * The session's one sequence counter, shared by every direction. A renderer
 * sender is acknowledged with the value its broadcast drew, so it can reject
 * an older sibling event that arrives after its own concurrent snapshot has
 * already won the session; a main-side broadcast draws the next value and
 * stamps it on its tag, so a window holding that push during a delegation can
 * tell whether it predates the delegated step the reply settles (at or below
 * the reply's watermark) or followed it (above it). The undo/redo replies
 * report the counter's current value without drawing a new one.
 */
const rendererSyncSequences = new WeakMap<Session, number>();
// Authored renderer transitions, including A → B → A, invalidate an
// authorized timecode prepare. Cursor and review-only writes do not.
const rendererAuthoredRevisions = new WeakMap<Session, number>();

/** One ToolExecutor per session controller, built on first use. */
const executors = new WeakMap<EditorController, ToolExecutor>();

function executorFor(controller: EditorController): ToolExecutor {
  let executor = executors.get(controller);
  if (!executor) {
    executor = new ToolExecutor(controller);
    executors.set(controller, executor);
  }
  return executor;
}

function controllerForSender(sender: SessionSender): EditorController | null {
  return getSessionForSender(sender)?.controller ?? null;
}

// ─── Merged history ordering (upstream #331, phase 2a) ──────────────────────

/**
 * The session's cross-process history order.
 *
 * Main holds the agent/MCP history; each window holds its own UI history.
 * Neither can see the other's stack, so each window reports its stacks as
 * identity (see `history-sync.ts`) and this ledger lines them up against
 * main's. It answers one question: which step is the top of the merged
 * history, and may main undo it?
 *
 * It is deliberately not a full command log. It stores the latest report per
 * window, not transitions, so it cannot be corrupted by a lost or reordered
 * message: the next report is the whole truth again.
 */
interface SessionHistoryLedger {
  /** Latest report per window (webContents id), replaced as reports arrive. */
  windows: Map<number, HistoryRegistration>;
  /** Main's history epoch the reports were validated against. */
  mainEpoch: number;
  /**
   * Authored mirror writes that arrived WITHOUT a history report. They are the
   * irreversible ones: an old renderer, or a malformed report, may have
   * written the project behind main's back, and no report can prove what they
   * were. One is enough to keep the stale refusal for the rest of the
   * document, which is exactly the behavior before the ledger existed.
   */
  unregisteredWrites: number;
  /**
   * Set when the reports can no longer be trusted for this document (a window
   * reloaded mid-session). Cleared by a document switch, never by a guess.
   */
  diverged: string | null;
  /**
   * A live window branch that could be materialized in main if it closes
   * cleanly: the project before its first authored push, the main tip that
   * push was based on, and the last project that owner pushed (as main
   * holds it), for the authored-equal check at transfer.
   */
  branchStash: Map<number, { beforeProject: Project; baseMainTipId: number | null; lastPushJson: string }>;
  /**
   * Windows whose first branch push has already been considered for the
   * stash, whether it qualified or not. Only that first push carries the
   * true pre-branch project; considering a later push after a failed first
   * attempt would stash a mid-branch project as the branch base.
   */
  branchStashAttempted: Set<number>;
  /** Window ids whose branch was materialized; late traffic from them is tombstoned. */
  transferred: Set<number>;
  /**
   * Burst-collapse guard set by a transfer: consumed by the next session
   * push timer send. A clean synthetic push (revisionDiff 1) still tags
   * normally; a burst that collapses the synthetic step together with
   * following publishes in the same window is forced untagged, so the
   * synthetic id never becomes the first member of an agent-turn group.
   */
  forceUntaggedNextPush: boolean;
  /**
   * The project the pending synthetic step represents, as main held it at
   * transfer. The next session push tags the synthetic id only if the
   * project it sends is still authored-equal to this snapshot; a survivor
   * write accepted in between makes the broadcast untagged instead, so the
   * synthetic identity is never stamped onto newer renderer work.
   */
  transferredSnapshotJson: string | null;
  /**
   * The synthetic entry id whose first announcement broadcast has not been
   * sent yet. An undo of that entry in the interim is refused: undoing it
   * inside the same debounce window would strand its redo with no survivor
   * ever having received its identity. Cleared when the session push timer
   * consumes the transfer guard (that send is the announcement).
   */
  pendingSyntheticEntryId: number | null;
}

const historyLedgers = new WeakMap<Session, SessionHistoryLedger>();
// Idle silent renderer history clears are the next main emission baseline.
const rebaseIdleSessionPush = new WeakMap<Session, () => void>();

function ledgerFor(session: Session): SessionHistoryLedger {
  let ledger = historyLedgers.get(session);
  if (!ledger) {
    ledger = {
      windows: new Map(),
      mainEpoch: session.controller.getHistoryEpoch(),
      unregisteredWrites: 0,
      diverged: null,
      branchStash: new Map(),
      branchStashAttempted: new Set(),
      transferred: new Set(),
      forceUntaggedNextPush: false,
      transferredSnapshotJson: null,
      pendingSyntheticEntryId: null,
    };
    historyLedgers.set(session, ledger);
  }
  return ledger;
}

/**
 * The ledger, with main's own history reset if it was cleared since the last
 * look (a document switch from the agent's side). Every entry a window had
 * adopted belongs to the old document then, and every report is stale.
 */
function currentLedger(session: Session): SessionHistoryLedger {
  const ledger = ledgerFor(session);
  const epoch = session.controller.getHistoryEpoch();
  if (epoch !== ledger.mainEpoch) {
    ledger.windows.clear();
    ledger.unregisteredWrites = 0;
    ledger.diverged = null;
    ledger.branchStash.clear();
    ledger.branchStashAttempted.clear();
    ledger.transferred.clear();
    ledger.forceUntaggedNextPush = false;
    ledger.transferredSnapshotJson = null;
    ledger.pendingSyntheticEntryId = null;
    ledger.mainEpoch = epoch;
  }
  return ledger;
}

/** Top of the merged history, or why it cannot be determined. */
type MergedTip =
  | { kind: 'none' }
  | { kind: 'main'; mainEntryId: number }
  | { kind: 'renderer'; windowId: number; entryId: number }
  | { kind: 'refused'; reason: string };

const MERGED_HISTORY_MOVED =
  'Cannot undo: another window has newer edits on top of this step, so undoing it would '
  + 'overwrite them. Undo them in that window first.';
const MERGED_HISTORY_AMBIGUOUS =
  'Cannot undo: a window has edits based on an older history step, so the order of the two '
  + 'is no longer known. Undo them in the window first.';
const MERGED_HISTORY_RELOADED =
  'Cannot undo: a window reloaded and its history no longer lines up with the main process. '
  + 'Reopen the project to continue undoing across windows.';
const MERGED_HISTORY_CLOSED =
  'Cannot undo: a window with newer edits closed, and those edits are still in the project. '
  + 'Save and reopen the project to continue undoing across windows.';
const MERGED_HISTORY_CONFLICT =
  'Cannot undo: a window sent a project built on a history step the main process had already '
  + 'undone, so the two histories no longer describe the same document. Save and reopen the '
  + 'project to continue undoing across windows.';
const MERGED_REDO_BLOCKED =
  'Cannot redo: newer edits or undone steps are in the way, so this step can no longer be '
  + 'replayed in order. Finish the history in the window first.';
const MERGED_REDO_LOCAL =
  'Cannot redo: a window has a newer undone edit that has to be redone first.';
const MERGED_REDO_MOVED =
  'Cannot redo: a window expects a different step next, so replaying this one would put the '
  + 'two histories out of order.';
const MERGED_GROUP_UNDO =
  'Cannot undo: this step is part of a grouped agent turn a window holds as one step, so '
  + 'undoing only this command would leave the window and the main process describing '
  + 'different histories. Undo the whole group in that window first.';
const MERGED_GROUP_REDO =
  'Cannot redo: this step is part of a grouped agent turn a window holds as one step, so '
  + 'replaying only this command would leave the window and the main process describing '
  + 'different histories. Redo the whole group in that window first.';

/**
 * Every main id one reported entry stands for, oldest first: a whole group
 * for a collapsed turn, or its single id. Expanding groups here is what lets
 * the prefix check below treat a group as the contiguous segment of main
 * stack it was adopted from, and refuse any partial overlap.
 */
function snapshotMainIds(entry: HistorySnapshotEntry): number[] {
  if (entry.kind === 'local') return [entry.id];
  const group = entry.mainEntryIds;
  return group && group.length >= 2 ? [...group] : [entry.mainEntryId];
}

/** Main's undo stack as identity, oldest first. */
function mainUndoIds(session: Session): number[] {
  return session.controller.getHistorySnapshot().flatMap(snapshotMainIds);
}

/** The main steps a window has adopted, in its stack order. */
function adoptedMainIds(report: HistoryRegistration): number[] {
  return report.undo.flatMap((entry) => (
    entry.kind === 'main' ? snapshotMainIds(entry) : []
  ));
}

/**
 * The ids `after` extends `before` by, or null when `after` is not `before`
 * with new entries appended in order. The prefix must survive intact: an
 * undo, a clear or a cap trim inside the window all break it, and none of
 * those bursts can be named as a contiguous group.
 */
function contiguousExtension(before: number[], after: number[]): number[] | null {
  if (after.length < before.length) return null;
  for (let index = 0; index < before.length; index += 1) {
    if (after[index] !== before[index]) return null;
  }
  return after.slice(before.length);
}

/**
 * Whether a window's adopted main steps are a prefix of main's undo stack.
 *
 * A window adopts main's pushes in the order main publishes them, so a report
 * that agrees with main's stack is a prefix of it - never a reordering. A
 * shorter prefix is a window that has not caught up, which is fine. An id
 * main no longer holds, or one out of order, is not: the window's project was
 * built on a step main has since undone.
 */
function reportLinesUpWithMain(session: Session, report: HistoryRegistration): boolean {
  const mainIds = mainUndoIds(session);
  const adopted = adoptedMainIds(report);
  return adopted.length <= mainIds.length
    && adopted.every((id, index) => id === mainIds[index]);
}

/**
 * Which step is on top of the session's merged history.
 *
 * The rule is one sentence: a window's adopted main steps are a prefix of
 * main's stack, and a local step above them is newer than everything main
 * holds - but only if its base is still main's top. Anything else is
 * ambiguous, and an ambiguous order is refused, never guessed.
 */
function mergedUndoTip(session: Session, ledger: SessionHistoryLedger): MergedTip {
  if (ledger.diverged !== null) return { kind: 'refused', reason: ledger.diverged };
  const mainIds = mainUndoIds(session);
  const mainTip = mainIds[mainIds.length - 1] ?? null;

  const branches: Array<{ windowId: number; entryId: number }> = [];
  for (const [windowId, report] of ledger.windows) {
    // A closed window with no local entries has nothing outstanding: its
    // adopted steps are main's own, and main's stack already orders them. Its
    // report is frozen, so letting it fail the prefix check would block every
    // later undo forever for a branch that never existed.
    if (!session.windows.has(windowId)
      && !report.undo.some((entry) => entry.kind === 'local')) {
      continue;
    }
    const adopted = adoptedMainIds(report);
    if (!reportLinesUpWithMain(session, report)) {
      return { kind: 'refused', reason: MERGED_HISTORY_AMBIGUOUS };
    }
    const top = report.undo[report.undo.length - 1];
    if (!top || top.kind !== 'local') continue;
    const base = adopted[adopted.length - 1] ?? null;
    if (base !== mainTip) return { kind: 'refused', reason: MERGED_HISTORY_AMBIGUOUS };
    // A closed window cannot undo its branch any more, but its edits are
    // still in the session project. No main step below them may be undone.
    if (!session.windows.has(windowId)) {
      return { kind: 'refused', reason: MERGED_HISTORY_CLOSED };
    }
    branches.push({ windowId, entryId: top.id });
  }

  if (branches.length > 1) return { kind: 'refused', reason: MERGED_HISTORY_MOVED };
  if (branches.length === 1) {
    return { kind: 'renderer', windowId: branches[0].windowId, entryId: branches[0].entryId };
  }
  if (mainTip === null) return { kind: 'none' };
  return { kind: 'main', mainEntryId: mainTip };
}

/** Main's redo stack as identity, bottom first (the top is the last). */
function mainRedoIds(session: Session): number[] {
  return session.controller.getHistoryRedoSnapshot().flatMap(snapshotMainIds);
}

/**
 * Which step a redo would replay next in the merged history.
 *
 * Redo walks the same one sequence back forward, so it is only meaningful when
 * the undo side is settled at main's tip: a window branch is new work, and new
 * work truncates the redo tail (main's own history clears its redo on publish,
 * a window's does too, but the two stacks are separate).
 *
 * Given that, main's redo top is next UNLESS a window's redo stack disagrees:
 * a local step on a window's redo top was undone more recently than anything
 * main holds, and a main step there must be the very entry main would replay.
 * Any other answer would replay a step out of order or duplicate one the
 * window already shadows.
 */
function mergedRedoTip(session: Session, ledger: SessionHistoryLedger): MergedTip {
  if (ledger.diverged !== null) return { kind: 'refused', reason: ledger.diverged };
  const redoIds = mainRedoIds(session);
  const redoTip = redoIds[redoIds.length - 1] ?? null;
  if (redoTip === null) return { kind: 'none' };

  for (const [windowId, report] of ledger.windows) {
    const live = session.windows.has(windowId);
    const hasLocal = report.undo.some((entry) => entry.kind === 'local')
      || report.redo.some((entry) => entry.kind === 'local');
    // A closed window with no local entries has nothing outstanding: its
    // adopted steps are main's own and its undone steps are not applied. Its
    // report is frozen, so it must not fail a prefix check forever - the same
    // rule the undo path applies to closed history-only reports.
    if (!live && !hasLocal) continue;
    // Same prefix rule as undo: a window that still shows a step main has
    // undone cannot be ordered against main's redo either.
    if (!reportLinesUpWithMain(session, report)) {
      return { kind: 'refused', reason: MERGED_REDO_BLOCKED };
    }
    const redoTop = report.redo[report.redo.length - 1];
    const shadowsRedoTip = report.redo.some((entry) => (
      entry.kind === 'main' && snapshotMainIds(entry).includes(redoTip)
    ));
    if (!live) {
      // A closed window can publish no more, but the local steps it left
      // behind may have discarded main's redo continuation. If it still
      // holds that continuation anywhere on redo, the order is intact;
      // otherwise refuse rather than revive a discarded branch.
      if (!shadowsRedoTip) {
        return { kind: 'refused', reason: MERGED_REDO_BLOCKED };
      }
      continue;
    }
    if (redoTop) {
      if (redoTop.kind === 'local') return { kind: 'refused', reason: MERGED_REDO_LOCAL };
      const redoTopIds = snapshotMainIds(redoTop);
      if (redoTopIds.length > 1) {
        // A grouped step on top of the window redo stack can only be replayed
        // whole, from the window. Main redoing one member would put the two
        // histories on different steps.
        return {
          kind: 'refused',
          reason: redoTopIds.includes(redoTip) ? MERGED_GROUP_REDO : MERGED_REDO_MOVED,
        };
      }
      if (redoTop.mainEntryId !== redoTip) {
        return { kind: 'refused', reason: MERGED_REDO_MOVED };
      }
      // The window's next redo is this very step, so any local entry below it
      // on the undo stack predates it and does not truncate the continuation.
      continue;
    }
    // No redo shadow: a local step on top may postdate the undone step (new
    // work), and only the redo stack could tell us which. Refuse to guess.
    const undoTop = report.undo[report.undo.length - 1];
    if (undoTop && undoTop.kind === 'local') {
      return { kind: 'refused', reason: MERGED_REDO_BLOCKED };
    }
  }
  return { kind: 'main', mainEntryId: redoTip };
}

/**
 * Whether any live window holds authored mutations that no history entry
 * covers (a media import adds assets without a command). Their effect cannot
 * be undone by any stack, so an undo below them would silently keep or drop
 * them depending on the command - refuse the proof, not the ordinary undo.
 */
function hasUnhistoryedWrites(ledger: SessionHistoryLedger): boolean {
  // Closed windows included: the assets a window imported are still in the
  // document after it closes, and only a document switch clears the ledger.
  for (const report of ledger.windows.values()) {
    if (report.unhistoryedWrites > 0) return true;
  }
  return false;
}

/**
 * Materialize one closing window's branch in main as a single synthetic
 * history step, so main and agent undo are not dead for the document until
 * save and reopen (the frozen MERGED_HISTORY_CLOSED refusal).
 *
 * Called from the detached window closed handler BEFORE the window is
 * removed from the session, so the session lookup and every other window
 * report are still exactly as they were while the branch was live. Every
 * condition is checked against data the ledger already holds; if any check
 * cannot be made, or fails, nothing is published and the existing refusals
 * stand verbatim. On success the synthetic step is published without
 * executing it (the current project already is the branch result), the
 * closed report is deleted, and the window id is tombstoned against late
 * traffic. Returns whether the branch was materialized.
 */
export function transferClosedBranch(session: Session, windowId: number): boolean {
  const ledger = currentLedger(session);
  const stash = ledger.branchStash.get(windowId);
  if (!stash) return false;
  const report = ledger.windows.get(windowId);
  if (!report) return false;
  if (ledger.diverged !== null) return false;
  if (ledger.unregisteredWrites > 0) return false;
  if (hasUnhistoryedWrites(ledger)) return false;
  let localToppedReports = 0;
  for (const entry of ledger.windows.values()) {
    if (entry.undo[entry.undo.length - 1]?.kind === 'local') {
      localToppedReports += 1;
    }
  }
  if (localToppedReports !== 1) return false;
  const firstLocal = report.undo.findIndex((entry) => entry.kind === 'local');
  if (firstLocal === -1) return false;
  if (!report.undo.slice(firstLocal).every((entry) => entry.kind === 'local')) return false;
  if (!reportLinesUpWithMain(session, report)) return false;
  const adopted = adoptedMainIds(report);
  const adoptedTip = adopted[adopted.length - 1] ?? null;
  const mainIds = mainUndoIds(session);
  const mainTip = mainIds[mainIds.length - 1] ?? null;
  if (adoptedTip !== mainTip || mainTip !== stash.baseMainTipId) return false;
  let lastPush: Project;
  try {
    lastPush = JSON.parse(stash.lastPushJson) as Project;
  } catch {
    return false;
  }
  if (carriesAuthoredChange(session.controller.getProject(), lastPush)) return false;
  const label = report.undo.slice(firstLocal)
    .map((entry) => (entry.kind === 'local' ? entry.name : ''))
    .join(', ');
  ledger.branchStash.delete(windowId);
  ledger.branchStashAttempted.delete(windowId);
  ledger.windows.delete(windowId);
  ledger.transferred.add(windowId);
  ledger.forceUntaggedNextPush = true;
  ledger.transferredSnapshotJson = JSON.stringify(session.controller.getProject());
  ledger.pendingSyntheticEntryId = session.controller.getNextHistoryEntryId();
  session.controller.publishTransferredBranch(stash.beforeProject, label);
  return true;
}

/**
 * Install the merged-order veto on the session's controller.
 *
 * Both directions are gated now: undo by `mergedUndoTip`, redo by
 * `mergedRedoTip`. The veto returns `'allow'` only for the one case it can
 * prove - the entry is next in the merged order - which is what lets a
 * legitimate step survive after "edit, then undo the edit" (the stale counter
 * cannot see that the edit was undone, the ledger can). With no trustworthy
 * report it stays out of the way, and the counter decides exactly as before.
 */
function installHistoryGuard(session: Session): void {
  session.controller.setHistoryGuard((direction, entryId) => {
    // Nothing to order against: let the history report the empty stack itself.
    if (entryId === null) return null;
    const ledger = currentLedger(session);
    // A synthetic transfer whose announcement broadcast has not fired yet
    // may not be undone: publishing and undoing it inside the one debounce
    // window would collapse into a single untagged broadcast, stranding
    // the survivor with a local restore step and main's redo unreachable.
    // The veto lifts at that send, after which the undo tags normally.
    if (direction === 'undo' && ledger.pendingSyntheticEntryId !== null
      && ledger.pendingSyntheticEntryId === entryId) {
      return 'Cannot undo: a closed window branch was just transferred to the main '
        + 'history and its announcement has not been sent yet. Try again in a moment.';
    }
    // Vetoes always apply: a window branch above main's top makes ANY main
    // step unsafe, whatever else the session has seen. Only the override below
    // needs a clean ledger, because it is a proof.
    const tip = direction === 'undo'
      ? mergedUndoTip(session, ledger)
      : mergedRedoTip(session, ledger);
    if (tip.kind === 'refused') return tip.reason;
    if (tip.kind === 'renderer') return MERGED_HISTORY_MOVED;
    // A live window holding a grouped turn as the top step of the stack this
    // direction would consume may only move that group whole, from the window
    // (which expands it into singles and delegates them in order). Undoing or
    // redoing one member here would strand the rest of the group describing a
    // project main has moved off, so every main-side step into the group is
    // refused, whoever asks. A step above the group is not a member and is
    // ordered by the tip logic above as before.
    for (const [windowId, report] of ledger.windows) {
      if (!session.windows.has(windowId)) continue;
      const stack = direction === 'undo' ? report.undo : report.redo;
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'main' || !top.mainEntryIds || top.mainEntryIds.length < 2) {
        continue;
      }
      if (top.mainEntryIds.includes(entryId)) {
        return direction === 'undo' ? MERGED_GROUP_UNDO : MERGED_GROUP_REDO;
      }
    }
    // An unregistered push may have written the project behind the history's
    // back, and a window may hold authored mutations no command covers, so
    // neither can be part of a proof. The counter keeps its veto; the ordinary
    // version check still decides.
    if (ledger.unregisteredWrites > 0) return null;
    if (hasUnhistoryedWrites(ledger)) return null;
    if (tip.kind === 'main' && tip.mainEntryId === entryId) return 'allow';
    return null;
  });
}

/**
 * Store one window's report, reacting to the two events that invalidate the
 * ledger: a cleared history (the document changed) and a new controller
 * instance (the window reloaded).
 */
function registerWindowHistory(
  session: Session,
  ledger: SessionHistoryLedger,
  windowId: number,
  registration: HistoryRegistration,
): void {
  // A transferred window is tombstoned: a late report must never re-register
  // its frozen branch and re-veto every main undo (see the sync handler).
  if (ledger.transferred.has(windowId)) return;
  const previous = ledger.windows.get(windowId);
  if (previous && previous.instanceId !== registration.instanceId) {
    // A reload rebuilt the renderer around a fresh controller. Its old local
    // steps are gone from its history but their work is still in the session
    // project, so an undo of an older main step could revert them. Refuse
    // until the document changes rather than guess which entries survived.
    // Unhistoryed writes count as retained work too: a window seeded with
    // main's project has empty stacks but may have imported media since.
    if (previous.undo.length > 0
      || previous.redo.length > 0
      || previous.unhistoryedWrites > 0) {
      ledger.diverged = MERGED_HISTORY_RELOADED;
    }
    ledger.windows.set(windowId, registration);
    if (registration.undo[registration.undo.length - 1]?.kind !== 'local') {
      ledger.branchStash.delete(windowId);
      ledger.branchStashAttempted.delete(windowId);
    }
    return;
  }
  if (previous && previous.epoch !== registration.epoch) {
    // The window cleared its history: it is on a new document, and main's
    // entries describe the old one. Dropping them is what keeps an agent undo
    // from resurrecting a document the user has already left - the same
    // outcome the stale counter gave, without keeping the entries around.
    session.controller.forgetHistory();
    rebaseIdleSessionPush.get(session)?.();
    ledger.windows.clear();
    ledger.unregisteredWrites = 0;
    ledger.diverged = null;
    ledger.branchStash.clear();
    ledger.branchStashAttempted.clear();
    ledger.transferred.clear();
    ledger.forceUntaggedNextPush = false;
    ledger.transferredSnapshotJson = null;
    ledger.pendingSyntheticEntryId = null;
    ledger.mainEpoch = session.controller.getHistoryEpoch();
  }
  ledger.windows.set(windowId, registration);
  // The owner undid its branch alive (the top is no longer local), so there
  // is no closed branch left to materialize for this window.
  if (registration.undo[registration.undo.length - 1]?.kind !== 'local') {
    ledger.branchStash.delete(windowId);
    ledger.branchStashAttempted.delete(windowId);
  }
}

/**
 * Maintain a window's branch stash from one accepted renderer push.
 *
 * The first push whose registration top is local, whose adopted main steps
 * line up as a prefix of main's stack with the tip still main's top, and
 * which carries authored change stashes the project from before that push.
 * Later pushes from the same owner while the branch continues update only
 * the last-push snapshot. A push whose top is not local deletes the stash:
 * the owner undid the branch alive, so nothing remains to materialize.
 * Called from the sync handler before the registration is stored, with the
 * project as main held it before this push and after it.
 */
function noteBranchStashOnPush(
  session: Session,
  ledger: SessionHistoryLedger,
  windowId: number,
  registration: HistoryRegistration,
  beforeProject: Project,
  authored: boolean,
  lastPushJson: string,
): void {
  const top = registration.undo[registration.undo.length - 1];
  if (!top || top.kind !== 'local') {
    ledger.branchStash.delete(windowId);
    ledger.branchStashAttempted.delete(windowId);
    return;
  }
  const existing = ledger.branchStash.get(windowId);
  if (existing) {
    existing.lastPushJson = lastPushJson;
    return;
  }
  // Only the first local-topped push can stash: it is the only one whose
  // before-project predates the whole branch. A failed first attempt is
  // remembered, never retried on a later push.
  if (ledger.branchStashAttempted.has(windowId)) return;
  ledger.branchStashAttempted.add(windowId);
  // A base that already contains another window's outstanding local edits
  // can never be the branch's true before-project: materializing onto it
  // would resurrect those edits if their owner undoes them alive before
  // this window closes. The attempted mark above makes the rejection
  // durable even after the competing branch disappears.
  for (const [otherId, otherReport] of ledger.windows) {
    if (otherId === windowId) continue;
    if (otherReport.undo.some((entry) => entry.kind === 'local')) return;
  }
  const previous = ledger.windows.get(windowId);
  if (previous
    && (previous.epoch !== registration.epoch
      || previous.instanceId !== registration.instanceId)) {
    return;
  }
  if (!authored) return;
  if (!reportLinesUpWithMain(session, registration)) return;
  const adopted = adoptedMainIds(registration);
  const mainIds = mainUndoIds(session);
  const adoptedTip = adopted[adopted.length - 1] ?? null;
  const mainTip = mainIds[mainIds.length - 1] ?? null;
  if (adoptedTip !== mainTip) return;
  ledger.branchStash.set(windowId, {
    beforeProject,
    baseMainTipId: adoptedTip,
    lastPushJson,
  });
}

/**
 * Record when an accepted project write came with a registration that
 * contradicts main's history.
 *
 * A registration naming main steps main has already undone is not a stale
 * view to wait out when the PROJECT it describes was ACCEPTED (the window is
 * authoritative for its session): the document now holds work main's history
 * says is undone. Nothing in the stacks can repair that, and the report may
 * be the last this window ever sends - a window that closes takes it out of
 * the merged-order walk. Recording the divergence keeps the refusal after the
 * report is gone.
 *
 * Called only from the project-write path. A bare history report
 * (`editor:report-history`) changes no project: a late report naming a step
 * main has undone is lag, not conflict, and it reconciles when the window
 * adopts that undo and reports again. Its mismatch stays a temporary veto in
 * `mergedUndoTip`, which a clean report clears.
 *
 * It is deliberately not set for a report that merely lags: a window that has
 * not caught up with main's later undos still starts with main's stack, and
 * must not block the ordinary two-undo case once it closes.
 */
function noteRegistrationConflict(
  session: Session,
  ledger: SessionHistoryLedger,
  registration: HistoryRegistration,
): void {
  if (ledger.diverged !== null) return;
  if (reportLinesUpWithMain(session, registration)) return;
  ledger.diverged = MERGED_HISTORY_CONFLICT;
}

/**
 * Why a requested history step cannot be applied, or null when it can.
 *
 * `expectedEntryId` is the main history entry the window had on top when the
 * user pressed undo/redo. Main's history can move between that display and the
 * press - another window, the agent, or a push not yet delivered - and undoing
 * whatever is on top then would reverse a step the user never saw while the
 * window settled the step it did show. Refusing leaves both stacks untouched;
 * without the check the two redo stacks end up naming different commands.
 *
 * An id that is not a positive integer cannot name an entry, so it is refused
 * like a mismatch rather than silently ignored.
 */
function historyStepRefusal(
  controller: EditorController,
  direction: 'undo' | 'redo',
  expectedEntryId: unknown,
): string | null {
  if (expectedEntryId === undefined) return null;
  const top = direction === 'undo'
    ? controller.getUndoEntryId()
    : controller.getRedoEntryId();
  if (typeof expectedEntryId === 'number'
    && Number.isSafeInteger(expectedEntryId)
    && expectedEntryId === top) {
    return null;
  }
  return direction === 'undo'
    ? 'Cannot undo: main\'s history moved since that step was shown, so undoing now '
      + 'would reverse a different step.'
    : 'Cannot redo: main\'s history moved since that step was shown, so redoing now '
      + 'would replay a different step.';
}

/**
 * Send a renderer-originated snapshot to sibling windows in one session.
 * The source window is skipped: it already has the state it sent, and the
 * handler returns the sequence as its acknowledgement. The session's window
 * map is the isolation boundary; no process-wide window list is consulted.
 */
function broadcastRendererSync(
  session: Session,
  senderId: number,
  project: Project,
): number {
  const sequence = (rendererSyncSequences.get(session) ?? 0) + 1;
  rendererSyncSequences.set(session, sequence);

  const payload = JSON.stringify(project);
  for (const contents of session.windows.values()) {
    if (contents.id === senderId || contents.isDestroyed()) continue;
    contents.send('editor:apply-from-main', payload, {
      source: RENDERER_SYNC_SOURCE,
      sequence,
      sessionFilePath: sessionProjectPathOf(session),
      sessionPathKnown: hasSessionProjectPath(session),
      sessionPathReceipt: sessionPathRevisionOf(session),
      ...sessionPathProvenanceOf(session),
      documentEpoch: sessionDocumentEpochOf(session),
    });
  }
  return sequence;
}

export function registerEditorSyncHandlers(
  onRendererSync?: (project: Project, win: BrowserWindow | null) => Promise<void> | void,
): void {
  const timecodeSync = createTimecodeSyncService({
    readAuthority: (session, sender) => {
      const ledger = currentLedger(session);
      const registration = ledger.windows.get(sender.id);
      if (!registration || ledger.transferred.has(sender.id) || ledger.diverged !== null
        || !reportLinesUpWithMain(session, registration)) return null;
      // A fresh report acknowledges receipt, not correctness of a stale
      // main-history prefix. A timecode command must remain undoable in the
      // actual merged ledger; never append over an already-refused order.
      const tip = mergedUndoTip(session, ledger);
      if (tip.kind === 'refused') return null;
      return JSON.stringify([rendererAuthoredRevisions.get(session) ?? 0, registration, tip]);
    },
  });
  ipcMain.handle('editor:prepare-timecode-sync', (event, request: unknown) =>
    timecodeSync.prepare(event.sender, request));
  ipcMain.handle('editor:finalize-timecode-sync', (event, ticket: unknown) =>
    timecodeSync.finalize(event.sender, ticket));
  ipcMain.handle('editor:cancel-timecode-sync', (event) =>
    timecodeSync.cancel(event.sender));

  // A prepared open becomes visible to main as one document switch, never
  // a path-only report. The receipt shares the broadcast/history order.
  ipcMain.handle('project:commit-open', async (event, token: unknown) => {
    const committed = commitPreparedProjectOpen(event?.sender, token);
    if (!committed.success) return committed;
    const { session, project, ...reply } = committed;
    const sequence = (rendererSyncSequences.get(session) ?? 0) + 1;
    rendererSyncSequences.set(session, sequence);
    // The ordinary renderer mirror would have done these side effects.
    // A compositor or selection notification failure must not claim the
    // already committed project/path was rolled back.
    try {
      republishMediaSelection(session);
    } catch (error: unknown) {
      console.warn('[project] Could not refresh selection after opening:', error);
    }
    try {
      await onRendererSync?.(project, BrowserWindow.fromWebContents(event.sender));
    } catch (error: unknown) {
      console.warn('[project] Could not refresh preview after opening:', error);
    }
    return { ...reply, sequence };
  });

  ipcMain.handle(
    'editor:execute',
    async (event, commandName: string, args: Record<string, unknown>) => {
      const controller = controllerForSender(event.sender);
      if (!controller) return { success: false, error: NO_SESSION_ERROR };
      return executorFor(controller).execute(commandName, args);
    },
  );
  // The Index browser's primary transcript rows (upstream PR #504),
  // grouped read-only from the session executor's remembered transcript
  // session. No session, or one that no longer describes this sender's
  // document, answers empty rows with the reason named.
  ipcMain.handle('editor:get-transcript-document', async (event) => {
    const controller = controllerForSender(event.sender);
    if (!controller) {
      return { rows: [], fps: 0, trackId: null, reason: 'no-session', timelineId: null, projectUpdatedAt: '' };
    }
    return executorFor(controller).getTranscriptDocumentForIndex();
  });
  // The session's authoritative project, plus the file it is held in. A window
  // that reloaded rebuilt its store around a fresh empty controller, so this
  // pull is the only thing that puts the document back in front of the user; the
  // path rides along because the project document does not carry its own, and a
  // window that lost it degrades Save into Save As (see ipc/project.ts).
  ipcMain.handle('editor:get-state', (event) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    return {
      success: true,
      data: session.controller.getProject(),
      filePath: sessionProjectPathOf(session),
      sessionPathKnown: hasSessionProjectPath(session),
      // The document epoch this project belongs to, so a window seeding from
      // this pull starts its switch detection at the current document
      // instead of clearing its (empty) history on the next ordinary push.
      documentEpoch: sessionDocumentEpochOf(session),
      sequence: rendererSyncSequences.get(session) ?? 0,
      sessionPathReceipt: sessionPathRevisionOf(session),
      ...sessionPathProvenanceOf(session),
      mainHistory: { undo: mainUndoIds(session), redo: mainRedoIds(session) },
    };
  });
  // `success` is the controller's real boolean, never a constant: undo/redo
  // with an empty history must report failure so Agent/MCP callers do not
  // believe a no-op mutated the timeline.
  //
  // A stale refusal carries its reason in the same `error` field the no-session
  // branch already uses, so a caller can tell "the project moved, so undoing
  // would overwrite work" from "there was nothing to undo". Reporting the two
  // identically is the ambiguity this handler exists to avoid. `data` still
  // carries the unchanged project on both paths, and the success shape is
  // untouched.
  // The reply also carries the session sequence main had reached when it
  // processed the step. A window holds inbound snapshots during a delegation,
  // and one broadcast BEFORE this step carries the project as it was then; the
  // sequence is what lets the window reject it on replay instead of restoring
  // content main has already undone. Pushes broadcast after the step carry a
  // higher sequence and still apply.
  //
  // A successful reply also carries the session's held file path, when its
  // record has one. A held push gated out by the sequence above may be the
  // one broadcast that carried the path announcement, and another window
  // applying that broadcast spends the announcement for the whole session —
  // so the settled window must learn the path from the reply that settles its
  // project, taken together with that project, rather than depend on a push
  // the gate discards. No record, no field: the window's own path stands.
  ipcMain.handle('editor:undo', (event, expectedEntryId?: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    const controller = session.controller;
    const mismatch = historyStepRefusal(controller, 'undo', expectedEntryId);
    if (mismatch) {
      // Only a mismatch names an intervening entry: main's current undo top
      // is the step the returned project actually sits on, so a window
      // adopting that project can reconcile its shadow to it. A guard or
      // stale refusal keeps the expected entry on top and carries none.
      const undoTop = controller.getUndoEntryId();
      return {
        success: false,
        data: controller.getProject(),
        error: mismatch,
        ...(undoTop === null ? {} : { entryId: undoTop }),
      };
    }
    const success = controller.undo();
    const refusal = success ? null : controller.undoRefusalMessage('undo');
    return {
      success,
      data: controller.getProject(),
      ...(success ? { sequence: rendererSyncSequences.get(session) ?? 0 } : {}),
      ...(success && hasSessionProjectPath(session)
        ? { filePath: sessionProjectPathOf(session), sessionPathReceipt: sessionPathRevisionOf(session) }
        : {}),
      ...(refusal ? { error: refusal } : {}),
    };
  });
  ipcMain.handle('editor:redo', (event, expectedEntryId?: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    const controller = session.controller;
    const mismatch = historyStepRefusal(controller, 'redo', expectedEntryId);
    if (mismatch) {
      // As on undo: the undo top names the step the returned project sits
      // on after whatever intervened (a publish, an undo), which is the
      // identity a window adopting that project reconciles against.
      const undoTop = controller.getUndoEntryId();
      return {
        success: false,
        data: controller.getProject(),
        error: mismatch,
        ...(undoTop === null ? {} : { entryId: undoTop }),
      };
    }
    const success = controller.redo();
    const refusal = success ? null : controller.undoRefusalMessage('redo');
    const entryId = success ? controller.getUndoEntryId() : null;
    return {
      success,
      data: controller.getProject(),
      ...(success ? { sequence: rendererSyncSequences.get(session) ?? 0 } : {}),
      ...(success && hasSessionProjectPath(session)
        ? { filePath: sessionProjectPathOf(session), sessionPathReceipt: sessionPathRevisionOf(session) }
        : {}),
      // Which main step was replayed, so a window that had no shadow of it can
      // reconcile instead of appending a second copy.
      ...(entryId === null ? {} : { entryId }),
      ...(refusal ? { error: refusal } : {}),
    };
  });

  // Renderer pushes its authoritative project to main (no history, no echo).
  // setProjectFromMirror, not setProjectSilent: this direction is a FOREIGN
  // change to the session's agent history, so the commands on it go stale and
  // undo refuses rather than rolling the mirror back past the user's own work.
  //
  // A push may carry the window's history registration as well. When it does,
  // the write is accounted for: the ledger knows exactly which renderer steps
  // produced it and in what order, so the ordering check replaces the blind
  // stale counter (see `MergedTip`). A push without one is exactly the old
  // case and still bumps the counter.
  ipcMain.handle('editor:sync-from-renderer', async (
    event,
    projectJson: string,
    filePath?: string | null,
    history?: unknown,
    documentSwitch?: unknown,
  ) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    if (documentSwitch !== undefined && (documentSwitch !== true || (filePath !== null && !isSessionFilePath(filePath)))) {
      return { success: false, error: 'Invalid document switch.' };
    }
    try {
      const parsed = JSON.parse(projectJson);
      const registration = narrowHistoryRegistration(history);
      const before = session.controller.getProject();
      // Tombstone: a window whose branch was materialized at close may still
      // have a push in flight. An authored-equal one is accepted silently
      // (mirrored, but no broadcast and no re-registration, so it cannot
      // resurrect the frozen branch report); an authored-different one is
      // refused and changes nothing.
      if (currentLedger(session).transferred.has(event.sender.id)) {
        if (carriesAuthoredChange(before, parsed)) {
          return {
            success: false,
            error: 'Cannot sync: this window closed and its edits were transferred to the main history.',
          };
        }
        session.controller.setProjectFromMirror(parsed);
        return { success: true, sequence: rendererSyncSequences.get(session) ?? 0 };
      }
      // The stale counter always moves on an authored mirror write, even when
      // the push is registered: the counter is what still protects REDO
      // (phase 2b coordinates it), and a registered push must not leave an
      // old redo entry looking current. The registration instead lets the
      // undo guard PROVE the merged order and override the counter when the
      // step really is the top.
      const authoredChange = carriesAuthoredChange(before, parsed);
      session.controller.setProjectFromMirror(parsed);
      if (authoredChange) {
        rendererAuthoredRevisions.set(session, (rendererAuthoredRevisions.get(session) ?? 0) + 1);
      }
      if (registration) {
        const ledger = currentLedger(session);
        noteBranchStashOnPush(
          session,
          ledger,
          event.sender.id,
          registration,
          before,
          authoredChange,
          JSON.stringify(session.controller.getProject()),
        );
        registerWindowHistory(session, ledger, event.sender.id, registration);
        // The project was accepted, so a registration that contradicts main
        // is a real divergence, not a lagging view: record it while the write
        // is here, and keep it after the window and its report are gone.
        noteRegistrationConflict(session, ledger, registration);
      } else if (authoredChange) {
        currentLedger(session).unregisteredWrites += 1;
      }
      // The window that just replaced the session's project also says which file
      // that project lives in, and a push carries no path of its own when the
      // store's value did not change. Recording it here is what keeps the record
      // describing the project main actually holds: without it, a window whose
      // own snapshot won the session back from an agent switch left main naming
      // the agent's file over the window's project, and a reload then paired the
      // two. A push that carries no path says nothing about the file and leaves
      // the record alone.
      if (filePath !== undefined && (filePath === null || isSessionFilePath(filePath))) {
        if (documentSwitch === true) recordRendererDocumentReplacement(session, filePath);
        else consumeSessionProjectPathAnnouncement(session, filePath);
      }
      const project = session.controller.getProject();
      // Explicitly propagate renderer edits without notifying the controller;
      // siblings adopt this tagged snapshot through setProjectSilent as well.
      const sequence = broadcastRendererSync(session, event.sender.id, project);
      const pathIdentity = {
        documentEpoch: sessionDocumentEpochOf(session),
        sessionFilePath: sessionProjectPathOf(session),
        sessionPathKnown: hasSessionProjectPath(session),
        sessionPathReceipt: sessionPathRevisionOf(session),
        ...sessionPathProvenanceOf(session),
      };
      // The selection this window reported may name media the mirror only just
      // received (an asset imported and selected inside the push debounce);
      // publish it now that the filter can see it (media-selection-sync).
      republishMediaSelection(session);
      await onRendererSync?.(
        project,
        BrowserWindow.fromWebContents(event.sender),
      );
      return { success: true, sequence, ...pathIdentity };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // A window's history, as identity. Idempotent state, not an event stream:
  // the latest report per window replaces the previous one, so a lost message
  // costs nothing that the next report does not restore. It rides its own
  // channel rather than the project push because the stacks change on steps
  // that change no project - settling a delegated undo, for one - and because
  // a push that is refused for a pending local write must not take the
  // history report down with it.
  ipcMain.handle('editor:report-history', (event, registration: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    // Tombstone: a late report from a transferred window is ignored, never
    // re-registered, so it cannot re-veto main undo.
    if (currentLedger(session).transferred.has(event.sender.id)) {
      return { success: true };
    }
    const narrowed = narrowHistoryRegistration(registration);
    if (!narrowed) return { success: false, error: 'Invalid history report.' };
    registerWindowHistory(session, currentLedger(session), event.sender.id, narrowed);
    return { success: true };
  });
}

/**
 * Push this session's main-side changes (agent / MCP) to ITS windows — the
 * main window plus its detached panels, never another session's windows —
 * debounced so a multi-tool agent turn collapses into a single UI update.
 *
 * The debounced window collapses a turn, so the kind it carries is the kind of
 * the WHOLE window, not of the notification that happened to arrive last: an
 * agent that edits and then parks the cursor has still made an edit, and a
 * window that adopted that snapshot as a view update would take the edit off
 * the undo stack and leave the project clean. Only a window in which every
 * notification was a cursor move is reported as `playhead`, which is exactly
 * the claim the receiving side acts on.
 *
 * Attached once when the session's main window is created; the subscription
 * lives and dies with the session's controller, so teardown needs no explicit
 * unsubscribe.
 *
 * The payload is read INSIDE the timer, from the controller, not closed over
 * from the notification. The window is 30ms wide and `setProjectSilent` — the
 * mirror write every renderer push performs — deliberately does not notify, so
 * nothing re-arms the timer and nothing refreshes a captured project: a
 * renderer push landing inside the window left main holding the window's newer
 * state while this callback still carried the snapshot from notify time, and
 * the window then adopted that stale snapshot back over its own edit. Reading
 * the project at send time makes the payload what main actually holds when it
 * is sent, so the only thing this window can deliver is current.
 *
 * The path is read inside the timer for the same reason, and it is taken from
 * the session record rather than compared against the last push: the record
 * knows whether its value has been announced, so a window that chose a path
 * and reported it is never handed it back as if it were news.
 *
 * Reading it does not spend it. A window refuses this push whenever a local
 * write is still outstanding, and clearing the flag here would consume the
 * announcement for a window that never read it — with nothing to re-arm it,
 * so no later push could correct that window and a reload would pair its
 * project with this one. The window spends it by reporting the path it holds
 * (`project:set-session-path`), which only a window that applied the push can
 * do.
 */
export function attachSessionEditorPush(session: Session): void {
  // The merged-order veto lives on the controller so EVERY undo path is
  // covered - the agent's undo tool and MCP included, not just the IPC -
  // because each of them calls the same controller method.
  installHistoryGuard(session);
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let collapsedKind: StateChangeKind = 'playhead';
  // The history revision the last push carried. Diffed at send time to learn
  // how many main steps this window collapsed: a notification fires AFTER its
  // transition, so the window's start cannot be read when it opens.
  let lastSentRevision = session.controller.getHistoryRevision();
  let lastSentUndoIds = mainUndoIds(session);
  let lastSentNextEntryId = session.controller.getNextHistoryEntryId();
  rebaseIdleSessionPush.set(session, () => {
    // A pending burst can include an actual old-document edit. Do not
    // relabel that mixed burst as a clean single command after the clear.
    if (pushTimer !== null) return;
    lastSentRevision = session.controller.getHistoryRevision();
    lastSentUndoIds = mainUndoIds(session);
    lastSentNextEntryId = session.controller.getNextHistoryEntryId();
  });
  session.controller.subscribe((_project, kind) => {
    if (kind === 'edit') collapsedKind = 'edit';
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      // Taken inside the timer, like the project below: a write that lands
      // inside the 30ms window is a change this push is the first to carry.
      const filePath = takeSessionProjectPathAnnouncement(session);
      // The main history entry this push's edit stands for, read at send time
      // like the project above: a window that adopts the snapshot can hand its
      // undo back to the history that owns the command.
      //
      // A single-command window keeps the plain single-id tag, exactly as
      // before. A multi-command window is named as a group only when the
      // burst is provably a run of publishes: the undo stack extended the
      // last sent stack by precisely the new ids, in order, and the revision
      // diff equals that extension length, so every transition in the window
      // appended one of those entries and nothing was undone, redone or
      // cleared in between. Any other burst (an undo folded into the window,
      // a trim at the cap, churn the counters cannot enumerate) stays
      // untagged and keeps the local snapshot undo it had. A playhead push
      // published no command and names none either.
      const revision = session.controller.getHistoryRevision();
      const currentUndoIds = mainUndoIds(session);
      const extension = contiguousExtension(lastSentUndoIds, currentUndoIds);
      const revisionDiff = revision - lastSentRevision;
      // Burst-collapse guard for a just-transferred synthetic step: consumed
      // by this send. A clean synthetic push (revisionDiff 1) tags normally
      // below; a burst collapsing the synthetic step with following publishes
      // in the same window is forced untagged, so the synthetic id never
      // becomes the first member of a grouped agent turn. The baselines
      // below still advance, so the following burst re-baselines cleanly.
      const guardLedger = currentLedger(session);
      let forceUntagged = false;
      let syntheticBroadcast = false;
      let pendingSyntheticId: number | null = null;
      let syntheticOnlyExtension = false;
      if (guardLedger.forceUntaggedNextPush) {
        guardLedger.forceUntaggedNextPush = false;
        pendingSyntheticId = guardLedger.pendingSyntheticEntryId;
        guardLedger.pendingSyntheticEntryId = null;
        forceUntagged = revisionDiff !== 1;
        syntheticBroadcast = revisionDiff === 1;
        const snapshotJson = guardLedger.transferredSnapshotJson;
        guardLedger.transferredSnapshotJson = null;
        if (pendingSyntheticId !== null) {
          // Bind the synthetic tag to the snapshot it represents: a
          // survivor's authored write accepted after the transfer but
          // before this send changes the payload without advancing the
          // history revision, so revisionDiff alone would stamp the
          // synthetic id onto newer renderer work - and undoing it would
          // discard that work. Untagged, the veto those writes deserve
          // (a local tip based on an older main step) stays in place.
          let snapshotMatches = false;
          try {
            snapshotMatches = snapshotJson !== null
              && !carriesAuthoredChange(
                session.controller.getProject(),
                JSON.parse(snapshotJson) as Project,
              );
          } catch {
            snapshotMatches = false;
          }
          if (!snapshotMatches) {
            syntheticBroadcast = false;
            forceUntagged = true;
          } else if (revisionDiff !== 1
            && extension !== null && extension.length === 1
            && extension[0] === pendingSyntheticId) {
            // Intervening transitions netted out (a publish undone inside
            // the window): the only new main step this payload carries is
            // the synthetic itself, so it can still be stamped below -
            // releasing the pending-undo guard after an untagged send
            // would strand survivors that never received its identity.
            syntheticOnlyExtension = true;
            forceUntagged = false;
          }
        }
      }
      // A group is only offered when this window can actually extend the
      // ledger prefix it reports: it must be the session's sole live window
      // (a sibling holding the same group on top would veto a delegated undo
      // of one member), and its latest report must adopt exactly the
      // pre-burst stack (a window missing that base could never line its
      // split report up against main, so its burst keeps the local snapshot
      // undo instead). Members must also be ids allocated since the last
      // send, which excludes a redone entry replayed inside the window: it
      // extends the stack without being a new publish.
      const liveWindows = [...session.windows.values()].filter((win) => !win.isDestroyed());
      let groupEligible = liveWindows.length === 1;
      if (groupEligible) {
        const ledger = currentLedger(session);
        const report = ledger.windows.get(liveWindows[0]!.id);
        const adopted = report ? adoptedMainIds(report) : null;
        // A diverged ledger (a window reloaded holding local work, say) makes
        // the merged-order guard refuse every member from the start, and a
        // closed window's frozen local branch on top of its report refuses
        // the same way (its base can never be this burst's new top). Either
        // state leaves grouped delegation dead while the untagged snapshot
        // undo would have worked, so neither may stamp a group. The
        // unregistered-write and unhistoryed-write barriers are not such
        // states: they only withhold the stale-counter override, and burst
        // members published after them still pass the version check.
        const hasClosedBranch = [...ledger.windows.entries()].some(([windowId, entry]) => (
          !session.windows.has(windowId)
          && entry.undo[entry.undo.length - 1]?.kind === 'local'
        ));
        groupEligible = adopted !== null
          && ledger.diverged === null
          && !hasClosedBranch
          && adopted.length === lastSentUndoIds.length
          && adopted.every((id, index) => id === lastSentUndoIds[index]);
      }
      const mainEntryIds = collapsedKind === 'edit'
        && !forceUntagged
        && groupEligible
        && extension !== null
        && extension.length >= 2
        && revisionDiff === extension.length
        && extension.every((id) => id >= lastSentNextEntryId)
        ? extension
        : null;
      const mainEntryId = mainEntryIds !== null
        ? mainEntryIds[mainEntryIds.length - 1]
        : syntheticOnlyExtension ? pendingSyntheticId
        : collapsedKind === 'edit' && !forceUntagged && revisionDiff === 1
          ? session.controller.getUndoEntryId()
          : null;
      // An undo that empties the stack has no destination entry to tag: the
      // broadcast would arrive untagged and be adopted as a fresh local
      // step over the very shadow it should settle to redo. Stamp the entry
      // that moved instead, so the receiver can settle exactly that step.
      const mainUndoneEntryId = collapsedKind === 'edit' && !forceUntagged
        && mainEntryId === null && mainEntryIds === null && revisionDiff === 1
        && currentUndoIds.length === 0 && lastSentUndoIds.length === 1
        ? lastSentUndoIds[0]
        : null;
      lastSentRevision = revision;
      lastSentUndoIds = currentUndoIds;
      lastSentNextEntryId = session.controller.getNextHistoryEntryId();
      // One sequence per broadcast, drawn here inside the timer like the
      // payload: a burst collapsed into this push draws exactly one, every
      // window of the session gets that same value, and it interleaves with
      // the values renderer broadcasts draw from the same counter.
      const sequence = (rendererSyncSequences.get(session) ?? 0) + 1;
      rendererSyncSequences.set(session, sequence);
      // Read inside the timer like the payload and the path: a switch that
      // lands inside the 30ms window is the first broadcast to carry its
      // epoch, and every later broadcast of the new document carries the
      // same value until the next switch draws another.
      const documentEpoch = sessionDocumentEpochOf(session);
      const metadata = {
        source: MAIN_SYNC_SOURCE,
        kind: collapsedKind,
        sequence,
        ...(mainEntryId === null ? {} : { mainEntryId }),
        ...(mainEntryIds === null ? {} : { mainEntryIds }),
        // Stamped only on the clean synthetic broadcast: a receiver that
        // already confirmed this exact payload as a sibling snapshot must
        // still register the synthetic identity (see useEditorSync).
        ...((syntheticBroadcast || syntheticOnlyExtension) && mainEntryId !== null ? { transferredBranch: true } : {}),
        ...(mainUndoneEntryId === null ? {} : { mainUndoneEntryId }),
        ...(filePath === undefined ? {} : { filePath }),
        documentEpoch,
        sessionFilePath: sessionProjectPathOf(session),
        sessionPathKnown: hasSessionProjectPath(session),
        sessionPathReceipt: sessionPathRevisionOf(session),
        ...sessionPathProvenanceOf(session),
      };
      collapsedKind = 'playhead';
      const payload = JSON.stringify(session.controller.getProject());
      for (const contents of session.windows.values()) {
        if (contents.isDestroyed()) continue;
        contents.send('editor:apply-from-main', payload, metadata);
      }
    }, 30);
  });
}
