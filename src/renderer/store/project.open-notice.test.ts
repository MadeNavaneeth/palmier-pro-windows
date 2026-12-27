import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import { useProjectStore } from './project';
import { useTimelineStore } from './timeline';

const originalProjectState = useProjectStore.getState();
const originalTimelineState = useTimelineStore.getState();

beforeEach(() => {
  const controller = new EditorController(createEmptyProject('Current project'));
  useTimelineStore.setState({ controller, project: controller.getProject() });
  useProjectStore.setState({
    name: 'Current project', filePath: 'C:/Projects/current.vproj', isLoaded: true,
    hasUnsavedChanges: true, openRefusal: null,
  });
});
afterEach(() => {
  useProjectStore.setState(originalProjectState);
  useTimelineStore.setState(originalTimelineState);
});

describe('project open notice', () => {
  it('retains the original refusal and dirty project, then clears on a cancelled/successful retry', async () => {
    const message = 'The open result could not be verified. Reload the window before saving or opening another project.';
    const runOpen = vi.fn(async () => undefined).mockRejectedValueOnce(new Error(message));
    useProjectStore.setState({ openCoordinator: { runOpen, beforeSave: () => undefined } });
    const controller = useTimelineStore.getState().controller;
    const before = controller.getProject();
    await expect(useProjectStore.getState().openExisting()).rejects.toThrow(message);
    expect(useProjectStore.getState().openRefusal).toEqual({ detail: message });
    expect(useProjectStore.getState().filePath).toBe('C:/Projects/current.vproj');
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    expect(controller.getProject()).toBe(before);
    // A cancellation has the same resolved-void interface; actual picker
    // cancellation is separately exercised against main in integration.
    await useProjectStore.getState().openExisting();
    expect(runOpen).toHaveBeenCalledTimes(2);
    expect(useProjectStore.getState().openRefusal).toBeNull();
  });

  it('makes a detail-less failure visible and supports dismissing it', async () => {
    const runOpen = vi.fn(async () => { throw new Error(''); });
    useProjectStore.setState({ openCoordinator: { runOpen, beforeSave: () => undefined } });
    await expect(useProjectStore.getState().openExisting()).rejects.toThrow();
    expect(useProjectStore.getState().openRefusal).toEqual({ detail: '' });
    useProjectStore.getState().clearOpenRefusal();
    expect(useProjectStore.getState().openRefusal).toBeNull();
  });
});
