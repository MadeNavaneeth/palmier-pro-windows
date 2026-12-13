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
 * A pull that lands after a local click in this window is dropped rather
 * than overwriting the fresher local selection.
 */
export function useMediaSelectionSync(): void {
  const adoptSelectionIds = useMediaPanelStore((s) => s.adoptSelectionIds);

  useEffect(() => {
    let cancelled = false;
    const keyOf = (ids: readonly string[]) => JSON.stringify(ids);
    let lastSentKey = keyOf(useMediaPanelStore.getState().selection.selectedIds);

    const adopt = (ids: readonly string[]) => {
      lastSentKey = keyOf(ids);
      adoptSelectionIds(ids);
    };

    const unsubscribe = useMediaPanelStore.subscribe((state) => {
      const ids = state.selection.selectedIds;
      const key = keyOf(ids);
      if (key === lastSentKey) return;
      lastSentKey = key;
      void window.palmier.mediaSelection.set([...ids]).catch(() => {});
    });

    const off = window.palmier.on('media:selection-changed', (payload: unknown) => {
      const ids = narrowMediaSelectionIds(payload);
      if (!ids) return;
      adopt(ids);
    });

    const keyAtMount = lastSentKey;
    void window.palmier.mediaSelection
      .get()
      .then((payload: unknown) => {
        if (cancelled) return;
        // A click since mount freshened the local selection past the pull;
        // only adopt when nothing changed under us.
        if (keyOf(useMediaPanelStore.getState().selection.selectedIds) !== keyAtMount) return;
        const ids = narrowMediaSelectionIds(payload);
        if (!ids) return;
        adopt(ids);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      off();
      unsubscribe();
    };
  }, [adoptSelectionIds]);
}
