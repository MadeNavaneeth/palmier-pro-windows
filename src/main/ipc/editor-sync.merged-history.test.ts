/**
 * Merged history ordering across the renderer and main (upstream #331, 2a).
 *
 * The two processes own a history each, and neither can see the other's stack.
 * A window therefore reports its stacks as identity - local entries by id,
 * adopted main steps by the main id they shadow - and the session lines them
 * up: adopted main ids must be a prefix of main's undo stack, and a local
 * entry on top is a branch that must be undone before anything below it.
 *
 * The tests pin the four answers that matter:
 *   - a branch above a main entry refuses the main undo, with a reason;
 *   - once the branch is undone, the same main undo is allowed again - the
 *     stale counter cannot see an undone step, the ledger can;
 *   - a branch based on an older main tip, or two windows branching at once,
 *     is ambiguous and refused rather than guessed at;
 *   - a document switch drops main's history instead of letting an undo
 *     resurrect the document the user left.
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
  resetSessions,
  type Session,
  type SessionWindow,
} from '../sessions';
import type { HistoryRegistration } from '../../shared/editor/history-sync';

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

function fakeWindow(id: number): SessionWindow & { sent: unknown[] } {
  const win = {
    id,
    sent: [] as unknown[],
    isDestroyed: () => false,
    send: (channel: string, ...args: unknown[]) => {
      win.sent.push({ channel, args });
    },
  };
  return win;
}

function handler(channel: string): MockIpcHandler {
  const found = electronMocks.handlers.get(channel);
  if (!found) throw new Error(`${channel} handler was not registered`);
  return found;
}

function report(windowId: number, registration: HistoryRegistration): unknown {
  return handler('editor:report-history')({ sender: { id: windowId } }, registration);
}

function sync(
  windowId: number,
  project: unknown,
  registration?: HistoryRegistration,
): unknown {
  return handler('editor:sync-from-renderer')(
    { sender: { id: windowId } },
    JSON.stringify(project),
    null,
    registration,
  );
}

interface HistoryReply {
  success: boolean;
  error?: string;
  entryId?: number;
}

function historyIpc(
  channel: 'editor:undo' | 'editor:redo',
  windowId: number,
  entryId?: number,
): HistoryReply {
  return handler(channel)({ sender: { id: windowId } }, entryId) as HistoryReply;
}

function undo(windowId: number, entryId?: number): HistoryReply {
  return historyIpc('editor:undo', windowId, entryId);
}

/** A main-side (agent/MCP) edit: one undoable history entry. */
function mainSideEdit(session: Session, name: string): number {
  session.controller.adoptProject({ ...session.controller.getProject(), name });
  return session.controller.getUndoEntryId()!;
}

function registration(
  undo: HistoryRegistration['undo'],
  options: Partial<Pick<HistoryRegistration, 'instanceId' | 'epoch' | 'redo' | 'unhistoryedWrites'>> = {},
): HistoryRegistration {
  return {
    instanceId: options.instanceId ?? 'window-1',
    epoch: options.epoch ?? 0,
    undo,
    redo: options.redo ?? [],
    unhistoryedWrites: options.unhistoryedWrites ?? 0,
  };
}

