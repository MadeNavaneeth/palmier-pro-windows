/**
 * Media-selection sync (upstream PR #491 follow-up, session-scoped like the
 * editor sync in #137).
 *
 * The media-library selection is renderer-local view state owned by whichever
 * window's MediaBin the user clicked in. Project snapshots already mirror to
 * detached windows through editor-sync, but selection never rode along, so a
 * detached Inspector kept showing its own empty selection while the main
 * window's MediaBin drove the asset panel added by #491. This module is the
 * narrow bridge: a window reports its selection, main narrows it, remembers
 * it per session, and fans it out to that session's OTHER windows only,
 * filtered to the ids the session's project carries. A newly opened detached
 * window pulls the remembered selection on mount (media:get-selection), the
 * same pull-on-boot shape as panels:list-detached and editor:get-state. Echo
 * is impossible in both directions: the sender is excluded here, unchanged
 * selections are not re-broadcast, and receiving windows tag the adopted ids
 * as already-sent (see useMediaSelectionSync).
 *
 * The project filter and the remembered selection are deliberately separate.
 * A window that imports an asset and selects it publishes the id before its
 * debounced snapshot reaches main, so the id is remembered but filtered out
 * of the broadcast until the mirror catches up; editor-sync then calls
 * republishMediaSelection so the detached Inspector follows the new asset
 * rather than the selection being dropped for good.
 */

import { ipcMain } from 'electron';
import {
  mediaSelectionIdsEqual,
  narrowMediaSelectionIds,
} from '../../shared/media-panel/selection';
import {
  getSessionForSender,
  NO_SESSION_ERROR,
  type Session,
} from '../sessions';

/** Latest selection each session's windows reported, before the project
 * filter; a WeakMap keyed by the session object, following editor-sync, so a
 * closed session's entry dies with it. Unfiltered on purpose: an id the
 * debounced project mirror has not carried yet must survive until it does. */
const selectionBySession = new WeakMap<Session, string[]>();

/** What each session's windows were last told, for the dedupe below. */
const publishedBySession = new WeakMap<Session, string[]>();

function projectSelectionIds(session: Session, ids: readonly string[]): string[] {
  const known = new Set(session.controller.getProject().media.map((m) => m.id));
  return ids.filter((id) => known.has(id));
}

/**
 * Filter the remembered selection to the session's project and send it to the
 * session's windows except `senderId`. Returns whether anything was sent;
 * an unchanged published selection is not repeated.
 */
function publish(session: Session, senderId?: number): boolean {
  const ids = projectSelectionIds(session, selectionBySession.get(session) ?? []);
  const previous = publishedBySession.get(session) ?? [];
  if (mediaSelectionIdsEqual(previous, ids)) return false;
  publishedBySession.set(session, [...ids]);
  for (const contents of session.windows.values()) {
    if (contents.id === senderId || contents.isDestroyed()) continue;
    contents.send('media:selection-changed', [...ids]);
  }
  return true;
}

export function registerMediaSelectionSyncHandlers(): void {
  ipcMain.handle('media:set-selection', (event, payload: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { ok: false as const, error: NO_SESSION_ERROR };
    const ids = narrowMediaSelectionIds(payload);
    if (!ids) {
      return { ok: false as const, error: 'Invalid media selection payload' };
    }
    const previous = selectionBySession.get(session) ?? [];
    if (mediaSelectionIdsEqual(previous, ids)) {
      return { ok: true as const, changed: false };
    }
    selectionBySession.set(session, [...ids]);
    return { ok: true as const, changed: publish(session, event.sender.id) };
  });

  ipcMain.handle('media:get-selection', (event) => {
    const session = getSessionForSender(event.sender);
    if (!session) return [];
    return projectSelectionIds(session, selectionBySession.get(session) ?? []);
  });
}

/**
 * Re-derive the published selection after the session's project mirror catches
 * up. editor-sync calls this once a renderer's debounced snapshot is accepted:
 * the selection reported alongside that snapshot was filtered against the
 * older mirror, so this delivers the ids the snapshot just made known. Order
 * and sender exclusion do not matter here; the broadcast goes to every window
 * of the session and the receiving windows' echo guard absorbs their own ids.
 */
export function republishMediaSelection(session: Session): void {
  publish(session);
}
