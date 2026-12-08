/**
 * The window's half of merged history ordering (upstream #331, phase 2a).
 *
 * Main can only order the two processes' histories if the window tells it what
 * its stacks hold, as identity: a local entry by its own id and label, an
 * adopted main step by the main id it shadows. These tests pin WHEN that is
 * reported - every history transition, including the ones that change no
 * project and notify nobody - and WHAT it contains, because a report that
 * lags the stack turns into a wrong undo order in main.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import { createEditorSync, type EditorSync } from './useEditorSync';

const PUSH_DEBOUNCE_MS = 300;

interface Mounted {
  sync: EditorSync;
  registrations: HistoryRegistration[];
  /** Registrations that rode a project push, in push order. */
  pushed: HistoryRegistration[];
  apply: (payload: unknown, metadata?: unknown) => void;
}

function mount(options: {
  requestMainHistory?: (direction: 'undo' | 'redo') => Promise<unknown>;
} = {}): Mounted {
  const registrations: HistoryRegistration[] = [];
  const pushed: HistoryRegistration[] = [];
  const listeners: Array<(payload: unknown, metadata?: unknown) => void> = [];
  const sync = createEditorSync({
    controller: useTimelineStore.getState().controller,
    pullSessionState: async () => ({ project: null, filePath: null }),
    pushSnapshot: async (_payload, _filePath, history) => {
      pushed.push(history);
      return { success: true, sequence: pushed.length };
    },
    reportHistory: async (registration) => {
      registrations.push(registration);
      return { success: true };
    },
    onApply: (listener) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
    reportSessionPath: async () => ({ success: true }),
    ...(options.requestMainHistory
      ? { requestMainHistory: options.requestMainHistory }
      : {}),
  });
  return {
    sync,
    registrations,
    pushed,
    apply: (payload, metadata) => {
      for (const listener of [...listeners]) listener(payload, metadata);
    },
  };
}

function controller(): EditorController {
  return useTimelineStore.getState().controller;
}

function latest(mounted: Mounted): HistoryRegistration {
  return mounted.registrations[mounted.registrations.length - 1];
}

