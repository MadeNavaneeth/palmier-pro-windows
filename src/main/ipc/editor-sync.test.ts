/**
 * Session-scoped editor sync coverage (upstream #137, Slice 1).
 *
 * `editor:apply-from-main` must reach the main window and detached panels of
 * the session that owns the edit — and nobody else. Renderer-originated edits
 * use a tagged second argument so siblings can replace their controller state
 * without adding a command to their undo history; a main-side (agent/MCP) push
 * carries the kind its controller published, so a window can tell the agent's
 * `set_playhead` (a view update) from the agent's real edits (one undoable
 * step) without guessing from the snapshot. An untagged push stays the
 * conservative undoable default.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachSessionEditorPush,
  registerEditorSyncHandlers,
  transferClosedBranch,
} from './editor-sync';
import {
  addWindow,
  createSession,
  getSessionForSender,
  NO_SESSION_ERROR,
  removeWindow,
  resetSessions,
  type SessionWindow,
} from '../sessions';
import {
  markSessionDocumentSwitch,
  recordSessionProjectPath,
} from '../session-project-path';
import type { EditorController } from '../../shared/editor/controller';

type MockIpcHandler = (
  event: { sender: { id: number } },
  ...args: unknown[]
) => unknown;

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, MockIpcHandler>(),
  fromWebContents: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: MockIpcHandler) => {
      electronMocks.handlers.set(channel, listener);
    },
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  BrowserWindow: {
    fromWebContents: electronMocks.fromWebContents,
    getFocusedWindow: () => null,
  },
}));

const PUSH_DEBOUNCE_MS = 30;
/** Covers the push debounce plus scheduling slack (see editor-sync.ts). */
const PUSH_WAIT_MS = PUSH_DEBOUNCE_MS + 50;

function fakeWindow(
  id: number,
): SessionWindow & {
  sent: Array<{ channel: string; payload: unknown }>;
  calls: Array<{ channel: string; args: unknown[] }>;
  destroyed: boolean;
} {
  const win = {
    id,
    destroyed: false,
    sent: [] as Array<{ channel: string; payload: unknown }>,
    calls: [] as Array<{ channel: string; args: unknown[] }>,
    isDestroyed: () => win.destroyed,
    send: (channel: string, ...args: unknown[]) => {
      win.sent.push({ channel, payload: args[0] });
      win.calls.push({ channel, args });
    },
  };
  return win;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PUSH_WAIT_MS));
}

function syncFrom(windowId: number, project: unknown): Promise<unknown> {
  const handler = electronMocks.handlers.get('editor:sync-from-renderer');
  if (!handler) throw new Error('editor sync handler was not registered');
  return Promise.resolve(handler({ sender: { id: windowId } }, JSON.stringify(project)));
}

/** Report one window's stacks to the ledger, as its history subscriber does. */
function reportHistory(
  windowId: number,
  undo: unknown,
  redo: unknown = [],
  instanceId: string = `window-${windowId}`,
): unknown {
  const handler = electronMocks.handlers.get('editor:report-history');
  if (!handler) throw new Error('editor report-history handler was not registered');
  return handler(
    { sender: { id: windowId } },
    { instanceId, epoch: 0, undo, redo, unhistoryedWrites: 0 },
  );
}

beforeAll(() => {
  registerEditorSyncHandlers();
});

beforeEach(() => {
  resetSessions();
  electronMocks.fromWebContents.mockReset();
  electronMocks.fromWebContents.mockReturnValue(null);
});
afterEach(() => resetSessions());

