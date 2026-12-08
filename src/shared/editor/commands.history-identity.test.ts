/**
 * The history primitives cross-process ordering is built on (upstream #331).
 *
 * A stack entry has to be reportable as IDENTITY - a local command by its id,
 * an adopted main step by the main id it shadows - and the two refusals the
 * ordering adds have to behave like the existing ones: consume nothing, keep
 * the project, and explain themselves through the same message channel.
 */
import { describe, expect, it } from 'vitest';
import { EditorController } from './controller';
import { AddTrackCommand, CommandHistory, ReplaceProjectCommand } from './commands';
import { narrowHistoryRegistration } from './history-sync';
import { createEmptyProject } from '../types/project';

describe('history snapshots', () => {
  it('reports local entries by id and label, and adopted steps by main id', () => {
    const history = new CommandHistory();
    let project = createEmptyProject('P');
    project = history.execute(
      new AddTrackCommand({ id: 't1', type: 'video', name: 'V', order: 0 } as never),
      project,
    );
    project = history.execute(
      new ReplaceProjectCommand(createEmptyProject('Adopted'), 'AI edit'),
      project,
      { origin: 'main', mainEntryId: 7 },
    );

    expect(history.historySnapshot()).toEqual([
      { kind: 'local', id: 1, name: 'addTrack' },
      { kind: 'main', mainEntryId: 7 },
    ]);
    // The redo stack is reported the same way, after an undo moves the step.
    history.undo(project);
    expect(history.historySnapshot()).toEqual([{ kind: 'local', id: 1, name: 'addTrack' }]);
    expect(history.redoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 7 }]);
  });

  it('reports a grouped adopted step by every main id it stands for', () => {
    const history = new CommandHistory();
    let project = history.execute(
      new ReplaceProjectCommand(createEmptyProject('Grouped'), 'AI turn'),
      createEmptyProject('P'),
      { origin: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    );
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    ]);
    history.undo(project);
    expect(history.redoSnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    ]);
    project = history.redo(createEmptyProject('P'))!;
    expect(project.name).toBe('Grouped');
  });

  it('narrows a grouped report whole and refuses malformed groups whole', () => {
    const base = { instanceId: 'w1', epoch: 0, redo: [], unhistoryedWrites: 0 };
    const grouped = {
      ...base,
      undo: [{ kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] }],
    };
    expect(narrowHistoryRegistration(grouped)?.undo).toEqual(grouped.undo);
    const malformed: unknown[] = [
      [{ kind: 'main', mainEntryId: 9, mainEntryIds: [9] }],
      [{ kind: 'main', mainEntryId: 9, mainEntryIds: [7, 7, 9] }],
      [{ kind: 'main', mainEntryId: 9, mainEntryIds: [7, '8', 9] }],
      [{ kind: 'main', mainEntryId: 9, mainEntryIds: 'group' }],
    ];
    for (const undo of malformed) {
      expect(narrowHistoryRegistration({ ...base, undo })).toBeNull();
    }
    // The pre-grouping single-id form narrows exactly as before.
    const single = { ...base, undo: [{ kind: 'main', mainEntryId: 9 }] };
    expect(narrowHistoryRegistration(single)?.undo).toEqual(single.undo);
  });
  it('counts clears, not transitions, as epochs', () => {
    const history = new CommandHistory();
    const epoch = history.getEpoch();
    const project = history.execute(
      new AddTrackCommand({ id: 't1', type: 'video', name: 'V', order: 0 } as never),
      createEmptyProject('P'),
    );
    history.undo(project);
    expect(history.getEpoch()).toBe(epoch);

    history.clear();
    expect(history.getEpoch()).toBe(epoch + 1);
    expect(history.historySnapshot()).toEqual([]);
  });
});

