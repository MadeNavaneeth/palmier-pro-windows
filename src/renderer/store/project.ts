/**
 * Project store — session metadata (name, file path, dirty/loaded state).
 *
 * The project DATA (media + timeline + settings) lives in the timeline
 * controller, which is the single source of truth. This store only tracks
 * the session shell and delegates save/open/new to that controller, so the
 * saved .vproj is always the complete, unified project.
 */

import { create } from 'zustand';
import { useTimelineStore } from './timeline';
import type { Project, ProjectSaveWitness } from '../../shared/types/project';
import { sameProjectExceptPlayhead } from '../../shared/editor/controller';
import { hasHardMainHistoryFailure, hardMainHistoryRecoveryNotice } from './main-history-authority';

export interface ProjectOpenCoordinator {
  runOpen: (stillCurrent: () => boolean) => Promise<void>;
  beforeSave: () => Promise<void> | void;
  captureSaveWitness?: () => ProjectSaveWitness | null;
  rememberSessionPathReceipt?: (filePath: string | null, receipt: number) => boolean;
  /** A dispatched document open must settle before an earlier async result can author. */
  asyncDocumentAuthority?: () => boolean | Promise<void>;
}

interface ProjectState {
  /** Installed by the live session mirror; open receipts must not be echoed. */
  openCoordinator: ProjectOpenCoordinator | null;
  name: string;
  filePath: string | null;
  isLoaded: boolean;
  hasUnsavedChanges: boolean;
  /** Local document replacement, including same-path and untitled switches. */
  documentSwitchRevision: number;
  /** Marks path adoption already recorded and confirmed in main, not a new report. */
  confirmedSavePathRevision: number;
  /** An accepted remote identity is being verified before local file operations. */
  sessionIdentityUnverified: boolean;
  /**
   * A change from another editor this window refused to apply, or null.
   *
   * Set by `useEditorSync` when an inbound push is dropped because a local
   * write was still outstanding, so the record exists only for the window that
   * threw the push away.
   */
  droppedSync: DroppedSyncConflict | null;
  /**
   * Why a main-history undo/redo this window delegated was refused, or null.
   *
   * The reason is main's own sentence, kept verbatim: main refused because the
   * entry is stale (the project changed since it was applied), and rewording
   * it here would let the two surfaces tell the user different things.
   */
  undoRefusal: string | null;
  /** A failed file-open attempt, not ordinary picker cancellation. */
  openRefusal: { detail: string } | null;
  clearOpenRefusal: () => void;

  createNew: () => void;
  openExisting: () => Promise<void>;
  save: () => Promise<void>;
  setName: (name: string) => void;
  markDirty: () => void;
  markClean: () => void;
  /** Note a refused inbound push, counting it into the open conflict. */
  recordDroppedSync: (kind: DroppedSyncConflict['kind']) => void;
  /**
   * Retire the open conflict: the user dismissed the notice, this window took
   * another editor's state again, or the project was replaced.
   */
  clearDroppedSync: () => void;
  /** Note why main refused a delegated undo/redo, for the app-level notice. */
  recordUndoRefusal: (message: string) => void;
  /** Retire the refusal: the user dismissed it, or a later delegation succeeded. */
  clearUndoRefusal: () => void;
}

/**
 * One refused inbound push, and what the notice has to be true about.
 *
 * Deliberately NOT the payload. A project snapshot is the largest thing the
 * renderer holds, the record outlives the debounce that caused the drop, and
 * keeping one would pin a whole project in memory to render a sentence — while
 * also handing a future reader a second copy of the state that is deliberately
 * not reconciled (see useEditor's dropped-push comment). Two fields are what
 * makes that sentence true:
 *
 *  - `kind` is MAIN's own verdict, forwarded rather than re-derived, and it is
 *    the whole difference between losing work and losing nothing: an `edit`
 *    published a command the user asked for, a `playhead` only moved a cursor.
 *  - `dropped` counts the rest of the turn, because main collapses a multi-tool
 *    turn into one push per 30ms window. A user who lost four edits has to be
 *    told four; a notice that says "a change" once is how a warning stops
 *    being believed.
 *
 * It deliberately does not name the agent tool call that produced the change.
 * Main's push metadata carries the kind and nothing else, so a tool identity
 * would mean widening that IPC contract — a main-process change well outside
 * this fix, and not needed to say what happened.
 */