describe('attachSessionEditorPush (#137 Slice 1)', () => {
  it('tags and delegates the first main edit after a renderer opens a new document', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);
    // The real application reports its initial empty history before loading
    // the project. The next snapshot carries the renderer's new epoch.
    reportHistory(1, []);
    const loaded = { ...session.controller.getProject(), name: 'Renderer opened' };
    const registration = { instanceId: 'window-1', epoch: 1, undo: [], redo: [], unhistoryedWrites: 0 };
    const sender = { sender: { id: 1 } };
    const sync = electronMocks.handlers.get('editor:sync-from-renderer')!;
    expect(await sync(sender, JSON.stringify(loaded), undefined, registration)).toMatchObject({ success: true, sequence: 1, documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0 });
    expect(session.controller.getHistoryRevision()).toBe(1);
    expect(main.calls).toEqual([]);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Main edit' });
    await settle();
    expect(main.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 2, mainEntryId: 1,
    });
    expect(JSON.parse(main.calls[0].args[0] as string).name).toBe('Main edit');

    // The window registers the actual main shadow, as createEditorSync does.
    const report = electronMocks.handlers.get('editor:report-history')!;
    expect(report(sender, { ...registration, undo: [{ kind: 'main', mainEntryId: 1 }] }))
      .toEqual({ success: true });
    const undo = electronMocks.handlers.get('editor:undo')!;
    expect(undo(sender, 1)).toMatchObject({ success: true, data: { name: 'Renderer opened' } });
    await settle();
    expect(main.calls[1].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 3, mainUndoneEntryId: 1,
    });
    expect(report(sender, { ...registration, redo: [{ kind: 'main', mainEntryId: 1 }] }))
      .toEqual({ success: true });
    const redo = electronMocks.handlers.get('editor:redo')!;
    expect(redo(sender, 1)).toMatchObject({ success: true, data: { name: 'Main edit' }, entryId: 1 });
    await settle();
    expect(main.calls[2].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 4, mainEntryId: 1,
    });
  });

  it('rebases a silent cleared-history report without replaying or reusing an old main id', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);
    reportHistory(1, []);
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Old main edit' });
    await settle();
    expect(main.calls[0].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: 1,
    });

    const sender = { sender: { id: 1 } };
    const report = electronMocks.handlers.get('editor:report-history')!;
    expect(report(sender, {
      instanceId: 'window-1', epoch: 1, undo: [], redo: [], unhistoryedWrites: 0,
    })).toEqual({ success: true });
    expect(session.controller.getHistorySnapshot()).toEqual([]);
    expect(main.calls).toHaveLength(1);
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'New main edit' });
    await settle();
    expect(main.calls[1].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 2, mainEntryId: 2,
    });
  });

  it('does not rebase a pending mixed main burst across a renderer document clear', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);
    reportHistory(1, []);
    // Old-document main notification is already pending. The clear and
    // another command occur in that same debounce window.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Old pending main edit' });
    const sender = { sender: { id: 1 } };
    const sync = electronMocks.handlers.get('editor:sync-from-renderer')!;
    const loaded = { ...session.controller.getProject(), name: 'Renderer opened' };
    expect(await sync(sender, JSON.stringify(loaded), undefined, {
      instanceId: 'window-1', epoch: 1, undo: [], redo: [], unhistoryedWrites: 0,
    })).toMatchObject({ success: true, sequence: 1, documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0 });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Mixed main edit' });
    await settle();
    expect(main.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 2 });
    expect(JSON.parse(main.calls[0].args[0] as string).name).toBe('Mixed main edit');

    // The next genuinely separate single command is taggable again.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Next clean main edit' });
    await settle();
    expect(main.calls[1].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 3, mainEntryId: 3,
    });
  });

  it('sends a main-side edit only to the owning session’s windows', async () => {
    const a = createSession();
    const b = createSession();
    const mainA = fakeWindow(1);
    const panelA = fakeWindow(2);
    const mainB = fakeWindow(3);
    addWindow(a.id, mainA);
    addWindow(a.id, panelA);
    addWindow(b.id, mainB);
    attachSessionEditorPush(a);

    a.controller.adoptProject({ ...a.controller.getProject(), name: 'From A agent' });
    await settle();

    const expected = ['editor:apply-from-main'];
    expect(mainA.sent.map((message) => message.channel)).toEqual(expected);
    expect(panelA.sent.map((message) => message.channel)).toEqual(expected);
    expect(mainB.sent).toEqual([]);

    const [first] = mainA.sent;
    expect(JSON.parse(first.payload as string).name).toBe('From A agent');
    // The main-side push is the project plus a tag of its own shape, which
    // cannot be mistaken for the renderer tag that selects the silent branch.
    // It names the main history entry it carries, so the window can delegate
    // that step's undo back here.
    expect(mainA.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: 1 });
  });

  it('tags a cursor move as a playhead, not an edit', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    // What the agent's set_playhead does to the session's controller: the
    // cursor moves and no command is published, so no history entry either.
    session.controller.setPlayhead(120);
    await settle();

    expect(session.controller.canUndo()).toBe(false);
    expect(main.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'playhead', sequence: 1 });
    expect(JSON.parse(main.calls[0].args[0] as string).timeline.playheadFrame).toBe(120);
  });

  it('collapses a cursor move and an edit into one edit-tagged push', async () => {
    // Both orders matter: the tag describes the collapsed window, not whichever
    // notification happened to arrive last, or a turn that ends on a cursor
    // move would be adopted as a view update and lose the edit.
    for (const order of ['playhead-first', 'edit-first'] as const) {
      resetSessions();
      const session = createSession();
      const main = fakeWindow(1);
      addWindow(session.id, main);
      attachSessionEditorPush(session);

      const parkCursor = (): void => session.controller.setPlayhead(90);
      const edit = (): void => session.controller.adoptProject(
        { ...session.controller.getProject(), name: 'Agent rename' },
      );
      if (order === 'playhead-first') {
        parkCursor();
        edit();
      } else {
        edit();
        parkCursor();
      }
      await settle();

      expect(main.calls).toHaveLength(1);
      expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: 1 });
      const pushed = JSON.parse(main.calls[0].args[0] as string);
      expect(pushed.name).toBe('Agent rename');
      expect(pushed.timeline.playheadFrame).toBe(90);
    }
  });

  it('carries the authoritative document epoch and path, unchanged by ordinary edits and path writes', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    // The initial document epoch is explicitly zero; the snapshot path is null.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    await settle();
    expect(main.calls[0].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: 1,
    });

    // The switch the agent's new_project / open_project perform: the path
    // write and the epoch draw are one act. A later ordinary path write
    // (a save, a window report) preserves the epoch instead of drawing one.
    markSessionDocumentSwitch(session, 'C:\\projects\\switched.vproj');
    recordSessionProjectPath(session, 'C:\\projects\\switched.vproj');
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Switched' });
    await settle();
    expect(main.calls[1].args[1]).toMatchObject({ documentEpoch: 1, sequence: 2, sessionPathReceipt: 2, sessionFilePath: 'C:\\projects\\switched.vproj' });

    // An ordinary edit on the new document carries the same epoch: it is
    // not a switch, and a window that applied the switch must not clear
    // its new history for it.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Ordinary' });
    await settle();
    expect(main.calls[2].args[1]).toMatchObject({ documentEpoch: 1, sequence: 3, sessionPathReceipt: 2, sessionFilePath: 'C:\\projects\\switched.vproj' });

    // The next switch draws the next epoch, and the session pull a reloaded
    // window seeds from reports the epoch its project belongs to.
    markSessionDocumentSwitch(session, null);
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'New Untitled' });
    await settle();
    expect(main.calls[3].args[1]).toMatchObject({ documentEpoch: 2, sequence: 4, sessionPathReceipt: 3 });

    const getState = electronMocks.handlers.get('editor:get-state');
    if (!getState) throw new Error('editor:get-state handler was not registered');
    const pulled = getState({ sender: { id: 1 } }) as { documentEpoch?: unknown };
    expect(pulled.documentEpoch).toBe(2);
  });

  it('collapses a burst of edits into one push', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    // The window's last report adopts exactly the pre-burst (empty) stack,
    // which is what makes this burst eligible for a group tag at all.
    reportHistory(1, []);
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Three' });
    await settle();

    expect(main.sent).toHaveLength(1);
    expect(JSON.parse(main.sent[0].payload as string).name).toBe('Three');
    // Three commands collapsed into one push, adopted by the window as ONE entry.
    // Turn grouping (#331 phase 2b): the burst is a provable run of three
    // publishes, so the one adopted window step now names every main entry
    // it stands for, oldest first, with mainEntryId naming the top. A UI undo
    // of the group delegates all three to main instead of reversing one
    // command and dropping the entry that stood for them all.
    expect(main.calls[0].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: 3, mainEntryIds: [1, 2, 3],
    });
  });

  it('stamps a grouped burst that follows a settled single-command push', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    await settle();
    expect(main.calls[0].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: 1,
    });
    reportHistory(1, [{ kind: 'main', mainEntryId: 1 }]);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Three' });
    await settle();

    expect(main.calls).toHaveLength(2);
    expect(main.calls[1].args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 2, mainEntryId: 3, mainEntryIds: [2, 3],
    });
  });

  it('leaves a burst that cannot be enumerated contiguously untagged', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    // An undo folded into the debounce window: the revision diff (4) no longer
    // equals the stack extension (2), so the burst cannot be proven a run of
    // publishes and keeps the untagged local-snapshot adoption it always had.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    session.controller.undo();
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Three' });
    await settle();

    expect(main.calls).toHaveLength(1);
    expect(JSON.parse(main.calls[0].args[0] as string).name).toBe('Three');
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1 });
  });

  it('does not stamp a group when two windows receive the burst', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    const panel = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, panel);
    attachSessionEditorPush(session);
    reportHistory(1, []);
    reportHistory(2, []);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    await settle();

    // Both windows would adopt the group on top; either one's report would
    // then veto the other's delegated undo as a mid-group step. With more
    // than one receiving window the burst stays untagged and each window
    // keeps the one-step local snapshot undo.
    expect(main.calls).toHaveLength(1);
    expect(panel.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1 });
    expect(panel.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1 });
  });

  it('leaves a later clean burst untagged when the window lacks the adopted base prefix', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);
    reportHistory(1, []);

    // First burst cannot be enumerated (an undo folded in), so it lands
    // untagged: main holds [1, 3], the window holds only a local snapshot
    // entry and adopts no main ids.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    session.controller.undo();
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Three' });
    await settle();
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1 });
    reportHistory(1, [{ kind: 'local', id: 1, name: 'replaceProject' }]);

    // A clean [4, 5] burst now extends main provably, but splitting a group
    // for it would report [4, 5], which can never line up as a prefix of
    // [1, 3, 4, 5] - so it too stays untagged, preserving the working local
    // snapshot undo instead of a delegation that can only refuse.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Four' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Five' });
    await settle();

    expect(main.calls).toHaveLength(2);
    expect(JSON.parse(main.calls[1].args[0] as string).name).toBe('Five');
    expect(main.calls[1].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 2 });
  });

  it('does not stamp a redone entry as a newly published group member', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    await settle();
    reportHistory(1, [{ kind: 'main', mainEntryId: 1 }]);
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    await settle();
    reportHistory(1, [
      { kind: 'main', mainEntryId: 1 },
      { kind: 'main', mainEntryId: 2 },
    ]);
    session.controller.undo();
    await settle();
    expect(main.calls[2].args[1]).toEqual(expect.objectContaining({ mainEntryId: 1, sequence: 3 }));
    reportHistory(
      1,
      [{ kind: 'main', mainEntryId: 1 }],
      [{ kind: 'main', mainEntryId: 2 }],
    );

    // Redoing 2 and publishing 3 in one collapsed window grows the stack by
    // [2, 3] with a matching revision diff, but 2 was allocated long before
    // this burst: a replayed entry is not a newly published group member.
    session.controller.redo();
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Three' });
    await settle();

    expect(main.calls).toHaveLength(4);
    expect(main.calls[3].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 4 });
  });

  it('leaves a burst untagged when the ledger has diverged by a reload', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    // The window held a local edit, then reloaded onto an empty main stack:
    // the new instance's empty report diverges the ledger for the rest of
    // the document. Its adopted ids (none) still equal the pre-burst stack,
    // so only the divergence itself can keep this burst untagged.
    reportHistory(1, [{ kind: 'local', id: 1, name: 'addTrack' }], [], 'before-reload');
    reportHistory(1, [], [], 'after-reload');

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    await settle();

    // Delegated members would be refused by the diverged guard from the
    // first step; untagged, the window keeps its working local snapshot undo.
    expect(main.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1 });
  });

  it('leaves a burst untagged while a closed window branch report remains', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    const panel = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, panel);
    attachSessionEditorPush(session);

    // The panel held a local branch and closed; its frozen report stays in
    // the ledger with the branch on top, refusing every main undo below it.
    reportHistory(2, [{ kind: 'local', id: 9, name: 'addTrack' }]);
    removeWindow(2);
    reportHistory(1, []);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    await settle();

    expect(main.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1 });
  });

  it('sequences consecutive main pushes with strictly increasing values', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    const panel = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, panel);
    attachSessionEditorPush(session);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    await settle();
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    await settle();

    expect(main.calls).toHaveLength(2);
    const sequences = main.calls.map((call) => (call.args[1] as { sequence: number }).sequence);
    expect(sequences).toEqual([1, 2]);
    expect(sequences[1]).toBeGreaterThan(sequences[0]);
    // One broadcast, one value: every window of the session gets the same tag.
    expect(panel.calls.map((call) => call.args[1])).toEqual(main.calls.map((call) => call.args[1]));
  });

  it('draws exactly one sequence for a collapsed burst', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'One' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Two' });
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Three' });
    await settle();

    expect(main.calls).toHaveLength(1);
    expect(main.calls[0].args[1]).toEqual(
      expect.objectContaining({ source: 'main', kind: 'edit', sequence: 1 }),
    );

    // The next broadcast proves the burst consumed one increment, not three.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Four' });
    await settle();
    expect(main.calls).toHaveLength(2);
    expect((main.calls[1].args[1] as { sequence: number }).sequence).toBe(2);
  });

  it('interleaves renderer accepts and main pushes on one counter', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, detached);
    attachSessionEditorPush(session);

    const rendererOne = await syncFrom(1, {
      ...session.controller.getProject(),
      name: 'Renderer one',
    }) as { sequence: number };
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Agent one' });
    await settle();
    const rendererTwo = await syncFrom(2, {
      ...session.controller.getProject(),
      name: 'Renderer two',
    }) as { sequence: number };
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Agent two' });
    await settle();

    const mainSequences = main.calls
      .filter((call) => (call.args[1] as { source: string }).source === 'main')
      .map((call) => (call.args[1] as { sequence: number }).sequence);
    expect([rendererOne.sequence, mainSequences[0], rendererTwo.sequence, mainSequences[1]])
      .toEqual([1, 2, 3, 4]);
    expect(rendererOne.sequence).toBe(1);
    expect(rendererTwo.sequence).toBe(3);
  });

  it('skips destroyed windows and leaves other sessions silent', async () => {
    const session = createSession();
    const other = createSession();
    const live = fakeWindow(10);
    const dead = fakeWindow(11);
    dead.destroyed = true;
    const untouched = fakeWindow(12);
    addWindow(session.id, live);
    addWindow(session.id, dead);
    addWindow(other.id, untouched);
    attachSessionEditorPush(session);

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'x' });
    await settle();

    expect(live.sent).toHaveLength(1);
    expect(dead.sent).toEqual([]);
    expect(untouched.sent).toEqual([]);
  });
});