describe('reconciling a main-side transition into a shadow stack', () => {
  const track = (id: string) => new AddTrackCommand(
    { id, type: 'video', name: id, order: 0 } as never,
  );

  /** [local, main 7, main 8] - a window that edited, then adopted two pushes. */
  function shadow(): CommandHistory {
    const history = new CommandHistory();
    let project = history.execute(track('t1'), createEmptyProject('P'));
    project = history.execute(
      new ReplaceProjectCommand(createEmptyProject('A'), 'AI A'),
      project,
      { origin: 'main', mainEntryId: 7 },
    );
    history.execute(
      new ReplaceProjectCommand(createEmptyProject('B'), 'AI B'),
      project,
      { origin: 'main', mainEntryId: 8 },
    );
    return history;
  }

  it('moves the steps above a main entry to redo when main moves back', () => {
    const history = shadow();

    expect(history.reconcileMainEntry(7)).toEqual({ kind: 'undone' });

    expect(history.historySnapshot()).toEqual([
      { kind: 'local', id: 1, name: 'addTrack' },
      { kind: 'main', mainEntryId: 7 },
    ]);
    // Top first, matching main's LIFO redo order.
    expect(history.redoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 8 }]);
  });

  it('moves a redone main entry back onto the undo stack', () => {
    const history = shadow();
    history.reconcileMainEntry(7);

    expect(history.reconcileMainEntry(8)).toEqual({ kind: 'redone' });

    expect(history.historySnapshot()).toEqual([
      { kind: 'local', id: 1, name: 'addTrack' },
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
    ]);
    expect(history.redoSnapshot()).toEqual([]);
  });

  it('refuses to move a main entry under a local step', () => {
    const history = new CommandHistory();
    const first = history.execute(
      new ReplaceProjectCommand(createEmptyProject('A'), 'AI A'),
      createEmptyProject('P'),
      { origin: 'main', mainEntryId: 7 },
    );
    history.execute(track('t1'), first);

    const result = history.reconcileMainEntry(7);
    expect(result).toMatchObject({ kind: 'blocked' });
    // Nothing moved.
    expect(history.historySnapshot()).toHaveLength(2);
    expect(history.redoSnapshot()).toEqual([]);
  });

  it('refuses a redo buried under newer undone steps', () => {
    const history = shadow();
    history.undo(createEmptyProject('ignored'));
    history.undo(createEmptyProject('ignored'));
    // Redo stack is [8, 7]: 7 was undone after 8, so main cannot have redone
    // 8 while 7 is still undone.
    expect(history.reconcileMainEntry(8)).toMatchObject({ kind: 'blocked' });
  });

  it('reports an unknown main entry as a new step to adopt', () => {
    const history = shadow();
    expect(history.reconcileMainEntry(9)).toEqual({ kind: 'published' });
  });

  /** A window that adopted one collapsed turn of three main commands. */
  function groupedShadow(): { history: CommandHistory; project: ReturnType<typeof createEmptyProject> } {
    const history = new CommandHistory();
    const project = history.execute(
      new ReplaceProjectCommand(createEmptyProject('Turn'), 'AI turn'),
      createEmptyProject('P'),
      { origin: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    );
    return { history, project };
  }

  it('settles a main move back onto a group member below the group top', () => {
    const { history } = groupedShadow();

    expect(history.reconcileMainEntry(8)).toEqual({ kind: 'undone' });

    // The group expanded so only the members above the target moved to redo,
    // each as its own single-id step in main redo order.
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
    ]);
    expect(history.redoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 9 }]);

    expect(history.reconcileMainEntry(9)).toEqual({ kind: 'redone' });
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
      { kind: 'main', mainEntryId: 9 },
    ]);
  });

  it('moves only the first group member back when main redoes onto a grouped redo', () => {
    const { history, project } = groupedShadow();
    history.undo(project);

    // A member that is not the first redoable one is buried, and the blocked
    // reconciliation moves nothing: the group stays grouped.
    expect(history.reconcileMainEntry(8)).toMatchObject({ kind: 'blocked' });
    expect(history.redoSnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    ]);

    expect(history.reconcileMainEntry(7)).toEqual({ kind: 'redone' });

    expect(history.historySnapshot()).toEqual([{ kind: 'main', mainEntryId: 7 }]);
    // Redo array order: the remaining members, first redoable on top.
    expect(history.redoSnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9 },
      { kind: 'main', mainEntryId: 8 },
    ]);
  });

  it('refuses to move back into a group under a local step, moving nothing', () => {
    const { history, project } = groupedShadow();
    history.execute(track('t1'), project);

    expect(history.reconcileMainEntry(8)).toMatchObject({ kind: 'blocked' });
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
      { kind: 'local', id: 2, name: 'addTrack' },
    ]);
    expect(history.redoSnapshot()).toEqual([]);
  });

  it('expands a top group into singles in delegation order for a whole-group step', () => {
    const { history, project } = groupedShadow();

    expect(history.splitTopMainGroup('undo')).toEqual([9, 8, 7]);
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
      { kind: 'main', mainEntryId: 9 },
    ]);
    expect(history.undoOrigin()).toEqual({ origin: 'main', mainEntryId: 9 });

    history.undo(project);
    history.undo(project);
    history.undo(project);
    // The redo stack now holds the singles with the first member on top.
    expect(history.splitTopMainGroup('redo')).toBeNull();
    expect(history.redoOrigin()).toEqual({ origin: 'main', mainEntryId: 7 });
  });

  it('folds settled singles back into one group only as the exact top segment', () => {
    const { history } = groupedShadow();
    history.splitTopMainGroup('undo');
    history.settleDelegatedUndo();
    history.settleDelegatedUndo();
    history.settleDelegatedUndo();

    expect(history.collapseTopMainGroup('undo', [7, 8, 9])).toEqual([7, 8, 9]);
    expect(history.redoSnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    ]);
    // A mismatched fold leaves the singles where they are.
    history.splitTopMainGroup('redo');
    expect(history.collapseTopMainGroup('redo', [7, 8])).toBeNull();
    expect(history.redoSnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9 },
      { kind: 'main', mainEntryId: 8 },
      { kind: 'main', mainEntryId: 7 },
    ]);
  });

  it('restores a split group whole when its split never reached main', () => {
    const { history } = groupedShadow();
    history.splitTopMainGroup('undo');

    expect(history.restoreTopMainGroup('undo', [7, 8, 9])).toEqual([7, 8, 9]);
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9] },
    ]);

    history.splitTopMainGroup('undo');
    expect(history.restoreTopMainGroup('undo', [6, 9])).toBeNull();
    expect(history.historySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
      { kind: 'main', mainEntryId: 9 },
    ]);
  });

  it('expands a grouped redo top so the first member redoes first', () => {
    const { history, project } = groupedShadow();
    history.undo(project);

    expect(history.redoOrigin()).toEqual({
      origin: 'main', mainEntryId: 9, mainEntryIds: [7, 8, 9],
    });
    expect(history.splitTopMainGroup('redo')).toEqual([7, 8, 9]);
    expect(history.redoOrigin()).toEqual({ origin: 'main', mainEntryId: 7 });
    expect(history.redoSnapshot()).toEqual([
      { kind: 'main', mainEntryId: 9 },
      { kind: 'main', mainEntryId: 8 },
      { kind: 'main', mainEntryId: 7 },
    ]);
  });
});

