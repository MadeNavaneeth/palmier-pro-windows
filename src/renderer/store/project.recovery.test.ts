import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import { useProjectStore } from './project';
import { useTimelineStore } from './timeline';
import { createEditorSync, type EditorSync } from '../hooks/useEditorSync';

type SaveReply = { success: true; path: string; sessionPathSuperseded?: boolean; sessionPathReceipt?: number } | { success: false; error?: string; path?: null };
const saveProject = vi.fn<(json: string, filePath?: string) => Promise<SaveReply>>();
const openProject = vi.fn();
const setSessionPath = vi.fn();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}
const clearRecovery = vi.fn();

beforeEach(() => {
  saveProject.mockReset().mockResolvedValue({ success: true, path: 'C:/Projects/saved.vproj' });
  openProject.mockReset();
  setSessionPath.mockReset().mockResolvedValue({ success: true });
  clearRecovery.mockReset().mockResolvedValue({ success: true });
  vi.stubGlobal('window', {
    palmier: {
      project: {
        save: saveProject,
        open: openProject,
        setSessionPath,
        recoveryClear: clearRecovery,
      },
    },
  });
  useProjectStore.setState({
    name: 'Saved project',
    filePath: null,
    isLoaded: true,
    hasUnsavedChanges: true,
  });
  const controller = new EditorController(createEmptyProject('Saved project'));
  useTimelineStore.setState({
    controller,
    project: controller.getProject(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('explicit save recovery lifecycle', () => {
  it('clears the current session snapshot after a successful save', async () => {
    await useProjectStore.getState().save();

    expect(saveProject).toHaveBeenCalledOnce();
    expect(clearRecovery).toHaveBeenCalledWith(undefined, saveProject.mock.calls[0]![0], 'C:/Projects/saved.vproj');
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
  });

  it('does not clear recovery when the real save fails', async () => {
    saveProject.mockResolvedValue({ success: false, error: 'disk full' });

    await expect(useProjectStore.getState().save()).rejects.toThrow('disk full');
    expect(clearRecovery).not.toHaveBeenCalled();
  });
});

describe('saving while the editor continues changing', () => {
  let sync: EditorSync;
  const getController = () => useTimelineStore.getState().controller;
  const saved = { success: true, path: 'C:/Projects/saved.vproj' } as const;

  beforeEach(async () => {
    let seq = 0;
    sync = createEditorSync({
      controller: getController(),
      pullSessionState: async () => ({ project: null, filePath: null }),
      pushSnapshot: async () => ({ success: true, sequence: ++seq }),
      onApply: () => () => {},
      reportSessionPath: async () => ({ success: true }),
    });
    await sync.ready;
  });
  afterEach(() => sync.dispose());

  it('does not mark an edit after the serialized save clean or clear its recovery', async () => {
    const pending = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(pending.promise);
    const writing = useProjectStore.getState().save();
    expect(JSON.parse(saveProject.mock.calls[0]![0]).timeline.tracks).toHaveLength(2);
    getController().addTrack('video', 'New edit');
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    pending.resolve(saved);
    await writing;
    expect(useProjectStore.getState().filePath).toBe(saved.path);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    expect(clearRecovery).not.toHaveBeenCalled();
  });

  it.each(['rename','in mark','playhead','edit then undo'] as const)(
    'handles a late %s without losing work',
    async (edit) => {
      const pending = deferred<SaveReply>();
      saveProject.mockReturnValueOnce(pending.promise);
      const writing = useProjectStore.getState().save();
      if (edit === 'rename') useProjectStore.getState().setName('New name');
      else if (edit === 'in mark') getController().setInFrame(20);
      else if (edit === 'playhead') getController().setPlayhead(12);
      else {
        getController().addTrack('video','Undo this');
        expect(getController().undo()).toBe(true);
      }
      pending.resolve(saved);
      await writing;
      const dirty = edit === 'rename' || edit === 'in mark';
      expect(useProjectStore.getState().hasUnsavedChanges).toBe(dirty);
      expect(clearRecovery).toHaveBeenCalledTimes(dirty ? 0 : 1);
    },
  );

  it('ignores old save receipts after creating a new untitled document', async () => {
    const pending = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(pending.promise);
    const writing = useProjectStore.getState().save();
    useProjectStore.getState().createNew();
    pending.resolve(saved);
    await writing;
    expect(useProjectStore.getState().filePath).toBeNull();
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
    expect(clearRecovery).not.toHaveBeenCalled();
  });

  it('ignores an old receipt even after reopening the same path and editing', async () => {
    useProjectStore.setState({ filePath: saved.path });
    const pending = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(pending.promise);
    const writing = useProjectStore.getState().save();
    openProject.mockResolvedValueOnce({ success: true, path: saved.path, data: JSON.stringify(createEmptyProject('Reopened')) });
    await useProjectStore.getState().openExisting();
    getController().addTrack('audio','New edit');
    pending.resolve(saved);
    await writing;
    expect(useProjectStore.getState().name).toBe('Reopened');
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    expect(clearRecovery).not.toHaveBeenCalled();
  });

  it('serializes overlapping first saves and writes the latest content to the chosen path', async () => {
    const first = deferred<SaveReply>();
    const second = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const one = useProjectStore.getState().save();
    getController().addTrack('video','Later edit');
    const two = useProjectStore.getState().save();
    const callsBeforeFirst = saveProject.mock.calls.length;
    first.resolve(saved);
    await one;
    await vi.waitFor(() => expect(saveProject).toHaveBeenCalledTimes(2));
    const secondPath = saveProject.mock.calls[1]![1];
    const secondTracks = JSON.parse(saveProject.mock.calls[1]![0]).timeline.tracks.length;
    const dirtyBeforeSecond = useProjectStore.getState().hasUnsavedChanges;
    second.resolve(saved);
    await two;
    expect(callsBeforeFirst).toBe(1);
    expect(secondPath).toBe(saved.path);
    expect(secondTracks).toBe(3);
    expect(dirtyBeforeSecond).toBe(true);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
    expect(clearRecovery).toHaveBeenCalledTimes(1);
  });

  it('does not poison the save queue after a failed write', async () => {
    const first = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved);
    const one = useProjectStore.getState().save();
    const failed = expect(one).rejects.toThrow('disk full');
    const two = useProjectStore.getState().save();
    first.resolve({ success: false, error: 'disk full' });
    await failed;
    await two;
    expect(saveProject).toHaveBeenCalledTimes(2);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
    expect(clearRecovery).toHaveBeenCalledTimes(1);
  });

  it('skips a queued save for a document that was replaced', async () => {
    const first = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(first.promise);
    const one = useProjectStore.getState().save();
    const two = useProjectStore.getState().save();
    useProjectStore.getState().createNew();
    first.resolve(saved);
    await Promise.all([one, two]);
    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().filePath).toBeNull();
    expect(clearRecovery).not.toHaveBeenCalled();
  });
  it.each(['superseded', 'confirmation rejected'] as const)(
    'retires already queued requests after a main-side %s receipt',
    async (kind) => {
      const first = deferred<SaveReply>();
      saveProject.mockReturnValueOnce(first.promise);
      const one = useProjectStore.getState().save();
      const two = useProjectStore.getState().save();
      if (kind === 'confirmation rejected') {
        setSessionPath.mockResolvedValueOnce({ success: false, error: 'Superseded' });
        first.resolve({ ...saved, sessionPathReceipt: 5 });
      } else {
        first.resolve({ ...saved, sessionPathSuperseded: true });
      }
      await Promise.all([one, two]);
      expect(saveProject).toHaveBeenCalledTimes(1);
      expect(useProjectStore.getState().filePath).toBeNull();
      expect(clearRecovery).not.toHaveBeenCalled();
      // A fresh, deliberate request is not poisoned by the stale queue.
      await useProjectStore.getState().save();
      expect(saveProject).toHaveBeenCalledTimes(2);
    },
  );

  it('does not retire a later save explicitly queued for a replacement document', async () => {
    const first = deferred<SaveReply>();
    saveProject.mockReturnValueOnce(first.promise);
    const one = useProjectStore.getState().save();
    useProjectStore.getState().createNew();
    getController().addTrack('video', 'Replacement edit');
    const two = useProjectStore.getState().save();
    first.resolve({ ...saved, sessionPathSuperseded: true });
    await Promise.all([one, two]);
    expect(saveProject).toHaveBeenCalledTimes(2);
    expect(JSON.parse(saveProject.mock.calls[1]![0]).timeline.tracks).toHaveLength(3);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
    expect(clearRecovery).toHaveBeenCalledTimes(1);
  });

});