describe('renderer-originated editor sync', () => {
  it('reaches a same-session detached panel and skips every other window', async () => {
    const session = createSession();
    const other = createSession();
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    const otherMain = fakeWindow(3);
    addWindow(session.id, main);
    addWindow(session.id, detached);
    addWindow(other.id, otherMain);
    attachSessionEditorPush(session);

    const project = { ...session.controller.getProject(), name: 'Edited in main' };
    const response = await syncFrom(1, project);
    await settle();

    expect(response).toEqual({ success: true, sequence: 1, documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0 });
    expect(session.controller.getProject().name).toBe('Edited in main');
    expect(main.calls).toEqual([]);
    expect(otherMain.calls).toEqual([]);
    // setProjectSilent did not notify the controller subscription, so the
    // tagged sibling message is the only delivery and cannot start an echo.
    expect(detached.calls).toHaveLength(1);
    expect(detached.calls[0].channel).toBe('editor:apply-from-main');
    expect(JSON.parse(detached.calls[0].args[0] as string).name).toBe('Edited in main');
    expect(detached.calls[0].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'renderer', sequence: 1 });
  });

  it('does not add history on the main mirror or route another session', async () => {
    const session = createSession();
    const other = createSession();
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    const otherMain = fakeWindow(3);
    addWindow(session.id, main);
    addWindow(session.id, detached);
    addWindow(other.id, otherMain);

    const response = await syncFrom(1, {
      ...session.controller.getProject(),
      name: 'No undo entry',
    });

    expect(response).toMatchObject({ success: true });
    expect(session.controller.canUndo()).toBe(false);
    expect(other.controller.getProject().name).not.toBe('No undo entry');
    expect(otherMain.calls).toEqual([]);
  });

  it('assigns bounded, ordered sibling events for concurrent syncs', async () => {
    const session = createSession();
    const windows = [fakeWindow(1), fakeWindow(2), fakeWindow(3), fakeWindow(4)];
    for (const window of windows) addWindow(session.id, window);

    const responses = await Promise.all(windows.map((window, index) => syncFrom(
      window.id,
      { ...session.controller.getProject(), name: `edit-${index}` },
    )));
    const sequences = responses.map((response) => (
      response as { sequence: number }
    ).sequence);
    expect(sequences).toEqual([1, 2, 3, 4]);

    // Each source receives no echo. Every other window receives one message
    // per concurrent sync, and no handler can recursively generate another
    // main-side controller notification.
    for (const [index, window] of windows.entries()) {
      expect(window.calls).toHaveLength(windows.length - 1);
      expect(window.calls.map(({ args }) => args[1])).toEqual(
        sequences
          .filter((_, sequenceIndex) => sequenceIndex !== index)
          .map((sequence) => ({ source: 'renderer', sequence, documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0 })),
      );
    }

    // Model the receiver gate used by useEditorSync: each sender starts with
    // its acknowledgement, and deliveries are deliberately consumed newest
    // first. The sequence gate ignores old deliveries, so every window lands
    // on main's final accepted snapshot and a replay is a no-op.
    interface ReceiverState {
      sequence: number;
      name: string;
    }
    const receiverStates: ReceiverState[] = windows.map((_, index) => ({
      sequence: sequences[index],
      name: `edit-${index}`,
    }));
    let applications = 0;
    const apply = (state: ReceiverState, sequence: number, name: string): void => {
      if (sequence <= state.sequence) return;
      state.sequence = sequence;
      state.name = name;
      applications += 1;
    };
    for (const [index, window] of windows.entries()) {
      const deliveries = window.calls
        .map(({ args }) => ({
          sequence: (args[1] as { sequence: number }).sequence,
          name: JSON.parse(args[0] as string).name as string,
        }))
        .sort((left, right) => right.sequence - left.sequence);
      for (const delivery of deliveries) apply(receiverStates[index], delivery.sequence, delivery.name);
      expect(receiverStates[index].name).toBe(session.controller.getProject().name);
      const afterFirstPass = applications;
      for (const delivery of deliveries) apply(receiverStates[index], delivery.sequence, delivery.name);
      expect(applications).toBe(afterFirstPass);
    }
    expect(applications).toBeLessThanOrEqual(windows.length * (windows.length - 1));
  });
});

