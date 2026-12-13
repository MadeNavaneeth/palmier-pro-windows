/**
 * Media-selection sync (upstream PR #491 follow-up, session-scoped like the
 * editor sync in #137).
 *
 * The media-library selection is renderer-local view state owned by whichever
 * window's MediaBin the user clicked in. Project snapshots already mirror to
 * detached windows through editor-sync, but selection never rode along, so a
 * detached Inspector kept showing its own empty selection while the main
 * window's MediaBin drove the asset panel added by #491. This module is the
 * narrow bridge: a window reports its selection, main narrows it, drops ids
 * the session's current project does not carry, remembers it per session,
 * and fans it out to that session's OTHER windows only. A newly opened
 * detached window pulls the remembered selection on mount
 * (media:get-selection), the same pull-on-boot shape as panels:list-detached
 * and editor:get-state. Echo is impossible in both directions: the sender is
 * excluded here, unchanged selections are not re-broadcast, and receiving
 * windows tag the adopted ids as already-sent (see useMediaSelectionSync).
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

/** Latest selection per session; a WeakMap keyed by the session object,
 * following editor-sync, so a closed session's entry dies with it. */
const selectionBySession = new WeakMap<Session, string[]>();

function projectSelectionIds(session: Session, ids: readonly string[]): string[] {
  const known = new Set(session.controller.getProject().media.map((m) => m.id));
  return ids.filter((id) => known.has(id));
}

export function registerMediaSelectionSyncHandlers(): void {
  ipcMain.handle('media:set-selection', (event, payload: unknown) => {
    const session = getSessionForSender(event.sender);
    if (!session) return { ok: false as const, error: NO_SESSION_ERROR };
    const narrowed = narrowMediaSelectionIds(payload);
    if (!narrowed) {
      return { ok: false as const, error: 'Invalid media selection payload' };
    }
    const ids = projectSelectionIds(session, narrowed);
    const previous = selectionBySession.get(session) ?? [];
    if (mediaSelectionIdsEqual(previous, ids)) {
      return { ok: true as const, changed: false };
    }
    selectionBySession.set(session, [...ids]);
    for (const contents of session.windows.values()) {
      if (contents.id === event.sender.id || contents.isDestroyed()) continue;
      contents.send('media:selection-changed', [...ids]);
    }
    return { ok: true as const, changed: true };
  });

  ipcMain.handle('media:get-selection', (event) => {
    const session = getSessionForSender(event.sender);
    if (!session) return [];
    const ids = projectSelectionIds(session, selectionBySession.get(session) ?? []);
    selectionBySession.set(session, [...ids]);
    return ids;
  });
}

