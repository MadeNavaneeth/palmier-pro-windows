/** Internal, session-scoped recovery for a failed local history branch. */
import type { EditorController } from '../../shared/editor/controller';
import {
  hardMainHistoryRecoveryState,
  hardMainHistoryRecoveryNotice,
  settleHardMainHistoryRecovery,
  beginHardMainHistoryRecovery,
  noteHardMainHistoryRecoveryChange,
} from '../store/main-history-authority';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';

const pending = new WeakMap<EditorController, { revision: number; write: Promise<boolean> }>();

/**
 * Dispatch a distinct atomic recovery write for the live hard-failed branch.
 * Its path is always null (an unsaved recovery copy). Dispatch synchronously
 * so beforeunload can send its IPC, but claim success only after main's reply.
 * A late acknowledgement for older local work cannot confirm newer work.
 */
export function preserveHardMainHistoryRecovery(controller: EditorController): Promise<boolean> {
  if (useTimelineStore.getState().controller !== controller) return Promise.resolve(false);
  const store = useProjectStore.getState();
  const name = store.name;
  noteHardMainHistoryRecoveryChange(controller, name);
  const state = hardMainHistoryRecoveryState(controller);
  if (!state) return Promise.resolve(false);
  if (state.savedRevision === state.revision) return Promise.resolve(true);
  const inFlight = pending.get(controller);
  if (inFlight?.revision === state.revision) return inFlight.write;

  beginHardMainHistoryRecovery(controller, state.revision);
  store.recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
  let operation: Promise<unknown>;
  try {
    operation = window.palmier.project.autosave(name, null, controller.serialize(), state.token);
  } catch {
    operation = Promise.resolve(null);
  }
  const write = Promise.resolve(operation).then(
    result => typeof result === 'object' && result !== null
      && (result as { success?: unknown }).success === true,
    () => false,
  ).then(success => {
    const current = useTimelineStore.getState().controller === controller;
    if (current) noteHardMainHistoryRecoveryChange(controller, useProjectStore.getState().name);
    settleHardMainHistoryRecovery(controller, state.revision, success);
    if (current) useProjectStore.getState().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
    if (pending.get(controller)?.write === write) pending.delete(controller);
    return success;
  });
  pending.set(controller, { revision: state.revision, write });
  return write;
}