describe('sender → controller resolution (handler half)', () => {
  it('routes each window to its own session’s controller', () => {
    const a = createSession();
    const b = createSession();
    addWindow(a.id, fakeWindow(1));
    addWindow(b.id, fakeWindow(2));

    // Same expression every editor:* handler uses in main.
    expect(getSessionForSender({ id: 1 })?.controller).toBe(a.controller);
    expect(getSessionForSender({ id: 2 })?.controller).toBe(b.controller);
    expect(getSessionForSender({ id: 999 })).toBeNull();
  });
});

/**
 * Regression: `editor:undo` / `editor:redo` must really call the sender's
 * controller. They once returned a hardcoded `success: true` while never
 * invoking undo/redo, so Agent/MCP undo reported success and changed nothing.
 */
describe('editor:undo / editor:redo', () => {
  function invoke(channel: 'editor:undo' | 'editor:redo', windowId: number, entryId?: number): {
    success: boolean;
    data: { name: string };
    error?: string;
    entryId?: number;
    filePath?: string | null;
  } {
    const handler = electronMocks.handlers.get(channel);
    if (!handler) throw new Error(`${channel} handler was not registered`);
    return handler({ sender: { id: windowId } }, entryId) as {
      success: boolean;
      data: { name: string };
      error?: string;
      entryId?: number;
      filePath?: string | null;
    };
  }

  /** A main-side (agent/MCP) edit: one undoable history entry. */
  function mainSideEdit(controller: EditorController, name: string): void {
    controller.adoptProject({ ...controller.getProject(), name });
  }

  it('undoes a main-process edit and reports success', () => {
    const session = createSession();
    addWindow(session.id, fakeWindow(1));
    const original = session.controller.getProject().name;

    mainSideEdit(session.controller, 'Agent rename');
    expect(session.controller.getProject().name).toBe('Agent rename');

    const response = invoke('editor:undo', 1);

    expect(response.success).toBe(true);
    expect(response.data.name).toBe(original);
    expect(session.controller.getProject().name).toBe(original);
    expect(session.controller.canUndo()).toBe(false);
  });

  it('carries the held session file path on a successful undo/redo reply', () => {
    const session = createSession();
    addWindow(session.id, fakeWindow(1));
    recordSessionProjectPath(session, 'C:\\projects\\held.vproj');
    mainSideEdit(session.controller, 'Agent rename');

    // A held push gated out at the window's drain may be the one broadcast
    // that announced this path, so the settled reply must carry it.
    expect(invoke('editor:undo', 1).filePath).toBe('C:\\projects\\held.vproj');
    expect(invoke('editor:redo', 1).filePath).toBe('C:\\projects\\held.vproj');
  });

  it('re-applies the undone edit with redo', () => {
    const session = createSession();
    addWindow(session.id, fakeWindow(1));

    mainSideEdit(session.controller, 'Agent rename');
    invoke('editor:undo', 1);
    expect(session.controller.getProject().name).not.toBe('Agent rename');

    const response = invoke('editor:redo', 1);

    expect(response.success).toBe(true);
    expect(response.data.name).toBe('Agent rename');
    expect(session.controller.getProject().name).toBe('Agent rename');
  });

  it('reports failure — not a hardcoded true — with nothing to undo or redo', () => {
    const session = createSession();
    addWindow(session.id, fakeWindow(1));

    expect(invoke('editor:undo', 1).success).toBe(false);
    expect(invoke('editor:redo', 1).success).toBe(false);

    // Second undo drains the single history entry, so the repeat is a no-op
    // that must not claim to have changed anything.
    mainSideEdit(session.controller, 'Agent rename');
    expect(invoke('editor:undo', 1).success).toBe(true);
    expect(invoke('editor:undo', 1).success).toBe(false);
  });

  it('mirrors the controller return value instead of re-deriving it', () => {
    const session = createSession();
    addWindow(session.id, fakeWindow(1));
    mainSideEdit(session.controller, 'Agent rename');

    // A controller that refuses the undo while `canUndo()` is still true: only
    // a handler that forwards the real return value can report this honestly.
    const undo = vi.spyOn(session.controller, 'undo').mockReturnValue(false);

    const response = invoke('editor:undo', 1);

    expect(undo).toHaveBeenCalledTimes(1);
    expect(response.success).toBe(false);
    expect(response.data.name).toBe('Agent rename');
  });

  it('refuses a step that is no longer main’s top, naming why', () => {
    const session = createSession();
    addWindow(session.id, fakeWindow(1));
    mainSideEdit(session.controller, 'First');
    const firstId = session.controller.getUndoEntryId();
    mainSideEdit(session.controller, 'Second');
    const secondId = session.controller.getUndoEntryId();
    expect(firstId).not.toBe(secondId);

    // The window still shows the first step, but main's top is the second.
    const refused = invoke('editor:undo', 1, firstId!);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('history moved');
    // A mismatch refusal names the entry the returned project sits on, so a
    // window adopting that project can reconcile its shadow to the
    // intervening step instead of suppressing its push as an echo.
    expect(refused.entryId).toBe(secondId);
    // Neither stack moved, and the project is untouched.
    expect(session.controller.getProject().name).toBe('Second');
    expect(session.controller.getUndoEntryId()).toBe(secondId);
    expect(session.controller.canRedo()).toBe(false);

    // The step main actually holds still goes through...
    expect(invoke('editor:undo', 1, secondId!).success).toBe(true);
    // ...and an id that cannot name any entry is refused the same way.
    expect(invoke('editor:undo', 1, -1).success).toBe(false);
    expect(invoke('editor:redo', 1, 999).success).toBe(false);
  });

  it('undoes only the sender’s session, leaving the other project untouched', () => {
    const a = createSession();
    const b = createSession();
    addWindow(a.id, fakeWindow(1));
    addWindow(b.id, fakeWindow(2));
    const aNameBefore = a.controller.getProject().name;
    const bNameBefore = b.controller.getProject().name;

    mainSideEdit(a.controller, 'A agent');
    mainSideEdit(b.controller, 'B agent');

    const response = invoke('editor:undo', 1);

    // Undo returns the snapshot captured before the adopt, and `data` is the
    // post-undo project.
    expect(response.success).toBe(true);
    expect(response.data.name).toBe(aNameBefore);
    expect(a.controller.getProject().name).toBe(aNameBefore);
    expect(a.controller.canUndo()).toBe(false);
    // Session B keeps its edit and its history: no cross-session undo.
    expect(b.controller.getProject().name).toBe('B agent');
    expect(b.controller.canUndo()).toBe(true);

    // ...and B's own sender still undoes B, which A cannot see or redo for it.
    expect(invoke('editor:undo', 2).data.name).toBe(bNameBefore);
    expect(b.controller.canUndo()).toBe(false);
    expect(a.controller.getProject().name).toBe(aNameBefore);
  });

  it('refuses an unknown sender with NO_SESSION_ERROR', () => {
    expect(invoke('editor:undo', 999)).toEqual({
      success: false,
      error: NO_SESSION_ERROR,
    });
    expect(invoke('editor:redo', 999)).toEqual({
      success: false,
      error: NO_SESSION_ERROR,
    });
  });

  it('leaves renderer-sync propagation intact while undoing', async () => {
    const session = createSession();
    const other = createSession();
    const main = fakeWindow(1);
    const detached = fakeWindow(2);
    const otherMain = fakeWindow(3);
    addWindow(session.id, main);
    addWindow(session.id, detached);
    addWindow(other.id, otherMain);
    attachSessionEditorPush(session);

    // A main-side (agent/MCP) edit still pushes the untagged payload to both
    // of this session's windows and nowhere else.
    mainSideEdit(session.controller, 'Agent rename');
    await settle();
    expect(main.calls).toHaveLength(1);
    expect(detached.calls).toHaveLength(1);
    expect(otherMain.calls).toEqual([]);

    // A renderer edit still propagates to siblings only: tagged, acknowledged,
    // and never echoed to its own sender.
    const response = await syncFrom(1, {
      ...session.controller.getProject(),
      name: 'Edited in main',
    });
    await settle();
    // One counter for the session: the main push above drew sequence 1, so
    // this renderer broadcast is acknowledged with the next value.
    expect(response).toEqual({ success: true, sequence: 2, documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0 });
    expect(main.calls).toHaveLength(1);
    expect(detached.calls).toHaveLength(2);
    expect(detached.calls[1].args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'renderer', sequence: 2 });
    expect(JSON.parse(detached.calls[1].args[0] as string).name).toBe('Edited in main');
    expect(otherMain.calls).toEqual([]);

    // Undo does NOT reach past the renderer snapshot. The agent edit captured
    // its inverse before the user's project arrived, so undoing it now would
    // discard the work the user just did — the whole-document case replacing
    // the project outright, the per-clip case silently reverting one clip. The
    // undo refuses, the renderer's project stays, and there is nothing to redo
    // because nothing was undone. The renderer snapshot still authored no undo
    // step here, which is what the previous expectation also asserted.
    const undo = invoke('editor:undo', 1);
    expect(undo.success).toBe(false);
    expect(session.controller.getProject().name).toBe('Edited in main');
    expect(session.controller.canRedo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('stale');
  });

  it('reports why the undo refused, so a caller can tell it from an empty stack', async () => {
    // `success: false` alone is ambiguous: it covers both "there was nothing to
    // undo" and "undoing now would overwrite work since". The agent surface
    // already distinguishes them, and the IPC now does too, in the same `error`
    // field this handler already uses for its other failure.
    const session = createSession();
    addWindow(session.id, fakeWindow(1));

    // An empty stack: no reason, so the shape stays exactly as it was.
    expect(invoke('editor:undo', 1)).toEqual({
      success: false,
      data: expect.objectContaining({ name: expect.any(String) }),
    });

    mainSideEdit(session.controller, 'Agent rename');
    await syncFrom(1, { ...session.controller.getProject(), name: 'Edited in main' });

    const refused = invoke('editor:undo', 1);
    expect(refused.success).toBe(false);
    expect(refused.error).toBe(
      'Cannot undo: the project changed since that step was applied, so undoing it would '
      + 'overwrite work done since. Undo it from the window instead.',
    );
    // Same wording as the agent's receipt: one source, so the two cannot drift.
    expect(refused.error).toBe(session.controller.undoRefusalMessage('undo'));
  });

  it('a playhead-only push leaves the main-side undo working', async () => {
    // The IPC shape of the correction: a cursor move reaches main on nearly
    // every push, and it must not cost the caller an undo.
    const session = createSession();
    addWindow(session.id, fakeWindow(1));
    mainSideEdit(session.controller, 'Agent rename');
    expect(session.controller.getProject().name).toBe('Agent rename');

    const project = session.controller.getProject();
    await syncFrom(1, {
      ...project,
      timeline: { ...project.timeline, playheadFrame: 99 },
    });

    const undone = invoke('editor:undo', 1);
    expect(undone.success).toBe(true);
    expect(undone).not.toHaveProperty('error');
    expect(session.controller.getProject().name).not.toBe('Agent rename');
  });
});

