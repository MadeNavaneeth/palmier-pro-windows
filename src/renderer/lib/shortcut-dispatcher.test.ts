import { afterEach, describe, expect, it, vi } from 'vitest';

const save = vi.hoisted(() => vi.fn());
const alert = vi.hoisted(() => vi.fn());
const timeline = vi.hoisted(() => ({
  toolMode: 'trim',
  setToolMode: vi.fn(), cancelDrag: vi.fn(),
  clearMarkerSelection: vi.fn(), deselectAll: vi.fn(),
}));

vi.mock('../store/project', () => ({
  useProjectStore: {
    getState: () => ({ save, hasUnsavedChanges: false }),
  },
}));
vi.mock('../store/timeline', () => ({
  useTimelineStore: { getState: () => timeline },
}));
vi.mock('../store/ui', () => ({
  useUiStore: { getState: () => ({ panels: { export: false } }) },
}));

const { dispatchShortcut } = await import('./shortcut-dispatcher');

afterEach(() => {
  save.mockReset();
  alert.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('timeline tool shortcuts', () => {
  it('dispatches V/T to real mode actions; regular deselect does not cancel a tool', () => {
    dispatchShortcut('pointerTool');
    dispatchShortcut('trimTool');
    expect(timeline.setToolMode.mock.calls).toEqual([['pointer'], ['trim']]);
    timeline.setToolMode.mockClear();
    dispatchShortcut('deselectAll');
    expect(timeline.setToolMode).not.toHaveBeenCalled();
    expect(timeline.cancelDrag).not.toHaveBeenCalled();
    dispatchShortcut('deselectAll', true);
    expect(timeline.cancelDrag).toHaveBeenCalledOnce();
    expect(timeline.setToolMode).toHaveBeenCalledWith('pointer');
  });
});

describe('saveProject shortcut failure reporting', () => {
  it('surfaces a rejected save through the same alert path used by Ctrl+S', async () => {
    save.mockRejectedValue(new Error('permission denied'));
    vi.stubGlobal('window', { alert });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    dispatchShortcut('saveProject');

    await vi.waitFor(() => {
      expect(alert).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
    });
  });
});
