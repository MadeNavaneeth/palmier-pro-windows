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

  it('reports no message for a guard that stays out of the way', () => {
    const { editor } = seeded();
    editor.setHistoryGuard(() => null);
    expect(editor.undo()).toBe(true);
    expect(editor.undoRefusalMessage('undo')).toBeNull();
  });
});