export interface DroppedSyncConflict {
  kind: 'edit' | 'playhead';
  dropped: number;
}

// Serialize file operations from this renderer. Save pressed during an open
// commit must not capture the new main document's token for the old local
// controller. A failed/cancelled operation must never stall subsequent ones.
let fileOperationTail: Promise<void> | null = null;
function enqueueFileOperation(work: () => Promise<void>): Promise<void> {
  const operation = fileOperationTail ? fileOperationTail.then(work) : work();
  const settled = operation.then(() => undefined, () => undefined);
  fileOperationTail = settled;
  void settled.then(() => { if (fileOperationTail === settled) fileOperationTail = null; });
  return operation;
}
// A main-side document switch may precede the renderer's adoption of it.
// Retire already queued requests when a save receipt proves that happened.
let saveGeneration = 0;

function validPathReceipt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  openCoordinator: null,
  name: 'Untitled Project',
  filePath: null,
  isLoaded: false,
  hasUnsavedChanges: false,
  documentSwitchRevision: 0,
  confirmedSavePathRevision: 0,
  sessionIdentityUnverified: false,
  droppedSync: null,
  undoRefusal: null,
  openRefusal: null,
  clearOpenRefusal: () => set({ openRefusal: null }),

  createNew: () => {
    const controller = useTimelineStore.getState().controller;
    if (hasHardMainHistoryFailure(controller)) {
      set({ sessionIdentityUnverified: true });
      get().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
      return;
    }
    controller.reset();
    useTimelineStore.setState({ rippleRefusal: null });
    // A refusal recorded against the previous document says nothing about this
    // one, so it does not follow the user into it.
    set({
      name: 'Untitled Project',
      filePath: null,
      isLoaded: true,
      hasUnsavedChanges: false,
      documentSwitchRevision: get().documentSwitchRevision + 1,
      droppedSync: null,
      undoRefusal: null,
    });
  },

  openExisting: () => {
    const controller = useTimelineStore.getState().controller;
    const epoch = controller.getHistoryEpoch();
    const historyRevision = controller.getHistoryRevision();
    const generation = saveGeneration;
    const original = JSON.parse(JSON.stringify({ ...controller.getProject(), name: get().name })) as Project;
    const sameDocumentAndAuthoredData = () => {
      if (hasHardMainHistoryFailure(controller) || useTimelineStore.getState().controller !== controller
        || controller.getHistoryEpoch() !== epoch || controller.getHistoryRevision() !== historyRevision
        || saveGeneration !== generation) return false;
      const current = { ...controller.getProject(), name: get().name };
      return sameProjectExceptPlayhead({ ...original, updatedAt: current.updatedAt }, current);
    };
    return enqueueFileOperation(async () => {
      set({ openRefusal: null });
      try {
        if (hasHardMainHistoryFailure(controller)) throw new Error(hardMainHistoryRecoveryNotice(controller));
        if (!sameDocumentAndAuthoredData()) throw new Error('The current project changed. Please open the project again.');
        // A preceding Save As may have updated the path; capture it when this
        // operation starts, while discard consent still covers the same bytes.
        const { filePath, documentSwitchRevision, openCoordinator } = get();
        if (!openCoordinator) throw new Error('The editor session is not ready. Please open the project again.');
        const stillCurrent = () => sameDocumentAndAuthoredData()
          && get().filePath === filePath && get().documentSwitchRevision === documentSwitchRevision
          && get().openCoordinator === openCoordinator;
        await openCoordinator.runOpen(stillCurrent);
        const live = useTimelineStore.getState().controller;
        if (hasHardMainHistoryFailure(controller) || hasHardMainHistoryFailure(live)) {
          throw new Error(hardMainHistoryRecoveryNotice(hasHardMainHistoryFailure(live) ? live : controller));
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error ?? '');
        set({ openRefusal: { detail: detail.trim().slice(0, 1000) } });
        throw error;
      }
    });
  },

  save: () => {
    const controller = useTimelineStore.getState().controller;
    const epoch = controller.getHistoryEpoch();
    const generation = saveGeneration;
    const sameLocalDocument = () => useTimelineStore.getState().controller === controller
      && controller.getHistoryEpoch() === epoch;
    const isCurrentDocument = () => sameLocalDocument() && generation === saveGeneration;
    const retireQueuedSaves = () => { if (isCurrentDocument()) saveGeneration++; };
    const hardHistoryBlocked = () => hasHardMainHistoryFailure(controller)
      || hasHardMainHistoryFailure(useTimelineStore.getState().controller);
    const requireWrittenHistory = () => {
      if (!hardHistoryBlocked()) return;
      retireQueuedSaves();
      // The already-completed write may contain older bytes. Do not
      // promote or repair its path, mark these edits clean, or clear recovery.
      const live = useTimelineStore.getState().controller;
      throw new Error('The file was written. ' + hardMainHistoryRecoveryNotice(hasHardMainHistoryFailure(live) ? live : controller));
    };
    const writeCurrent = async () => {
      if (!isCurrentDocument()) return;
      if (hasHardMainHistoryFailure(controller)) throw new Error(hardMainHistoryRecoveryNotice(controller));
      const coordinator = get().openCoordinator;
      // A live coordinator may resolve verified peer identity before saving;
      // never issue a disk write if this window remains unverified.
      if (!coordinator && get().sessionIdentityUnverified) throw new Error('Project document is still synchronizing. Please try again or reload the window.');
      const openBarrier = coordinator?.beforeSave();
      if (openBarrier) await openBarrier;
      if (!isCurrentDocument()) return;
      if (hasHardMainHistoryFailure(controller)) throw new Error(hardMainHistoryRecoveryNotice(controller));
      if (get().sessionIdentityUnverified) throw new Error('Project document is still synchronizing. Please try again or reload the window.');
      if (get().openCoordinator !== coordinator) throw new Error('The editor session changed. Please try saving again.');
      const witness=coordinator?.captureSaveWitness?.();
      const {name,filePath}=get();
      const projectData=JSON.stringify({...controller.getProject(),name},null,2);
      const result=witness===undefined
        ? await window.palmier.project.save(projectData,filePath||undefined)
        : await window.palmier.project.save(projectData,filePath||undefined,witness);
      if (!result.success) throw new Error(result.error || 'Could not write the project file.');
      requireWrittenHistory();
      if (result.sessionPathSuperseded === true) {
        retireQueuedSaves();
        return;
      }
      if (result.sessionPathReceipt !== undefined && !validPathReceipt(result.sessionPathReceipt)) {
        retireQueuedSaves();
        throw new Error('Could not verify the saved project path.');
      }
      let receipt: number | undefined = result.sessionPathReceipt;
      const isCurrentPath = () => get().filePath === filePath || get().filePath === result.path;
      const repairStalePath = () => {
        if (receipt === undefined || hardHistoryBlocked() || !get().isLoaded || get().sessionIdentityUnverified) return;
        const expectedRevision = receipt;
        const repairPath = get().filePath;
        const repairController = useTimelineStore.getState().controller;
        const repairEpoch = repairController.getHistoryEpoch();
        const repairCoordinator = get().openCoordinator;
        void window.palmier.project.setSessionPath(repairPath, {
          expectedRevision, saveReceipt: 'repair',
        }).then((reply: { success?: unknown; filePath?: unknown; sessionPathReceipt?: unknown } | undefined) => {
          if (!hardHistoryBlocked() && !hasHardMainHistoryFailure(repairController)
            && reply?.success === true && reply.filePath === repairPath
            && validPathReceipt(reply.sessionPathReceipt) && reply.sessionPathReceipt > expectedRevision
            && get().filePath === repairPath && useTimelineStore.getState().controller === repairController
            && repairController.getHistoryEpoch() === repairEpoch && get().openCoordinator === repairCoordinator) {
            repairCoordinator?.rememberSessionPathReceipt?.(repairPath, reply.sessionPathReceipt);
          }
        }).catch((err: unknown) => console.warn('[project] Could not reconcile stale save path:', err));
      };
      if (!isCurrentDocument() || !isCurrentPath()) {
        repairStalePath();
        return;
      }
      if (get().sessionIdentityUnverified) {
        retireQueuedSaves();
        return;
      }
      if (receipt !== undefined) {
        // File completion reserves only a path proposal. Promote it with an
        // owner-bound CAS, then use the actual newer committed receipt.
        const expectedRevision = receipt;
        try {
          const confirmation = await window.palmier.project.setSessionPath(result.path, {
            expectedRevision, saveReceipt: 'confirm',
          });
          requireWrittenHistory();
          if (!confirmation?.success) {
            retireQueuedSaves();
            return;
          }
          if (confirmation.filePath !== result.path || !validPathReceipt(confirmation.sessionPathReceipt)
            || confirmation.sessionPathReceipt <= expectedRevision) {
            throw new Error('Could not verify the saved project path.');
          }
          receipt = confirmation.sessionPathReceipt;
        } catch (error) {
          retireQueuedSaves();
          requireWrittenHistory();
          throw error;
        }
        if (!isCurrentDocument() || !isCurrentPath()) {
          repairStalePath();
          return;
        }
        if (get().sessionIdentityUnverified) {
          retireQueuedSaves();
          return;
        }
        if (!validPathReceipt(receipt)) throw new Error('Could not verify the saved project path.');
        if (get().openCoordinator?.rememberSessionPathReceipt?.(result.path, receipt) === false) {
          retireQueuedSaves();
          return;
        }
      }
      requireWrittenHistory();
      // The write acknowledged the serialized snapshot, not edits made while
      // it was pending. An unresolved peer identity must not mark it clean.
      const current = { ...controller.getProject(), name: get().name };
      const saved = JSON.parse(projectData) as Project;
      const matches = !get().sessionIdentityUnverified
        && sameProjectExceptPlayhead({ ...saved, updatedAt: current.updatedAt }, current);
      set({
        filePath: result.path, hasUnsavedChanges: !matches,
        ...(receipt !== undefined ? { confirmedSavePathRevision: get().confirmedSavePathRevision + 1 } : {}),
      });
      if (!matches) return;
      requireWrittenHistory();
      void window.palmier.project.recoveryClear(undefined, projectData, result.path).catch((err: unknown) => {
        console.warn('[project] Could not clear the crash-recovery snapshot:', err);
      });
    };
    return enqueueFileOperation(writeCurrent);
  },

  setName: (name) => set({ name, hasUnsavedChanges: true }),
  markDirty: () => {
    if (!get().hasUnsavedChanges) set({ hasUnsavedChanges: true });
  },
  markClean: () => set({ hasUnsavedChanges: false }),

  recordDroppedSync: (kind) => {
    const open = get().droppedSync;
    // A dropped edit opens a conflict and its later drops extend it; a dropped
    // cursor move neither opens one nor inherits a count, because a lost
    // cursor position is not a conflict (useEditorSync stays silent for it).
    if (!open || (open.kind === 'playhead' && kind === 'edit')) {
      set({ droppedSync: { kind, dropped: 1 } });
      return;
    }
    set({ droppedSync: { kind: open.kind, dropped: open.dropped + 1 } });
  },
  clearDroppedSync: () => {
    if (get().droppedSync) set({ droppedSync: null });
  },

  recordUndoRefusal: (message) => set({ undoRefusal: message }),
  clearUndoRefusal: () => {
    if (get().undoRefusal) set({ undoRefusal: null });
  },
}));