describe('closed branch transfer broadcast (#331)', () => {
  async function syncRegistered(
    windowId: number,
    project: unknown,
    registration: unknown,
  ): Promise<unknown> {
    const handlerFn = electronMocks.handlers.get('editor:sync-from-renderer');
    if (!handlerFn) throw new Error('editor sync handler was not registered');
    return handlerFn({ sender: { id: windowId } }, JSON.stringify(project), undefined, registration);
  }

  function branchRegistration(baseId: number): unknown {
    return {
      instanceId: 'window-2',
      epoch: 0,
      undo: [
        { kind: 'main', mainEntryId: baseId },
        { kind: 'local', id: 10, name: 'moveClip' },
      ],
      redo: [],
      unhistoryedWrites: 0,
    };
  }

  async function setupBranch() {
    const session = createSession();
    const main = fakeWindow(1);
    const panel = fakeWindow(2);
    addWindow(session.id, main);
    addWindow(session.id, panel);
    attachSessionEditorPush(session);
    reportHistory(1, []);
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Base' });
    const baseId = session.controller.getUndoEntryId()!;
    await settle();
    reportHistory(1, [{ kind: 'main', mainEntryId: baseId }]);
    reportHistory(2, [{ kind: 'main', mainEntryId: baseId }]);
    const branchProject = { ...session.controller.getProject(), name: 'Branch' };
    await syncRegistered(2, branchProject, branchRegistration(baseId));
    return { session, main, panel, baseId };
  }

  it('7a. tags the clean synthetic broadcast with kind edit, the synthetic id and a drawn sequence', async () => {
    const { session, main, baseId } = await setupBranch();
    expect(main.calls).toHaveLength(2);

    expect(transferClosedBranch(session, 2)).toBe(true);
    const syntheticId = session.controller.getUndoEntryId()!;
    expect(syntheticId).toBe(baseId + 1);
    removeWindow(2);
    await settle();

    expect(main.calls).toHaveLength(3);
    const last = main.calls[main.calls.length - 1]!;
    expect(JSON.parse(last.args[0] as string).name).toBe('Branch');
    expect(last.args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 3, mainEntryId: syntheticId, transferredBranch: true,
    });
  });

  it('7b. forces a same-window agent burst untagged, then groups the next burst excluding the synthetic', async () => {
    const { session, main, baseId } = await setupBranch();

    expect(transferClosedBranch(session, 2)).toBe(true);
    const syntheticId = session.controller.getUndoEntryId()!;
    removeWindow(2);
    // Agent edits landing in the same 30ms window as the synthetic publish
    // collapse into its broadcast: the guard forces that broadcast untagged
    // so the synthetic id cannot become the first group member.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Agent One' });
    const agentOneId = session.controller.getUndoEntryId()!;
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Agent Two' });
    const agentTwoId = session.controller.getUndoEntryId()!;
    await settle();

    expect(main.calls).toHaveLength(3);
    const collapsed = main.calls[main.calls.length - 1]!;
    expect(JSON.parse(collapsed.args[0] as string).name).toBe('Agent Two');
    expect(collapsed.args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 3 });

    // The window reports the shadow stack it now holds; the send baselines
    // moved past the synthetic and the collapsed burst in that send.
    reportHistory(1, [baseId, syntheticId, agentOneId, agentTwoId]
      .map((mainEntryId) => ({ kind: 'main', mainEntryId })));
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Next One' });
    const nextOneId = session.controller.getUndoEntryId()!;
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Next Two' });
    const nextTwoId = session.controller.getUndoEntryId()!;
    await settle();

    expect(main.calls).toHaveLength(4);
    const groupedCall = main.calls[main.calls.length - 1]!;
    expect(JSON.parse(groupedCall.args[0] as string).name).toBe('Next Two');
    expect(groupedCall.args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main',
      kind: 'edit',
      sequence: 4,
      mainEntryId: nextTwoId,
      mainEntryIds: [nextOneId, nextTwoId],
    });

    // Whole-group delegation still works after: expanded to singles, each
    // member undoes in main one at a time.
    const singles = [baseId, syntheticId, agentOneId, agentTwoId, nextOneId, nextTwoId]
      .map((mainEntryId) => ({ kind: 'main', mainEntryId }));
    reportHistory(1, singles);
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Next One');
    reportHistory(1, singles.slice(0, singles.length - 1));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Agent Two');
  });

  it('7c. leaves the synthetic broadcast untagged when a survivor write landed after the transfer', async () => {
    const { session, main, baseId } = await setupBranch();

    expect(transferClosedBranch(session, 2)).toBe(true);
    removeWindow(2);
    // The survivor's authored write is accepted by main after the transfer
    // published but before its broadcast fires. It changes main's project
    // without advancing the history revision, so the tag must be bound to
    // the snapshot the synthetic represents, not stamped on this payload.
    await syncRegistered(1, { ...session.controller.getProject(), name: 'Survivor edit' }, {
      instanceId: 'window-1',
      epoch: 0,
      undo: [
        { kind: 'main', mainEntryId: baseId },
        { kind: 'local', id: 77, name: 'survivorEdit' },
      ],
      redo: [],
      unhistoryedWrites: 0,
    });
    await settle();

    const last = main.calls[main.calls.length - 1]!;
    expect(JSON.parse(last.args[0] as string).name).toBe('Survivor edit');
    expect(last.args[1]).toEqual({ documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 4 });
  });

  it('7d. stamps the undone entry when an undo empties the main stack', async () => {
    const session = createSession();
    const main = fakeWindow(1);
    addWindow(session.id, main);
    attachSessionEditorPush(session);
    reportHistory(1, []);
    const initialName = session.controller.getProject().name;

    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Only' });
    const onlyId = session.controller.getUndoEntryId()!;
    await settle();
    expect(main.calls[main.calls.length - 1]!.args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 1, mainEntryId: onlyId,
    });
    reportHistory(1, [{ kind: 'main', mainEntryId: onlyId }]);

    // Agent undo of the sole entry: no destination id exists to tag, so the
    // broadcast names the entry that moved to redo instead of arriving
    // untagged for the survivor to adopt as a fresh local step.
    expect(session.controller.undo()).toBe(true);
    await settle();
    const last = main.calls[main.calls.length - 1]!;
    expect(JSON.parse(last.args[0] as string).name).toBe(initialName);
    expect(last.args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 2, mainUndoneEntryId: onlyId,
    });
  });

  it('7e. still stamps the synthetic when intervening transitions net out inside its window', async () => {
    const { session, main, baseId } = await setupBranch();
    expect(transferClosedBranch(session, 2)).toBe(true);
    const syntheticId = session.controller.getUndoEntryId()!;
    removeWindow(2);

    // A main publish undone before the synthetic announcement fires:
    // revisionDiff is 3 but the only net new step is the synthetic itself,
    // so its announcement must still carry its identity before the
    // pending-undo guard is released.
    session.controller.adoptProject({ ...session.controller.getProject(), name: 'Transient' });
    expect(session.controller.undo()).toBe(true);
    await settle();

    const last = main.calls[main.calls.length - 1]!;
    expect(JSON.parse(last.args[0] as string).name).toBe('Branch');
    expect(last.args[1]).toEqual({
      documentEpoch: 0, sessionFilePath: null, sessionPathKnown: false, sessionPathReceipt: 0, source: 'main', kind: 'edit', sequence: 3, mainEntryId: syntheticId, transferredBranch: true,
    });
    expect(baseId).toBeGreaterThan(0);
  });
});