describe('the ordering refusals', () => {
  function seeded(): { editor: EditorController; trackCount: number } {
    const editor = new EditorController();
    editor.addTrack('video');
    return { editor, trackCount: editor.getTracks().length };
  }

  it('reports a blocked refusal with the reason it was given, consuming nothing', () => {
    const { editor, trackCount } = seeded();
    const entryId = editor.getUndoEntryId();
    editor.setHistoryGuard(() => 'Cannot undo: a newer step is on top.');

    expect(editor.undo()).toBe(false);
    expect(editor.getUndoRefusal()).toBe('blocked');
    expect(editor.undoRefusalMessage('undo')).toBe('Cannot undo: a newer step is on top.');
    expect(editor.getUndoEntryId()).toBe(entryId);
    expect(editor.getTracks()).toHaveLength(trackCount);
    expect(editor.canUndo()).toBe(true);

    // A normal step afterwards clears the refusal.
    editor.setHistoryGuard(null);
    expect(editor.undo()).toBe(true);
    expect(editor.getUndoRefusal()).toBeNull();
  });

  it('lets a guard that can prove the order override the stale check', () => {
    const { editor } = seeded();
    // A mirror write without a registration is exactly the stale case.
    editor.setProjectFromMirror({ ...editor.getProject(), name: 'Foreign' });

    expect(editor.undo()).toBe(false);
    expect(editor.getUndoRefusal()).toBe('stale');

    // The proof is the guard's to give; the counter itself is untouched.
    const tracksWithEdit = editor.getTracks().length;
    editor.setHistoryGuard(() => 'allow');
    expect(editor.undo()).toBe(true);
    expect(editor.getUndoRefusal()).toBeNull();
    expect(editor.getTracks()).toHaveLength(tracksWithEdit - 1);
  });

  it('lets a guard that can prove the order override the stale check on redo too', () => {
    const { editor, trackCount } = seeded();
    editor.addTrack('video');
    expect(editor.undo()).toBe(true);
    // A mirror write after the undo makes the redo entry look stale.
    editor.setProjectFromMirror({ ...editor.getProject(), name: 'Foreign' });

    expect(editor.redo()).toBe(false);
    expect(editor.getUndoRefusal()).toBe('stale');

    // The proof is the guard's to give; the counter itself is untouched.
    editor.setHistoryGuard(() => 'allow');
    expect(editor.redo()).toBe(true);
    expect(editor.getUndoRefusal()).toBeNull();
    expect(editor.getTracks()).toHaveLength(trackCount + 1);
  });

  it('reports no message for a guard that stays out of the way', () => {
    const { editor } = seeded();
    editor.setHistoryGuard(() => null);
    expect(editor.undo()).toBe(true);
    expect(editor.undoRefusalMessage('undo')).toBeNull();
  });
});
