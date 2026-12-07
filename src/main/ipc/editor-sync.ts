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
 *   { source: 'main', kind }          a main-side (agent/MCP) notification
 *
 * A main-side `edit` also carries `mainEntryId`, the id of the main history
 * entry it published (see `CommandHistory`). The window tags the one undoable
 * step it adopts with it, so a later UI undo can be handed back to the history
 * that owns the command instead of reversing the adopted snapshot locally.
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
import {
  sessionProjectPathOf,
  takeSessionProjectPathAnnouncement,
  consumeSessionProjectPathAnnouncement,
  isSessionFilePath,
} from '../session-project-path';
import type { EditorController, StateChangeKind } from '../../shared/editor/controller';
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
 * Main-process order for renderer snapshots. The sender is acknowledged with
 * the same sequence, so it can reject an older sibling event that arrives
 * after its own concurrent snapshot has already won the session.
 */
const rendererSyncSequences = new WeakMap<Session, number>();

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
    });
  }
  return sequence;
}

export function registerEditorSyncHandlers(
  onRendererSync?: (project: Project, win: BrowserWindow | null) => Promise<void> | void,
): void {
  ipcMain.handle(
    'editor:execute',
    async (event, commandName: string, args: Record<string, unknown>) => {
      const controller = controllerForSender(event.sender);
      if (!controller) return { success: false, error: NO_SESSION_ERROR };
      return executorFor(controller).execute(commandName, args);
    },
  );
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
  // The reply also carries the renderer sync sequence main had reached when it
  // processed the step. A window holds sibling snapshots during a delegation,
  // and one accepted BEFORE this step carries the project as it was then; the
  // sequence is what lets the window reject it on replay instead of restoring
  // content main has already undone. Sibling pushes accepted after the step
  // carry a higher sequence and still apply.
  ipcMain.handle('editor:undo', (event, expectedEntryId?: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    const controller = session.controller;
    const mismatch = historyStepRefusal(controller, 'undo', expectedEntryId);
    if (mismatch) return { success: false, data: controller.getProject(), error: mismatch };
    const success = controller.undo();
    const refusal = success ? null : controller.undoRefusalMessage('undo');
    return {
      success,
      data: controller.getProject(),
      ...(success ? { sequence: rendererSyncSequences.get(session) ?? 0 } : {}),
      ...(refusal ? { error: refusal } : {}),
    };
  });
  ipcMain.handle('editor:redo', (event, expectedEntryId?: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    const controller = session.controller;
    const mismatch = historyStepRefusal(controller, 'redo', expectedEntryId);
    if (mismatch) return { success: false, data: controller.getProject(), error: mismatch };
    const success = controller.redo();
    const refusal = success ? null : controller.undoRefusalMessage('redo');
    return {
      success,
      data: controller.getProject(),
      ...(success ? { sequence: rendererSyncSequences.get(session) ?? 0 } : {}),
      ...(refusal ? { error: refusal } : {}),
    };
  });

  // Renderer pushes its authoritative project to main (no history, no echo).
  // setProjectFromMirror, not setProjectSilent: this direction is a FOREIGN
  // change to the session's agent history, so the commands on it go stale and
  // undo refuses rather than rolling the mirror back past the user's own work.
  ipcMain.handle('editor:sync-from-renderer', async (
    event,
    projectJson: string,
    filePath?: string | null,
  ) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { success: false, error: NO_SESSION_ERROR };
    try {
      session.controller.setProjectFromMirror(JSON.parse(projectJson));
      // The window that just replaced the session's project also says which file
      // that project lives in, and a push carries no path of its own when the
      // store's value did not change. Recording it here is what keeps the record
      // describing the project main actually holds: without it, a window whose
      // own snapshot won the session back from an agent switch left main naming
      // the agent's file over the window's project, and a reload then paired the
      // two. A push that carries no path says nothing about the file and leaves
      // the record alone.
      if (filePath !== undefined && (filePath === null || isSessionFilePath(filePath))) {
        consumeSessionProjectPathAnnouncement(session, filePath);
      }
      const project = session.controller.getProject();
      // Explicitly propagate renderer edits without notifying the controller;
      // siblings adopt this tagged snapshot through setProjectSilent as well.
      const sequence = broadcastRendererSync(session, event.sender.id, project);
      await onRendererSync?.(
        project,
        BrowserWindow.fromWebContents(event.sender),
      );
      return { success: true, sequence };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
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
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let collapsedKind: StateChangeKind = 'playhead';
  // The history revision the last push carried. Diffed at send time to learn
  // how many main steps this window collapsed: a notification fires AFTER its
  // transition, so the window's start cannot be read when it opens.
  let lastSentRevision = session.controller.getHistoryRevision();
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
      // Named only when the window carries exactly ONE history step. A window
      // that grouped several commands is still one adopted entry in the
      // renderer, and delegating a single main undo for it would reverse one
      // command while dropping the entry that stood for them all - worse than
      // the local snapshot undo it replaced. Until turn grouping lands, a
      // batch keeps that local undo. A playhead push published no command and
      // names none either.
      const revision = session.controller.getHistoryRevision();
      const mainEntryId = collapsedKind === 'edit' && revision - lastSentRevision === 1
        ? session.controller.getUndoEntryId()
        : null;
      lastSentRevision = revision;
      const metadata = {
        source: MAIN_SYNC_SOURCE,
        kind: collapsedKind,
        ...(mainEntryId === null ? {} : { mainEntryId }),
        ...(filePath === undefined ? {} : { filePath }),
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