function setup(windowIds: number[] = [1]): Session {
  const session = createSession();
  for (const id of windowIds) addWindow(session.id, fakeWindow(id));
  attachSessionEditorPush(session);
  return session;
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

describe('a renderer branch on top of main history', () => {
  it('refuses the main undo while the branch is applied, then allows it once undone', () => {
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');

    // The window applied a local edit after adopting the agent step.
    expect(report(1, registration([
      { kind: 'main', mainEntryId: agentId },
      { kind: 'local', id: 10, name: 'moveClip' },
    ]))).toEqual({ success: true });

    // The agent's undo cannot reach below the window's newer step. The reason
    // is the ledger's, not the stale counter's.
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('another window has newer edits');
    expect(session.controller.getProject().name).toBe('Agent rename');
    expect(session.controller.canUndo()).toBe(true);

    // The user undoes the local edit; the window reports the stack without it.
    report(1, registration([{ kind: 'main', mainEntryId: agentId }]));

    // The same undo now goes through: the ledger proves the entry is the
    // merged top, which the stale counter could never know.
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).not.toBe('Agent rename');
  });

  it('lets a registered push be proven, without letting an unregistered one through', () => {
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    const adopted = session.controller.getProject();

    // A push that carries the registration of the stacks that produced it is
    // accounted for: the ledger can prove the merged order and override the
    // stale counter the push itself advanced (which still guards redo).
    sync(1, adopted, registration([{ kind: 'main', mainEntryId: agentId }]));
    expect(session.controller.undo()).toBe(true);
    // The window settled the step to redo, exactly as the delegation reply does.
    report(1, registration([]));

    // ...while a push without one is exactly the old case: the counter keeps
    // the undo refused, because nothing says what the write contained.
    const second = mainSideEdit(session, 'Second rename');
    sync(1, { ...session.controller.getProject(), name: 'Unregistered user edit' });
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('stale');
    expect(session.controller.getUndoEntryId()).toBe(second);
  });

  it('refuses a branch whose base is not main’s top', () => {
    const session = setup();
    const first = mainSideEdit(session, 'First');
    mainSideEdit(session, 'Second');

    // The window's local edit was authored on top of the FIRST step, while
    // main has moved on: the two were made against different states and their
    // order is not knowable from the reports.
    report(1, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'local', id: 10, name: 'moveClip' },
    ]));

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('older history step');
  });

  it('refuses two windows branching at once instead of picking one', () => {
    const session = setup([1, 2]);
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([{ kind: 'main', mainEntryId: agentId }, { kind: 'local', id: 10, name: 'a' }]));
    report(2, registration([{ kind: 'main', mainEntryId: agentId }, { kind: 'local', id: 20, name: 'b' }], {
      instanceId: 'window-2',
    }));

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('another window has newer edits');
  });

  it('refuses once a window that held a branch closes', () => {
    const session = setup([1]);
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([{ kind: 'main', mainEntryId: agentId }, { kind: 'local', id: 10, name: 'a' }]));

    // The window closed with its branch applied. Its history is gone, so the
    // branch can never be undone - and its edits are still in the project.
    session.windows.clear();

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('closed');
  });

  it('keeps ordering after a branch-free window closes, across two undos', () => {
    const session = setup([1, 2]);
    const first = mainSideEdit(session, 'First');
    const second = mainSideEdit(session, 'Second');
    // Window 2 mirrors both steps and holds nothing of its own, then closes.
    report(2, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ], { instanceId: 'window-2' }));
    session.windows.delete(2);

    expect(session.controller.undo()).toBe(true);
    // The live window settled the undone step; the closed window's frozen
    // report still names it, and must not fail the prefix check forever.
    report(1, registration([{ kind: 'main', mainEntryId: first }]));

    expect(session.controller.undo()).toBe(true);
    expect(session.controller.canUndo()).toBe(false);
  });
});

describe('reports that no longer describe this session', () => {
  it('refuses a prefix that main no longer holds', () => {
    const session = setup();
    const first = mainSideEdit(session, 'First');
    const second = mainSideEdit(session, 'Second');
    expect(session.controller.undo()).toBe(true);

    // The window still shows both steps, but main has undone the second: the
    // report is not a prefix of main's stack any more, so ordering against it
    // would name a step that has moved.
    report(1, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ]));

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    // No project write came with this report, so the mismatch is a temporary
    // ordering veto, not a recorded divergence.
    expect(session.controller.undoRefusalMessage('undo')).toContain('older history step');
  });

  it('does not record divergence for a late history report', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    const second = mainSideEdit(session, 'Second');
    report(1, registration([{ kind: 'main', mainEntryId: first }]));

    // The agent undoes the second step.
    expect(session.controller.undo()).toBe(true);

    // The window had adopted it, but its report arrives after the undo. A
    // report replaces no project, so this is lag, not a conflict.
    report(1, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ]));
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.undoRefusalMessage('undo')).toContain('older history step');

    // The undo push reconciles the window, whose clean report clears the
    // temporary refusal - no document change needed.
    report(1, registration([{ kind: 'main', mainEntryId: first }]));
    expect(session.controller.undo()).toBe(true);
  });

  it('drops main’s history when a window reports a cleared one', () => {
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([{ kind: 'main', mainEntryId: agentId }]));
    expect(session.controller.canUndo()).toBe(true);

    // The window opened another document: its history epoch moved.
    report(1, registration([], { epoch: 1 }));

    expect(session.controller.canUndo()).toBe(false);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('empty');
  });

  it('refuses after a reload until the document changes', () => {
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([{ kind: 'main', mainEntryId: agentId }, { kind: 'local', id: 10, name: 'a' }]));

    // A reload rebuilt the renderer around a fresh controller: the old local
    // work is still in the project but no longer in any history.
    report(1, registration([], { instanceId: 'reloaded' }));

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('reloaded');
  });
});

