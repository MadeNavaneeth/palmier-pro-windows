/**
 * Cross-window media-selection sync (PR #491 follow-up): a selection made in
 * one window of a session reaches that session's other windows (a detached
 * Inspector following the main MediaBin) and nobody else; unknown ids and
 * malformed payloads never enter the remembered selection; a newly opened
 * window pulls the remembered selection and sees it filtered to the
 * session's current project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerMediaSelectionSyncHandlers,
  republishMediaSelection,
} from './media-selection-sync';
import {
  addWindow,
  createSession,
  NO_SESSION_ERROR,
  resetSessions,
  type SessionWindow,
} from '../sessions';
import type { Project } from '../../shared/types/project';

type MockIpcHandler = (
  event: { sender: { id: number } },
  ...args: unknown[]
) => unknown;

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, MockIpcHandler>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: MockIpcHandler) => {
      electronMocks.handlers.set(channel, listener);
    },
  },
}));

function fakeWindow(id: number) {
  const win = {
    id,
    destroyed: false,
    sent: [] as Array<{ channel: string; payload: unknown }>,
    isDestroyed: () => win.destroyed,
    send: (channel: string, payload: unknown) => {
      win.sent.push({ channel, payload });
    },
  } as unknown as SessionWindow & {
    sent: Array<{ channel: string; payload: unknown }>;
    destroyed: boolean;
  };
  return win;
}

function handler(channel: string): MockIpcHandler {
  const found = electronMocks.handlers.get(channel);
  if (!found) throw new Error('handler not registered: ' + channel);
  return found;
}

function setSelection(windowId: number, payload: unknown): unknown {
  return handler('media:set-selection')({ sender: { id: windowId } }, payload);
}

function getSelection(windowId: number): unknown {
  return handler('media:get-selection')({ sender: { id: windowId } });
}

/** Point a session controller at a project carrying the given media ids. */
function projectWithMedia(session: ReturnType<typeof createSession>, ids: string[]) {
  const project = {
    version: 1,
    media: ids.map((id) => ({ id })),
    settings: { fps: 30 },
    timeline: { clips: [], tracks: [] },
  } as unknown as Project;
  vi.spyOn(session.controller, 'getProject').mockReturnValue(project);
}

beforeEach(() => {
  resetSessions();
  electronMocks.handlers.clear();
  registerMediaSelectionSyncHandlers();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSessions();
});

describe('media selection sync', () => {
  it('fans a selection out to the session other windows, filtered to known ids', () => {
    const session = createSession();
    projectWithMedia(session, ['a', 'b', 'c']);
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, detached);

    const result = setSelection(1, ['b', 'unknown', 'a']);

    expect(result).toEqual({ ok: true, changed: true });
    expect(detached.sent).toEqual([
      { channel: 'media:selection-changed', payload: ['b', 'a'] },
    ]);
    // The sender never receives its own broadcast back.
    expect(main.sent).toEqual([]);
    expect(getSelection(2)).toEqual(['b', 'a']);
  });

  it('never crosses into another session', () => {
    const one = createSession();
    const two = createSession();
    projectWithMedia(one, ['a']);
    projectWithMedia(two, ['a']);
    const mine = fakeWindow(1);
    const theirs = fakeWindow(9);
    addWindow(one.id, mine);
    addWindow(two.id, theirs);

    setSelection(1, ['a']);

    expect(theirs.sent).toEqual([]);
    expect(getSelection(9)).toEqual([]);
  });

  it('deduplicates an unchanged selection instead of re-broadcasting it', () => {
    const session = createSession();
    projectWithMedia(session, ['a']);
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, detached);

    expect(setSelection(1, ['a'])).toEqual({ ok: true, changed: true });
    expect(setSelection(1, ['a'])).toEqual({ ok: true, changed: false });
    expect(detached.sent).toHaveLength(1);
  });

  it('refuses a malformed payload and keeps the remembered selection', () => {
    const session = createSession();
    projectWithMedia(session, ['a', 'b']);
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, detached);

    setSelection(1, ['a']);
    const refused = setSelection(1, ['b', 42]);

    expect(refused).toMatchObject({ ok: false });
    expect(detached.sent).toHaveLength(1);
    expect(getSelection(2)).toEqual(['a']);
  });

  it('filters the pulled selection to the current project after a switch', () => {
    const session = createSession();
    projectWithMedia(session, ['a', 'b']);
    const main = fakeWindow(1);
    addWindow(session.id, main);
    setSelection(1, ['a', 'b']);

    projectWithMedia(session, ['b']);

    expect(getSelection(1)).toEqual(['b']);
  });

  it('holds a selection naming media the project mirror has not received yet', () => {
    const session = createSession();
    projectWithMedia(session, ['a']);
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, detached);

    // An import is selected inside the renderer's push debounce: the id is
    // real in that window but main's mirror cannot carry it yet, so it is
    // remembered without being broadcast.
    expect(setSelection(1, ['imported'])).toEqual({ ok: true, changed: false });
    expect(detached.sent).toEqual([]);
    expect(getSelection(2)).toEqual([]);

    // The debounced snapshot lands; editor-sync re-publishes the selection.
    projectWithMedia(session, ['a', 'imported']);
    republishMediaSelection(session);

    expect(detached.sent).toEqual([
      { channel: 'media:selection-changed', payload: ['imported'] },
    ]);
    expect(getSelection(2)).toEqual(['imported']);
  });

  it('keeps a filtered selection in its reported order as ids become known', () => {
    const session = createSession();
    projectWithMedia(session, ['a']);
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, detached);

    setSelection(1, ['late', 'a']);
    projectWithMedia(session, ['a', 'late']);
    republishMediaSelection(session);

    expect(detached.sent).toEqual([
      { channel: 'media:selection-changed', payload: ['a'] },
      { channel: 'media:selection-changed', payload: ['late', 'a'] },
    ]);
  });

  it('reports the no-session refusal for an unknown sender', () => {
    expect(setSelection(404, ['a'])).toEqual({ ok: false, error: NO_SESSION_ERROR });
    expect(getSelection(404)).toEqual([]);
  });
});
