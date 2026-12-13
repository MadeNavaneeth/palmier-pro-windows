import { useEffect } from 'react';
import { narrowMediaSelectionIds } from '../../shared/media-panel/selection';
import { useMediaPanelStore } from '../store/media-panel';

/**
 * Keep this window's media-library selection in step with its session's
 * other windows (PR #491 follow-up).
 *
 * The selection lives in each renderer's own media-panel store: the window
 * whose MediaBin was clicked owns the change, main (media-selection-sync)
 * narrows it, remembers it per session and fans it out to the session's
 * other windows -- a detached Inspector therefore follows the main window's
 * MediaBin, and a detached MediaBin drives the main Inspector, which the
 * project-snapshot mirror alone never carried. On mount the remembered
 * selection is pulled (the boot-pull shape of panels:list-detached), so a
 * panel detached after a click opens already in step.
 *
 * Echo guard: adopted ids are recorded as the last-sent key before they are
 * written to the store, so the subscription below never reports an adoption
 * back to main; main also excludes the sender and dedupes unchanged sets.
 * A pull that lands after a local selection change in this window is dropped
 * rather than overwriting the fresher local selection.
 */

export interface MediaSelectionSyncDeps {
  /** This window's selected ids, read from its media-panel store. */
  getSelectedIds: () => readonly string[];
  /** Write ids adopted from another window into the store. */
  adoptIds: (ids: readonly string[]) => void;
  /** Report this window's selection to main. */
  publish: (ids: string[]) => Promise<unknown>;
  /** Pull the selection main remembers for this session. */
  pull: () => Promise<unknown>;
  /** Subscribe to store changes; the listener re-reads `getSelectedIds`. */
  subscribe: (listener: () => void) => () => void;
  /** Inbound selections from the session's other windows. */
  listen: (listener: (payload: unknown) => void) => () => void;
}

const keyOf = (ids: readonly string[]) => JSON.stringify(ids);

/**
 * The bridge above as a plain factory, so the guard can be exercised without
 * a rendered hook (the same split as createEditorSync).
 *
 * The boot pull is gated on a change COUNT, not on the selection value: a
 * select-then-clear round trip returns to the mount value, and a value check
 * would then adopt a remembered selection over the user's clear. Any local
 * change between mount and the pull resolving wins over the pull.
 */
export function createMediaSelectionSync(
  deps: MediaSelectionSyncDeps,
): { dispose: () => void } {
  let disposed = false;
  let lastSentKey = keyOf(deps.getSelectedIds());
  let changeCount = 0;

  const adopt = (ids: readonly string[]) => {
    // Tagged before the write so the subscription sees no change to report.
    lastSentKey = keyOf(ids);
    deps.adoptIds(ids);
  };

  const unsubscribe = deps.subscribe(() => {
    const ids = deps.getSelectedIds();
    const key = keyOf(ids);
    if (key === lastSentKey) return;
    lastSentKey = key;
    changeCount += 1;
    void deps.publish([...ids]).catch(() => {});
  });

  const unlisten = deps.listen((payload) => {
    const ids = narrowMediaSelectionIds(payload);
    if (!ids) return;
    adopt(ids);
  });

  const changesAtMount = changeCount;
  void deps
    .pull()
    .then((payload) => {
      if (disposed) return;
      // A selection change since mount freshened the local state past the
      // pull; only adopt when nothing changed under us.
      if (changeCount !== changesAtMount) return;
      const ids = narrowMediaSelectionIds(payload);
      if (!ids) return;
      adopt(ids);
    })
    .catch(() => {});

  return {
    dispose: () => {
      disposed = true;
      unlisten();
      unsubscribe();
    },
  };
}

export function useMediaSelectionSync(): void {
  const adoptSelectionIds = useMediaPanelStore((s) => s.adoptSelectionIds);

  useEffect(() => {
    const sync = createMediaSelectionSync({
      getSelectedIds: () => useMediaPanelStore.getState().selection.selectedIds,
      adoptIds: adoptSelectionIds,
      publish: (ids) => window.palmier.mediaSelection.set(ids),
      pull: () => window.palmier.mediaSelection.get(),
      subscribe: (listener) => useMediaPanelStore.subscribe(listener),
      listen: (listener) => window.palmier.on('media:selection-changed', listener),
    });
    return () => sync.dispose();
  }, [adoptSelectionIds]);
}