describe('redo coordination through the merged order', () => {
  it('refuses a main redo once a window branch has truncated the redo tail', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    report(1, registration([{ kind: 'main', mainEntryId: first }]));
    expect(session.controller.undo()).toBe(true);

    // The user edits after the undo: new work, so main's redo tail is gone.
    report(1, registration([{ kind: 'local', id: 10, name: 'moveClip' }]));

    expect(session.controller.redo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('redo')).toContain('newer edits');
    // The redo entry is untouched, so the stacks still agree.
    expect(session.controller.getRedoEntryId()).toBe(first);
  });

  it('refuses a main redo under a window’s newer undone local step', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    report(1, registration([{ kind: 'main', mainEntryId: first }]));
    // The window delegated the undo of the agent step...
    expect(session.controller.undo()).toBe(true);
    report(1, registration([], { redo: [{ kind: 'main', mainEntryId: first }] }));
    // ...then made a local edit and undid it, so its redo top is the local step.
    report(1, registration([], {
      redo: [{ kind: 'main', mainEntryId: first }, { kind: 'local', id: 10, name: 'moveClip' }],
    }));

    expect(session.controller.redo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('redo')).toContain('newer undone edit');
  });

  it('allows a proven main redo and names the replayed entry', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    report(1, registration([{ kind: 'main', mainEntryId: first }]));
    expect(session.controller.undo()).toBe(true);
    const redoReport = registration([], { redo: [{ kind: 'main', mainEntryId: first }] });
    report(1, redoReport);
    // A registered push advanced the stale counter after the undo.
    sync(1, { ...session.controller.getProject(), name: 'User edit' }, redoReport);

    const redone = historyIpc('editor:redo', 1);
    expect(redone.success).toBe(true);
    expect(redone.entryId).toBe(first);
    expect(session.controller.getRedoEntryId()).toBeNull();
  });

  it('allows a redo when a window branch predates the undone step', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    const second = mainSideEdit(session, 'Second');
    report(1, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ]));
    expect(session.controller.undo()).toBe(true);

    // The window has a local edit BELOW the undone step, and still shadows
    // the redo on top: the branch predates the step, so it does not truncate
    // the continuation.
    report(1, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'local', id: 10, name: 'moveClip' },
    ], { redo: [{ kind: 'main', mainEntryId: second }] }));

    expect(session.controller.redo()).toBe(true);
    expect(session.controller.canRedo()).toBe(false);
  });

  it('allows a redo after a history-only window closes', () => {
    const session = setup([1, 2]);
    const first = mainSideEdit(session, 'First');
    const second = mainSideEdit(session, 'Second');
    report(2, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ], { instanceId: 'window-2' }));
    // The window closes holding nothing of its own.
    session.windows.delete(2);

    expect(session.controller.undo()).toBe(true);
    // Its report is frozen at [first, second], but it has no local step to
    // protect: the redo of the second step must not be vetoed forever.
    expect(session.controller.redo()).toBe(true);
    expect(session.controller.canRedo()).toBe(false);
  });

  it('keeps main redo refused after a window that discarded the continuation closes', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    report(1, registration([{ kind: 'main', mainEntryId: first }]));
    expect(session.controller.undo()).toBe(true);
    report(1, registration([], { redo: [{ kind: 'main', mainEntryId: first }] }));

    // The window publishes a local edit: new work truncates the redo tail.
    report(1, registration([{ kind: 'local', id: 10, name: 'moveClip' }]));
    // It undoes that edit and closes; the discarded continuation must not
    // come back just because the window is gone.
    report(1, registration([], { redo: [{ kind: 'local', id: 10, name: 'moveClip' }] }));
    session.windows.delete(1);

    expect(session.controller.redo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.getRedoEntryId()).toBe(first);
  });

  it('does not prove a redo while the window report still shows the undone step', () => {
    const session = setup([1]);
    const first = mainSideEdit(session, 'First');
    report(1, registration([{ kind: 'main', mainEntryId: first }]));
    expect(session.controller.undo()).toBe(true);

    // The window has not reconciled the undo push yet: its report still shows
    // the step applied, which cannot be a prefix of main's stack. The redo is
    // refused rather than guessed.
    expect(session.controller.redo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('redo')).toContain('newer edits');

    // Once the push reconciles the window, both histories name the same redo.
    report(1, registration([], { redo: [{ kind: 'main', mainEntryId: first }] }));
    expect(session.controller.redo()).toBe(true);
  });
});