function resetRenderer(): void {
  controller().loadProject(createEmptyProject('Local'));
  useProjectStore.setState({
    name: 'Untitled Project',
    filePath: null,
    isLoaded: false,
    hasUnsavedChanges: false,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetRenderer();
  useTimelineStore.setState({ delegateHistory: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('history reports', () => {
  it('reports the stacks on mount, with a stable instance identity', async () => {
    const window = mount();
    await window.sync.ready;

    expect(latest(window)).toMatchObject({
      epoch: controller().getHistoryEpoch(),
      undo: [],
      redo: [],
    });
    expect(latest(window).instanceId.length).toBeGreaterThan(0);
    // Every later report of this window names the same controller instance, so
    // the session can tell a reload from a cleared history.
    const instanceId = latest(window).instanceId;
    controller().addTrack('video', 'Local edit');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushed[window.pushed.length - 1].instanceId).toBe(instanceId);
    window.sync.dispose();
  });

  it('reports a local entry by its own id and label, and drops it on undo', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushed.length = 0;

    controller().addTrack('video', 'Local edit');
    // A stack change that changes the project rides its push: reporting it
    // ahead of the project would let main undo underneath an un-pushed edit.
    expect(window.registrations).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    const entry = window.pushed[0].undo;
    expect(entry).toHaveLength(1);
    expect(entry[0]).toMatchObject({ kind: 'local', name: 'addTrack' });
    expect(window.pushed[0].redo).toEqual([]);

    controller().undo();
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(window.pushed[1].undo).toEqual([]);
    expect(window.pushed[1].redo).toEqual(entry);
    window.sync.dispose();
  });

  it('reports an adopted main step by the main id it shadows', async () => {
    const window = mount();
    await window.sync.ready;

    window.apply(JSON.stringify(createEmptyProject('Agent state')), {
      source: 'main',
      kind: 'edit',
      mainEntryId: 7,
    });

    expect(latest(window).undo).toEqual([{ kind: 'main', mainEntryId: 7 }]);
    window.sync.dispose();
  });

  it('reports the settle of a delegated undo even though it notifies nobody', async () => {
    const before = createEmptyProject('Before agent');
    const window = mount({
      requestMainHistory: async () => ({ success: true, data: before }),
    });
    await window.sync.ready;
    window.apply(JSON.stringify(createEmptyProject('After agent')), {
      source: 'main',
      kind: 'edit',
      mainEntryId: 7,
    });
    expect(latest(window).undo).toEqual([{ kind: 'main', mainEntryId: 7 }]);

    useTimelineStore.getState().undo();
    await vi.advanceTimersByTimeAsync(0);

    // The step moved to redo: main needs that to order the next undo.
    expect(latest(window).undo).toEqual([]);
    expect(latest(window).redo).toEqual([{ kind: 'main', mainEntryId: 7 }]);
    window.sync.dispose();
  });

  it('reports a cleared history with its new epoch', async () => {
    const window = mount();
    await window.sync.ready;
    controller().addTrack('video', 'Local edit');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    const epoch = window.pushed[window.pushed.length - 1].epoch;

    controller().loadProject(createEmptyProject('Other document'));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(window.pushed[window.pushed.length - 1]).toMatchObject({
      epoch: epoch + 1,
      undo: [],
      redo: [],
    });
    window.sync.dispose();
  });

  it('rides a project push so the write and the stacks that produced it arrive together', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushed.length = 0;

    controller().addTrack('video', 'Local edit');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(window.pushed).toHaveLength(1);
    expect(window.pushed[0].undo).toEqual([
      expect.objectContaining({ kind: 'local', name: 'addTrack' }),
    ]);
    // Same identity as the standalone report: one controller instance.
    expect(window.pushed[0].instanceId).toBe(latest(window).instanceId);
    window.sync.dispose();
  });

  it('keeps one identity across remounts of the same controller', async () => {
    const first = mount();
    await first.sync.ready;
    const id = latest(first).instanceId;
    first.sync.dispose();

    // A development StrictMode double-mount is two sync instances on one
    // controller - not a reload, which is what a fresh identity would mean.
    const second = mount();
    await second.sync.ready;
    expect(latest(second).instanceId).toBe(id);
    second.sync.dispose();
  });

  it('carries authored writes that no command covers', async () => {
    const window = mount();
    await window.sync.ready;
    window.pushed.length = 0;

    // A media import: the asset is added outside the history.
    controller().addMedia({
      id: 'm1',
      path: 'X:/media/m.mp4',
      filename: 'm.mp4',
      type: 'video',
      duration: 30,
      fileSize: 1,
      addedAt: '2026-01-01T00:00:00.000Z',
    });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(window.pushed).toHaveLength(1);
    expect(window.pushed[0].unhistoryedWrites).toBe(1);
    window.sync.dispose();
  });

  it('settles a main undo push instead of appending the step again', async () => {
    const window = mount();
    await window.sync.ready;
    const a = createEmptyProject('A');
    const b = createEmptyProject('B');
    window.apply(JSON.stringify(a), { source: 'main', kind: 'edit', mainEntryId: 7 });
    window.apply(JSON.stringify(b), { source: 'main', kind: 'edit', mainEntryId: 8 });
    expect(controller().getHistorySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
    ]);

    // Crash recovery only listens for controller notifications, so the
    // reconciled adoption must announce itself even though it publishes no
    // command.
    let notifications = 0;
    const off = controller().subscribe(() => {
      notifications += 1;
    });
    // The agent undoes B; main pushes A again, tagged with A. Appending it
    // would give [A, B, A] against main's [A], which no prefix check can fix.
    window.apply(JSON.stringify(a), { source: 'main', kind: 'edit', mainEntryId: 7 });
    off();
    expect(notifications).toBe(1);

    expect(controller().getHistorySnapshot()).toEqual([{ kind: 'main', mainEntryId: 7 }]);
    expect(controller().getHistoryRedoSnapshot()).toEqual([{ kind: 'main', mainEntryId: 8 }]);
    expect(controller().getProject().name).toBe('A');

    // ...and the agent's redo settles it forward again, with no new entry.
    window.apply(JSON.stringify(b), { source: 'main', kind: 'edit', mainEntryId: 8 });
    expect(controller().getHistorySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      { kind: 'main', mainEntryId: 8 },
    ]);
    expect(controller().getHistoryRedoSnapshot()).toEqual([]);
    window.sync.dispose();
  });

  it('refuses a main undo push that would move under a local edit', async () => {
    const window = mount();
    await window.sync.ready;
    const a = createEmptyProject('A');
    window.apply(JSON.stringify(a), { source: 'main', kind: 'edit', mainEntryId: 7 });
    controller().addTrack('video', 'Local edit');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    useProjectStore.setState({ droppedSync: null });

    window.apply(JSON.stringify(createEmptyProject('A undone')), {
      source: 'main',
      kind: 'edit',
      mainEntryId: 7,
    });

    // The local step's inverse belongs to this window's project, not to
    // main's transition, so the push is refused and reported - never reordered.
    expect(useProjectStore.getState().droppedSync).toEqual({ kind: 'edit', dropped: 1 });
    expect(controller().getHistorySnapshot()).toEqual([
      { kind: 'main', mainEntryId: 7 },
      expect.objectContaining({ kind: 'local', name: 'addTrack' }),
    ]);
    window.sync.dispose();
  });

  it('reports nothing after dispose', async () => {
    const window = mount();
    await window.sync.ready;
    window.sync.dispose();
    const count = window.registrations.length;

    controller().addTrack('video', 'After dispose');

    expect(window.registrations).toHaveLength(count);
  });
});
