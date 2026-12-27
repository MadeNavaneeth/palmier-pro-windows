import { nanoid } from 'nanoid';
import type { EditorController } from '../../shared/editor/controller';
import type { Project } from '../../shared/types/project';

// A contradictory history witness cannot be recovered by remounting the
// same controller. Its separate recovery checkpoint has the same lifetime.
// A genuine reload creates a fresh controller/token, never reuses the old
// branch's recovery file as the new live session's autosave destination.
interface HardMainHistoryFailure {
  token: string;
  revision: number;
  observedProject: Project;
  observedName?: string;
  savedRevision?: number;
  failedRevision?: number;
}
const hardMainHistoryFailures = new WeakMap<EditorController, HardMainHistoryFailure>();

export function hasHardMainHistoryFailure(controller: EditorController): boolean {
  return hardMainHistoryFailures.has(controller);
}
export function markHardMainHistoryFailure(controller: EditorController): void {
  if (!hardMainHistoryFailures.has(controller)) {
    hardMainHistoryFailures.set(controller, { token: nanoid(), revision: 0, observedProject: controller.getProject() });
  }
}
export function hardMainHistoryRecoveryState(controller: EditorController): HardMainHistoryFailure | undefined {
  const state = hardMainHistoryFailures.get(controller);
  return state && { ...state };
}
export function noteHardMainHistoryRecoveryChange(controller: EditorController, name?: string): void {
  const state = hardMainHistoryFailures.get(controller);
  if (!state) return;
  const project = controller.getProject();
  if (state.observedProject !== project
    || (name !== undefined && state.observedName !== undefined && state.observedName !== name)) {
    state.revision += 1;
  }
  state.observedProject = project;
  if (name !== undefined) state.observedName = name;
}
export function beginHardMainHistoryRecovery(controller: EditorController, revision: number): void {
  const state = hardMainHistoryFailures.get(controller);
  if (state?.revision === revision) state.failedRevision = undefined;
}
export function settleHardMainHistoryRecovery(controller: EditorController, revision: number, success: boolean): void {
  const state = hardMainHistoryFailures.get(controller);
  if (!state || state.revision !== revision) return;
  if (success) {
    state.savedRevision = revision;
    state.failedRevision = undefined;
  } else {
    state.failedRevision = revision;
  }
}
export function hardMainHistoryRecoveryNotice(controller: EditorController, detachedPanel = false): string {
  const state = hardMainHistoryFailures.get(controller);
  const reason = 'Could not sync the editor history.';
  if (state && state.savedRevision === state.revision) {
    return detachedPanel
      ? `${reason} A separate local recovery copy is saved. Close this detached panel, then reload the workspace to review it as an unsaved project.`
      : `${reason} A separate local recovery copy is saved. Reload to review it as an unsaved project.`;
  }
  if (state && state.failedRevision === state.revision) {
    return detachedPanel
      ? `${reason} Could not save a separate local recovery copy. Keep this panel open; do not close or reload yet.`
      : `${reason} Could not save a separate local recovery copy. Keep this window open; do not reload yet.`;
  }
  return detachedPanel
    ? `${reason} Keep this panel open until a separate local recovery copy is confirmed. Do not close or reload yet.`
    : `${reason} Keep this window open until a separate local recovery copy is confirmed.`;
}