describe('grouped agent turns (#331 phase 2b)', () => {
  const grouped = (ids: number[]): HistoryRegistration['undo'] => [
    { kind: 'main', mainEntryId: ids[ids.length - 1], mainEntryIds: [...ids] },
  ];
  const singles = (ids: number[]): HistoryRegistration['undo'] => (
    ids.map((mainEntryId) => ({ kind: 'main' as const, mainEntryId }))
  );

  it('recognizes a group at the tip, then refuses a main undo into the group', () => {
    const session = setup();
    const ids = [
      mainSideEdit(session, 'One'),
      mainSideEdit(session, 'Two'),
      mainSideEdit(session, 'Three'),
    ];
    report(1, registration(grouped(ids)));

    // The window holds the whole turn as its top step. Undoing only the top
    // command in main would strand the rest of the group describing a
    // project main has moved off, so it is refused as its own reason.
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.undoRefusalMessage('undo')).toContain('grouped agent turn');
    expect(session.controller.getProject().name).toBe('Three');
    expect(session.controller.canUndo()).toBe(true);

    // Once the window has expanded the group into singles and reported them
    // (the whole-group delegation path), the same undo is a single step again
    // and is allowed one member at a time.
    report(1, registration(singles(ids)));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Two');
  });

  it('orders a group below a local branch as the branch base, refusing the main undo as moved', () => {
    const session = setup();
    const ids = [mainSideEdit(session, 'One'), mainSideEdit(session, 'Two')];
    report(1, registration([
      ...grouped(ids),
      { kind: 'local', id: 41, name: 'addTrack' },
    ]));

    expect(session.controller.undo()).toBe(false);
    const reason = session.controller.undoRefusalMessage('undo') ?? '';
    expect(reason).toContain('another window has newer edits');
    expect(reason).not.toContain('grouped agent turn');
  });

  it('refuses a partial group overlap instead of lining it up by position', () => {
    const session = setup();
    mainSideEdit(session, 'One');
    const tail = [mainSideEdit(session, 'Two'), mainSideEdit(session, 'Three')];
    // A group naming only the tail of main stack is not a prefix segment:
    // its flattened ids start at the second main entry, so the order is
    // ambiguous and refused rather than guessed at.
    report(1, registration(grouped(tail)));

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.undoRefusalMessage('undo'))
      .toContain('based on an older history step');
  });

  it('refuses a main redo into a grouped step on the window redo top', () => {
    const session = setup();
    const ids = [mainSideEdit(session, 'One'), mainSideEdit(session, 'Two')];
    // Undo both in main, proven through the singles a whole-group delegation
    // reports, then show the group whole on the window redo stack.
    report(1, registration(singles(ids)));
    expect(session.controller.undo()).toBe(true);
    // As each member settles the window report follows it, exactly as the
    // delegation settles report between calls.
    report(1, registration(singles(ids.slice(0, 1)), {
      redo: singles([ids[1]]),
    }));
    expect(session.controller.undo()).toBe(true);
    report(1, registration([], { redo: grouped(ids) }));

    expect(session.controller.redo()).toBe(false);
    expect(session.controller.undoRefusalMessage('redo')).toContain('grouped agent turn');
  });

  it('refuses a malformed group report whole instead of ordering against it', () => {
    const session = setup();
    mainSideEdit(session, 'One');
    const reply = report(1, registration([
      { kind: 'main', mainEntryId: 1, mainEntryIds: [1] },
    ])) as { success: boolean };
    expect(reply.success).toBe(false);
  });
});

