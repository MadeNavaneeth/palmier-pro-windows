import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import { useProjectStore } from '../store/project';
import { startAutosave } from './useAutosave';

const autosave = vi.fn().mockResolvedValue({ success: true });
const recoveryClear = vi.fn().mockResolvedValue({ success: true });
let controller: EditorController;
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  autosave.mockReset().mockResolvedValue({ success: true });
  recoveryClear.mockReset().mockResolvedValue({ success: true });
  vi.stubGlobal('window', {
    palmier: { project: { autosave, recoveryClear } },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  controller = new EditorController(createEmptyProject('Original'));
  useProjectStore.setState({
    name: 'Original', filePath: null, hasUnsavedChanges: false, isLoaded: true,
  });
  stop = startAutosave(controller, 10);
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('autosave while an explicit save is pending', () => {
  it('writes name and path changes even when controller serialization has not changed', async () => {
    controller.addTrack('video', 'Edit');
    useProjectStore.getState().markDirty();
    await vi.advanceTimersByTimeAsync(10);
    expect(autosave).toHaveBeenCalledTimes(1);
    const data = autosave.mock.calls[0]![2];
    useProjectStore.getState().setName('Late name');
    await vi.advanceTimersByTimeAsync(10);
    expect(autosave).toHaveBeenCalledTimes(2);
    expect(autosave).toHaveBeenLastCalledWith('Late name', null, data);
    useProjectStore.setState({ filePath: 'C:/saved.vproj' });
    await vi.advanceTimersByTimeAsync(10);
    expect(autosave).toHaveBeenCalledTimes(3);
    expect(autosave).toHaveBeenLastCalledWith('Late name', 'C:/saved.vproj', data);
    useProjectStore.getState().markClean();
    expect(recoveryClear).toHaveBeenCalledOnce();
    const [id, proof, filePath] = recoveryClear.mock.calls[0]!;
    expect(id).toBeUndefined();
    expect(JSON.parse(proof).name).toBe('Late name');
    expect(filePath).toBe('C:/saved.vproj');
  });

  it('does not use an old in-flight write to unconditionally clear newer state', async () => {
    let settle!: (value: { success: true }) => void;
    autosave.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    controller.addTrack('video', 'First');
    useProjectStore.getState().markDirty();
    await vi.advanceTimersByTimeAsync(10);
    controller.addTrack('audio', 'Second');
    useProjectStore.getState().markClean();
    const firstProof = JSON.parse(recoveryClear.mock.calls[0]![1]);
    expect(firstProof.timeline.tracks).toHaveLength(4);
    settle({ success: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(recoveryClear).toHaveBeenCalledTimes(2);
    const secondProof = JSON.parse(recoveryClear.mock.calls[1]![1]);
    expect(secondProof.timeline.tracks).toHaveLength(4);
  });
});
