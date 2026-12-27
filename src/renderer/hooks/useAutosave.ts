/**
 * useAutosave — debounced crash-recovery autosave (upstream #211).
 *
 * Subscribes to timeline project changes and pushes a snapshot to the main
 * process at most once every `debounceMs`. The snapshot is written to a
 * dedicated recovery file (never the user's .vproj), so an unexpected exit
 * loses at most a few seconds of work instead of the whole session.
 *
 * A clean explicit save is a second lifecycle event: cancel a pending write
 * and clear the current session's recovery file. The dirty-state check after
 * an in-flight write prevents that clear from deleting a newer snapshot made
 * by a subsequent edit.
 */

import { useEffect } from 'react';
import type { EditorController } from '../../shared/editor/controller';
import { useTimelineStore } from '../store/timeline';
import { useProjectStore } from '../store/project';
import type { Project } from '../../shared/types/project';
import {
  hasHardMainHistoryFailure, noteHardMainHistoryRecoveryChange, hardMainHistoryRecoveryNotice,
} from '../store/main-history-authority';
import { preserveHardMainHistoryRecovery } from '../lib/hard-history-recovery';

const DEFAULT_DEBOUNCE_MS = 4000;
type Snapshot = { name: string; filePath: string | null; data: string; epoch: number };

/** Schedule for both ordinary controller notifications and silent peer adoption. */
export function subscribeAutosaveChanges(
  controller: EditorController,
  scheduleAutosave: () => void,
): () => void {
  // An ordinary notification updates the timeline store first, then notifies
  // this subscriber. Only the store-only signal needs the microtask fallback.
  let controllerNotifications = 0;
  let storeNotificationRevision = 0;
  let fallbackQueued = false;
  let disposed = false;
  const unsubscribeController = controller.subscribe(() => {
    controllerNotifications += 1;
    scheduleAutosave();
  });
  const unsubscribeTimeline = useTimelineStore.subscribe((state, previous) => {
    if (state.controller !== controller || state.project === previous.project) return;
    storeNotificationRevision = controllerNotifications;
    if (fallbackQueued) return;
    fallbackQueued = true;
    queueMicrotask(() => {
      fallbackQueued = false;
      if (!disposed && storeNotificationRevision === controllerNotifications
        && useTimelineStore.getState().controller === controller) scheduleAutosave();
    });
  });
  return () => {
    disposed = true;
    unsubscribeController();
    unsubscribeTimeline();
  };
}

export function useAutosave(debounceMs: number = DEFAULT_DEBOUNCE_MS) {
  const controller = useTimelineStore((s) => s.controller);
  useEffect(() => startAutosave(controller, debounceMs), [controller, debounceMs]);
}

/** Own one autosave subscription lifetime; the hook mounts this unchanged. */
export function startAutosave(controller: EditorController, debounceMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSnapshot: Snapshot | null = null;
  let disposed = false;
  const getSnapshot = (): Snapshot => {
    const { name, filePath } = useProjectStore.getState();
    return { name, filePath, data: controller.serialize(), epoch: controller.getHistoryEpoch() };
  };
  const sameSnapshot = (a: Snapshot | null, b: Snapshot) => a !== null
    && a.name === b.name && a.filePath === b.filePath && a.data === b.data && a.epoch === b.epoch;
  const clearSnapshot = (snapshot: Snapshot) => window.palmier.project.recoveryClear(
    undefined, JSON.stringify({ ...(JSON.parse(snapshot.data) as Project), name: snapshot.name }, null, 2), snapshot.filePath,
  );

  const scheduleAutosave = () => {
    if (hasHardMainHistoryFailure(controller)) {
      noteHardMainHistoryRecoveryChange(controller, useProjectStore.getState().name);
      useProjectStore.getState().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      try {
        // A failed branch has a separate recovery identity and never
        // overwrites the live session's ordinary autosave slot.
        if (hasHardMainHistoryFailure(controller)) {
          await preserveHardMainHistoryRecovery(controller);
          return;
        }
        // A project can become clean while a debounce timer is waiting. Do
        // not recreate a recovery file after the explicit save that caused
        // the clean transition.
        if (!useProjectStore.getState().hasUnsavedChanges) {
          lastSnapshot = getSnapshot();
          return;
        }

        const snapshot = getSnapshot();
        // Name/path can change independently of serialized controller data.
        if (sameSnapshot(lastSnapshot, snapshot)) return;
        const result = await window.palmier.project.autosave(snapshot.name, snapshot.filePath, snapshot.data);
        if (disposed || hasHardMainHistoryFailure(controller) || result?.success === false) return;
        const now = getSnapshot();
        if (snapshot.epoch === now.epoch) lastSnapshot = snapshot;

        // The save may have completed while this write was in flight. Clear
        // only the proven snapshot, never a differing newer sibling write.
        if (!useProjectStore.getState().hasUnsavedChanges) {
          await clearSnapshot(snapshot.epoch === now.epoch ? now : snapshot);
        }
      } catch {
        // Autosave is best-effort; never surface errors to the user mid-edit.
      }
    }, debounceMs);
  };

  // Re-snapshot on every project mutation.
  const unsubscribe = subscribeAutosaveChanges(controller, scheduleAutosave);

  // ProjectState.save() marks the project clean only after the real write
  // succeeds. This subscription closes the small timer/in-flight window in
  // which an old autosave could otherwise recreate the cleared snapshot.
  const unsubscribeProject = useProjectStore.subscribe((state, previous) => {
    if (hasHardMainHistoryFailure(controller)) {
      if (state.name !== previous.name || (!previous.hasUnsavedChanges && state.hasUnsavedChanges)) scheduleAutosave();
      return; // No ordinary clean-save recovery clear for an unverified branch.
    }
    if (state.hasUnsavedChanges) {
      if (!previous.hasUnsavedChanges || state.name !== previous.name || state.filePath !== previous.filePath) {
        scheduleAutosave();
      }
      return;
    }
    if (!previous.hasUnsavedChanges) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const now = getSnapshot();
    const prior = lastSnapshot;
    lastSnapshot = now;
    void clearSnapshot(prior && prior.epoch !== now.epoch ? prior : now).catch((error: unknown) => {
      console.warn('[autosave] Could not clear the recovery snapshot:', error);
    });
  });

  // Flush a final snapshot if the window is closing.
  const handleBeforeUnload = () => {
    try {
      if (hasHardMainHistoryFailure(controller)) {
        void preserveHardMainHistoryRecovery(controller);
        return;
      }
      if (!useProjectStore.getState().hasUnsavedChanges) return;
      const data = controller.serialize();
      const { name, filePath } = useProjectStore.getState();
      // Cannot be awaited: `beforeunload` handlers must be synchronous, so the
      // write is dispatched and the page is allowed to go. The main process
      // completes it. Marked `void` because there is no one left to catch.
      void window.palmier.project.autosave(name, filePath, data).catch(() => {});
    } catch {
      /* best effort */
    }
  };
  window.addEventListener('beforeunload', handleBeforeUnload);

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    unsubscribe();
    unsubscribeProject();
    window.removeEventListener('beforeunload', handleBeforeUnload);
  };
}