describe('the IPC path uses the same order', () => {
  it('refuses an expected entry that is no longer the merged top', () => {
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([
      { kind: 'main', mainEntryId: agentId },
      { kind: 'local', id: 10, name: 'moveClip' },
    ]));

    const refused = undo(1, agentId);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('another window has newer edits');
    // Neither stack moved.
    expect(session.controller.getUndoEntryId()).toBe(agentId);
    expect(session.controller.canRedo()).toBe(false);
  });

  it('allows the expected entry once the branch is undone', () => {
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([{ kind: 'main', mainEntryId: agentId }]));

    expect(undo(1, agentId).success).toBe(true);
    expect(session.controller.canUndo()).toBe(false);
  });
});

describe('what the undo proof may and may not assume', () => {
  it('keeps the branch veto after an unregistered write', () => {
    // An unregistered push disables the OVERRIDE, not the veto: the window's
    // branch above main's top makes the undo unsafe whatever else arrived.
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    report(1, registration([
      { kind: 'main', mainEntryId: agentId },
      { kind: 'local', id: 10, name: 'moveClip' },
    ]));
    sync(1, { ...session.controller.getProject(), name: 'Unregistered write' });

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('another window has newer edits');
  });

  it('withholds the proof when a window holds writes no command covers', () => {
    // A media import adds assets through no command, so undoing an older main
    // step could drop them even though the stack looks reconciled.
    const session = setup();
    const agentId = mainSideEdit(session, 'Agent rename');
    const withImport = registration(
      [{ kind: 'main', mainEntryId: agentId }],
      { unhistoryedWrites: 1 },
    );
    report(1, withImport);
    sync(1, { ...session.controller.getProject(), name: 'After import' }, withImport);

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('stale');
    expect(session.controller.getUndoEntryId()).toBe(agentId);
  });

  it('keeps the unhistoryed-write barrier after its window closes', () => {
    const session = setup([1]);
    const agentId = mainSideEdit(session, 'Agent rename');
    const withImport = registration(
      [{ kind: 'main', mainEntryId: agentId }],
      { unhistoryedWrites: 1 },
    );
    sync(1, { ...session.controller.getProject(), name: 'After import' }, withImport);

    // Closing the window does not reverse the asset addition, so the barrier
    // outlives it.
    session.windows.clear();

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('stale');
  });

  it('keeps divergence after a conflicting registration is accepted and its window closes', async () => {
    const session = setup([1, 2]);
    const first = mainSideEdit(session, 'First');
    const second = mainSideEdit(session, 'Second');
    report(1, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ]));
    report(2, registration([], { instanceId: 'window-2' }));
    const beforeUndo = session.controller.getProject();

    // The agent undoes the second step.
    expect(session.controller.undo()).toBe(true);

    // Window 1 had a pending local push and dropped the undo push; its
    // debounce now sends the PRE-undo project with the PRE-undo registration.
    expect(await sync(1, beforeUndo, registration([
      { kind: 'main', mainEntryId: first },
      { kind: 'main', mainEntryId: second },
    ]))).toMatchObject({ success: true });
    // The window is authoritative for its session, so the project is taken...
    expect(session.controller.getProject()).toEqual(beforeUndo);

    // ...and the window then closes. Its report is now frozen and branch-free,
    // so the merged-order walk skips it - the conflicting write must still be
    // remembered, or the older step would be undone over it.
    session.windows.delete(1);

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('already undone');
    // Neither stack moved, and the accepted project is untouched.
    expect(session.controller.getProject()).toEqual(beforeUndo);
    expect(session.controller.getUndoEntryId()).toBe(first);
  });

  it('refuses after a reload that had unhistoryed writes, even with empty stacks', () => {
    const session = setup([1]);
    mainSideEdit(session, 'Agent rename');
    // A window seeded with main's project has empty stacks, but imported
    // media since; a reload would otherwise look clean and forget the import.
    report(1, registration([], { unhistoryedWrites: 1 }));
    report(1, registration([], { instanceId: 'reloaded' }));

    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('reloaded');
  });
});

