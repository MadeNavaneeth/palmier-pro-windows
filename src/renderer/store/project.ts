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
import type { Project } from '../../shared/types/project';
import { sameProjectExceptPlayhead } from '../../shared/editor/controller';

interface ProjectState {
  name: string;
  filePath: string | null;
  isLoaded: boolean;
  hasUnsavedChanges: boolean;
  /** Local document replacement, including same-path and untitled switches. */
  documentSwitchRevision: number;
  /** Marks path adoption already recorded and confirmed in main, not a new report. */
  confirmedSavePathRevision: number;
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

// Serialize explicit saves from this renderer. A second Save after Save As
// must use the first request's chosen path, not open another save dialog.
let saveTail: Promise<void> | null = null;
// A main-side document switch may precede the renderer's adoption of it.
// Retire already queued requests when a save receipt proves that happened.
let saveGeneration = 0;

export const useProjectStore = create<ProjectState>((set, get) => ({
  name: 'Untitled Project',
  filePath: null,
  isLoaded: false,
  hasUnsavedChanges: false,
  documentSwitchRevision: 0,
  confirmedSavePathRevision: 0,
  droppedSync: null,
  undoRefusal: null,

  createNew: () => {
    useTimelineStore.getState().controller.reset();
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

  openExisting: async () => {
    const result = await window.palmier.project.open();
    if (!result.success || !result.data) return;

    try {
      const project: Project = JSON.parse(result.data);
      // Load the full project (media + timeline) into the authoritative controller.
      useTimelineStore.getState().controller.loadProject(project);
      useTimelineStore.setState({ rippleRefusal: null });
      set({
        name: project.name || 'Untitled Project',
        filePath: result.path || null,
        isLoaded: true,
        hasUnsavedChanges: false,
        documentSwitchRevision: get().documentSwitchRevision + 1,
        droppedSync: null,
        undoRefusal: null,
      });
    } catch (err) {
      console.error('Failed to parse project file:', err);
    }
  },

  save: () => {
    const controller = useTimelineStore.getState().controller;
    // A reset/reopen changes epoch even if the path stays the same.
    const epoch = controller.getHistoryEpoch();
    const generation = saveGeneration;
    const sameLocalDocument = () => useTimelineStore.getState().controller === controller
      && controller.getHistoryEpoch() === epoch;
    const isCurrentDocument = () => sameLocalDocument() && generation === saveGeneration;
    const retireQueuedSaves = () => {
      // Requests for a new locally selected document must remain eligible.
      if (isCurrentDocument()) saveGeneration++;
    };
    const writeCurrent = async () => {
      if (!isCurrentDocument()) return;
      const { name, filePath } = get();
      // Serialize when this queued save actually runs, including latest edits.
      const projectData = JSON.stringify({ ...controller.getProject(), name }, null, 2);
      const result = await window.palmier.project.save(projectData, filePath || undefined);
      if (!result.success) {
        // Reject failed saves so the caller reports them rather than treating
        // the current project as saved (upstream #89).
        throw new Error(result.error || 'Could not write the project file.');
      }
      if (result.sessionPathSuperseded === true) {
        retireQueuedSaves();
        return;
      }
      const receipt = typeof result.sessionPathReceipt === 'number' ? result.sessionPathReceipt : undefined;
      const isCurrentPath = () => get().filePath === filePath || get().filePath === result.path;
      const repairStalePath = () => {
        if (receipt !== undefined && get().isLoaded) {
          // A local replacement can precede its main-side path report. Repair
          // only the exact superseded receipt, never a later path.
          void window.palmier.project.setSessionPath(get().filePath, {
            expectedRevision: receipt,
          }).catch((err: unknown) => console.warn('[project] Could not reconcile stale save path:', err));
        }
      };
      if (!isCurrentDocument() || !isCurrentPath()) {
        repairStalePath();
        return;
      }
      if (receipt !== undefined) {
        // Main may have switched documents between finishing the file write
        // and delivering its reply. Confirm the exact receipt before adoption.
        try {
          const confirmation = await window.palmier.project.setSessionPath(result.path, { expectedRevision: receipt });
          if (!confirmation?.success) {
            retireQueuedSaves();
            return;
          }
        } catch (error) {
          retireQueuedSaves();
          throw error;
        }
        if (!isCurrentDocument() || !isCurrentPath()) {
          repairStalePath();
          return;
        }
      }

      // The write acknowledged the serialized snapshot, not edits made while
      // it was pending. Ignore cursor drift and the mutation timestamp (undo
      // can return the authored data to exactly the saved state).
      const current = { ...controller.getProject(), name: get().name };
      const saved = JSON.parse(projectData) as Project;
      const matches = sameProjectExceptPlayhead({ ...saved, updatedAt: current.updatedAt }, current);
      set({
        filePath: result.path, hasUnsavedChanges: !matches,
        ...(receipt !== undefined ? { confirmedSavePathRevision: get().confirmedSavePathRevision + 1 } : {}),
      });
      if (!matches) return;
      // A clean explicit save supersedes the crash-recovery snapshot (#211).
      void window.palmier.project.recoveryClear(undefined, projectData, result.path).catch((err: unknown) => {
        console.warn('[project] Could not clear the crash-recovery snapshot:', err);
      });
    };
    const operation = saveTail ? saveTail.then(writeCurrent) : writeCurrent();
    // One failure must not prevent later saves from running.
    const settled = operation.then(() => undefined, () => undefined);
    saveTail = settled;
    void settled.then(() => { if (saveTail === settled) saveTail = null; });
    return operation;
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
