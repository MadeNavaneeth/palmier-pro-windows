import type { EditorController } from '../../shared/editor/controller';

// An incompatible authoritative history witness with actual local commands
// cannot safely merge or reassert. Keep that controller blocked across sync
// hook remounts; a real renderer reload creates a fresh controller instead.
const failedControllers = new WeakSet<EditorController>();

export function hasHardMainHistoryFailure(controller: EditorController): boolean {
  return failedControllers.has(controller);
}

export function markHardMainHistoryFailure(controller: EditorController): void {
  failedControllers.add(controller);
}