describe('closed branch transfer into main', () => {
  function branchRegistration(
    baseId: number,
    options: Partial<Pick<HistoryRegistration, 'unhistoryedWrites'>> = {},
  ): HistoryRegistration {
    return registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'local', id: 10, name: 'moveClip' },
      { kind: 'local', id: 11, name: 'renameProject' },
    ], { instanceId: 'window-2', unhistoryedWrites: options.unhistoryedWrites ?? 0 });
  }

  function branchSetup(options: { unhistoryedWrites?: number } = {}) {
    const session = setup([1, 2]);
    const initialProject = session.controller.getProject();
    const baseId = mainSideEdit(session, 'Base');
    report(1, registration([{ kind: 'main', mainEntryId: baseId }]));
    const branchProject = { ...session.controller.getProject(), name: 'Branch' };
    const branchReg = branchRegistration(baseId, options);
    sync(2, branchProject, branchReg);
    return { session, initialProject, baseId, branchProject, branchReg };
  }

  function sentCount(session: Session, windowId: number): number {
    const win = session.windows.get(windowId) as unknown as { sent: unknown[] };
    return win.sent.length;
  }

  function expectIneligible(session: Session, windowId: number): void {
    const nextId = session.controller.getNextHistoryEntryId();
    expect(transferClosedBranch(session, windowId)).toBe(false);
    expect(session.controller.getNextHistoryEntryId()).toBe(nextId);
  }

  /** Let the synthetic announcement broadcast fire (the 30ms push timer). */
  async function announceTransfer(): Promise<void> {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }

  it('1. materializes an eligible closed branch; undo walks synth, base; redo restores branch', async () => {
    const { session, initialProject, baseId } = branchSetup();
    const nextId = session.controller.getNextHistoryEntryId();
    expect(transferClosedBranch(session, 2)).toBe(true);
    await announceTransfer();
    session.windows.delete(2);
    const syntheticId = session.controller.getUndoEntryId()!;
    expect(syntheticId).toBe(nextId);
    expect(session.controller.getNextHistoryEntryId()).toBe(nextId + 1);
    expect(session.controller.getProject().name).toBe('Branch');
    expect(session.controller.getHistorySnapshot()).toEqual([
      { kind: 'local', id: baseId, name: 'replaceProject' },
      { kind: 'local', id: syntheticId, name: 'transferredBranch' },
    ]);
    report(1, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'main', mainEntryId: syntheticId },
    ]));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Base');
    report(1, registration(
      [{ kind: 'main', mainEntryId: baseId }],
      { redo: [{ kind: 'main', mainEntryId: syntheticId }] },
    ));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject()).toEqual(initialProject);
    report(1, registration([], {
      redo: [
        { kind: 'main', mainEntryId: syntheticId },
        { kind: 'main', mainEntryId: baseId },
      ],
    }));
    expect(session.controller.redo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Base');
    report(1, registration(
      [{ kind: 'main', mainEntryId: baseId }],
      { redo: [{ kind: 'main', mainEntryId: syntheticId }] },
    ));
    expect(session.controller.redo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Branch');
    expect(session.controller.canRedo()).toBe(false);
  });

  it('1b. materializes a sole-entry transfer on an empty main stack', async () => {
    const session = setup([1, 2]);
    const initialProject = session.controller.getProject();
    sync(2, { ...initialProject, name: 'Branch' }, registration([
      { kind: 'local', id: 10, name: 'moveClip' },
    ], { instanceId: 'window-2' }));
    expect(transferClosedBranch(session, 2)).toBe(true);
    await announceTransfer();
    session.windows.delete(2);
    const syntheticId = session.controller.getUndoEntryId()!;
    report(1, registration([{ kind: 'main', mainEntryId: syntheticId }]));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject()).toEqual(initialProject);
    expect(session.controller.canUndo()).toBe(false);
    report(1, registration([], { redo: [{ kind: 'main', mainEntryId: syntheticId }] }));
    expect(session.controller.redo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Branch');
  });

  it('2a. refuses when an agent edit moved the base after the branch', () => {
    const { session, branchProject, branchReg } = branchSetup();
    mainSideEdit(session, 'Agent after');
    sync(2, branchProject, branchReg);
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('older history step');
    expect(session.controller.getProject().name).toBe('Branch');
  });

  it('2b. refuses while any window holds unhistoryed writes', () => {
    const { session } = branchSetup({ unhistoryedWrites: 1 });
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('closed');
  });

  it('2c. refuses while the ledger has diverged', () => {
    const { session } = branchSetup();
    report(1, registration([], { instanceId: 'reloaded-1' }));
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('reloaded');
  });

  it('2d. refuses after an unregistered authored write, even restored afterwards', () => {
    const { session, branchProject } = branchSetup();
    sync(1, { ...session.controller.getProject(), name: 'Temporary' });
    sync(1, branchProject);
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('closed');
    expect(session.controller.getProject().name).toBe('Branch');
  });

  it('2e. refuses while a second live window also holds a branch', () => {
    const { session, baseId } = branchSetup();
    report(1, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'local', id: 99, name: 'siblingEdit' },
    ]));
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.getProject().name).toBe('Branch');
  });

  it('2f. refuses after an intervening authored sibling push changed the project', () => {
    const { session, baseId } = branchSetup();
    sync(1, { ...session.controller.getProject(), name: 'Sibling' },
      registration([{ kind: 'main', mainEntryId: baseId }]));
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('closed');
    expect(session.controller.getProject().name).toBe('Sibling');
  });

  it('2g. refuses when the stash base contains another window branch, durably', () => {
    const session = setup([1, 2]);
    const baseId = mainSideEdit(session, 'Base');
    report(1, registration([{ kind: 'main', mainEntryId: baseId }]));
    report(2, registration([{ kind: 'main', mainEntryId: baseId }], { instanceId: 'window-2' }));

    // Window 1 branches and its edits reach main's project.
    sync(1, { ...session.controller.getProject(), name: 'W1 branch' }, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'local', id: 50, name: 'addTrack' },
    ]));
    // Window 2 adopts that project and branches on top of it. Its stash
    // base would contain window 1's outstanding edits, so the first-push
    // attempt is rejected - durably, as the attempted mark below proves.
    const w2Project = { ...session.controller.getProject(), name: 'W2 branch' };
    sync(2, w2Project, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'local', id: 10, name: 'moveClip' },
    ], { instanceId: 'window-2' }));

    // Window 1 undoes its branch alive; only window 2 remains local-topped,
    // with its base tip still main's top and the project matching its push.
    sync(1, w2Project, registration(
      [{ kind: 'main', mainEntryId: baseId }],
      { redo: [{ kind: 'local', id: 50, name: 'addTrack' }] },
    ));
    // A later owner push after the competing branch disappeared must not
    // create the stash then either: the first-push rejection is durable.
    sync(2, { ...session.controller.getProject(), name: 'W2 branch again' }, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'local', id: 10, name: 'moveClip' },
    ], { instanceId: 'window-2' }));
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('closed');
    expect(session.controller.getProject().name).toBe('W2 branch again');
  });

  it('3. an intervening playhead-only push stays eligible', async () => {
    const { session, baseId } = branchSetup();
    const played = {
      ...session.controller.getProject(),
      timeline: { ...session.controller.getProject().timeline, playheadFrame: 42 },
    };
    sync(1, played, registration([{ kind: 'main', mainEntryId: baseId }]));
    expect(transferClosedBranch(session, 2)).toBe(true);
    await announceTransfer();
    session.windows.delete(2);
    const syntheticId = session.controller.getUndoEntryId()!;
    report(1, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'main', mainEntryId: syntheticId },
    ]));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Base');
  });

  it('4a. owner undoing the branch alive clears the stash (push path)', () => {
    const { session, baseId, initialProject } = branchSetup();
    sync(2, { ...session.controller.getProject(), name: 'Base' }, registration(
      [{ kind: 'main', mainEntryId: baseId }],
      {
        instanceId: 'window-2',
        redo: [
          { kind: 'local', id: 10, name: 'moveClip' },
          { kind: 'local', id: 11, name: 'renameProject' },
        ],
      },
    ));
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject()).toEqual(initialProject);
  });

  it('4b. owner undoing the branch alive clears the stash (report path)', () => {
    const { session, baseId, initialProject } = branchSetup();
    report(2, registration(
      [{ kind: 'main', mainEntryId: baseId }],
      { instanceId: 'window-2' },
    ));
    expectIneligible(session, 2);
    session.windows.delete(2);
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject()).toEqual(initialProject);
  });

  it('5a. tombstone accepts authored-equal late pushes and ignores late reports', async () => {
    const { session, baseId, branchReg } = branchSetup();
    expect(transferClosedBranch(session, 2)).toBe(true);
    await announceTransfer();
    const syntheticId = session.controller.getUndoEntryId()!;
    session.windows.delete(2);
    const sentBefore = sentCount(session, 1);
    const lateEqual = await sync(2, {
      ...session.controller.getProject(),
      timeline: { ...session.controller.getProject().timeline, playheadFrame: 99 },
    });
    expect(lateEqual).toMatchObject({ success: true });
    expect(session.controller.getProject().timeline.playheadFrame).toBe(99);
    expect(session.controller.getProject().name).toBe('Branch');
    expect(sentCount(session, 1)).toBe(sentBefore);
    expect(report(2, branchReg)).toEqual({ success: true });
    report(1, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'main', mainEntryId: syntheticId },
    ]));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Base');
  });

  it('5b. tombstone refuses authored-different late pushes', async () => {
    const { session, baseId, branchProject } = branchSetup();
    expect(transferClosedBranch(session, 2)).toBe(true);
    await announceTransfer();
    const syntheticId = session.controller.getUndoEntryId()!;
    session.windows.delete(2);
    report(1, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'main', mainEntryId: syntheticId },
    ]));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Base');
    const sentBefore = sentCount(session, 1);
    const refused = await sync(2, branchProject) as { success: boolean; error?: string };
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('closed');
    expect(session.controller.getProject().name).toBe('Base');
    expect(sentCount(session, 1)).toBe(sentBefore);
  });

  it('6a. a document-switch epoch report clears the stash', () => {
    const { session } = branchSetup();
    report(1, registration([], { epoch: 1 }));
    expectIneligible(session, 2);
    expect(session.controller.canUndo()).toBe(false);
  });

  it('6b. epoch clears the tombstone and a new-document branch materializes normally', async () => {
    const { session } = branchSetup();
    expect(transferClosedBranch(session, 2)).toBe(true);
    session.windows.delete(2);
    report(1, registration([], { epoch: 1 }));
    const late = await sync(2, { ...session.controller.getProject(), name: 'Late accepted' },
      registration([], { instanceId: 'window-2', epoch: 1 }));
    expect(late).toMatchObject({ success: true });
    expect(session.controller.getProject().name).toBe('Late accepted');
    const newBaseId = mainSideEdit(session, 'New Base');
    report(1, registration([{ kind: 'main', mainEntryId: newBaseId }], { epoch: 1 }));
    addWindow(session.id, fakeWindow(3));
    sync(3, { ...session.controller.getProject(), name: 'New Branch' }, registration([
      { kind: 'main', mainEntryId: newBaseId },
      { kind: 'local', id: 20, name: 'moveClip' },
    ], { instanceId: 'window-3', epoch: 1 }));
    expect(transferClosedBranch(session, 3)).toBe(true);
    await announceTransfer();
    session.windows.delete(3);
    const syntheticId = session.controller.getUndoEntryId()!;
    report(1, registration([
      { kind: 'main', mainEntryId: newBaseId },
      { kind: 'main', mainEntryId: syntheticId },
    ], { epoch: 1 }));
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('New Base');
  });

  it('6c. a main history epoch change clears the stash at the next ledger look', () => {
    const { session } = branchSetup();
    session.controller.loadProject({
      ...session.controller.getProject(),
      name: 'Switched document',
    });
    expectIneligible(session, 2);
    expect(session.controller.canUndo()).toBe(false);
    expect(session.controller.getProject().name).toBe('Switched document');
  });

  it('7. refuses undo of the synthetic before its announcement fires, then allows it', async () => {
    const { session, baseId } = branchSetup();
    expect(transferClosedBranch(session, 2)).toBe(true);
    session.windows.delete(2);
    const syntheticId = session.controller.getUndoEntryId()!;
    report(1, registration([
      { kind: 'main', mainEntryId: baseId },
      { kind: 'main', mainEntryId: syntheticId },
    ]));

    // Collapsing the publish and its undo into one debounce window would
    // strand the survivor's redo, so the undo is refused until the
    // announcement broadcast has fired.
    expect(session.controller.undo()).toBe(false);
    expect(session.controller.getUndoRefusal()).toBe('blocked');
    expect(session.controller.undoRefusalMessage('undo')).toContain('announcement has not been sent');
    expect(session.controller.getProject().name).toBe('Branch');
    expect(session.controller.getUndoEntryId()).toBe(syntheticId);

    await announceTransfer();
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().name).toBe('Base');
  });
});
