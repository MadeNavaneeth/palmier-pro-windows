import type { EditorController } from '../../shared/editor/controller';

// A contradictory history witness cannot be recovered by a remount of the
// same controller. Keep this failure with the controller, not the hook or
// a transient store flag. A real reload creates a new controller.
const hardMainHistoryFailures = new WeakSet<EditorController>();

export function hasHardMainHistoryFailure(controller: EditorController): boolean {
  return hardMainHistoryFailures.has(controller);
}
export function markHardMainHistoryFailure(controller: EditorController): void {
  hardMainHistoryFailures.add(controller);
}
