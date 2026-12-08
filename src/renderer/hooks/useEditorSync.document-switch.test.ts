/**
 * Main-initiated document switches in a window (upstream #331, phase 2b).
 *
 * The agent's new_project / open_project replace the session's document in
 * main while this window still holds the old document and its undo entries.
 * Adopting that push as an ordinary ReplaceProjectCommand stacked the new
 * document on top of the old document's history, so one UI undo brought the
 * replaced document back. Main now says the switch explicitly, as a
 * document epoch carried on its broadcasts: the first broadcast whose epoch
 * is newer than the one this window applied clears the local history and
 * adopts the snapshot entry-free (the renderer-initiated loadProject
 * shape), and the cleared-history report is what then drops main's history
 * for the old document. The same epoch again is an ordinary edit on the
 * current document, which is what makes a replayed switch signal harmless.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorController } from '../../shared/editor/controller';
import { createEmptyProject } from '../../shared/types/project';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import {
  createEditorSync,
  type EditorSync,
  type SessionProjectState,
} from './useEditorSync';

const PUSH_DEBOUNCE_MS = 300;

interface Mounted {
  sync: EditorSync;
  registrations: HistoryRegistration[];
  pushes: string[];
  apply: (payload: unknown, metadata?: unknown) => void;
}

function mount(options: {
  pullState?: () => Promise<SessionProjectState>;
} = {}): Mounted {
  const registrations: HistoryRegistration[] = [];
  const pushes: string[] = [];
  const listeners: Array<(payload: unknown, metadata?: unknown) => void> = [];
  let replySequence = 0;
  const sync = createEditorSync({
    controller: useTimelineStore.getState().controller,
    pullSessionState: options.pullState
      ?? (async () => ({ project: null, filePath: null })),
    pushSnapshot: async (payload) => {
      pushes.push(payload);
      replySequence += 1;
      return { success: true, sequence: replySequence };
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
  });
  return {
    sync,
    registrations,
    pushes,
    apply: (payload, metadata) => {
      for (const listener of [...listeners]) listener(payload, metadata);
    },
  };
}

function controller(): EditorController {
  return useTimelineStore.getState().controller;
}

function latestRegistration(mounted: Mounted): HistoryRegistration {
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

/** Settle the mount push and one local edit, so sequences and acks are real. */
async function mountWithLocalEdit(mounted: Mounted): Promise<void> {
  await mounted.sync.ready;
  await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
  controller().addTrack('video', 'Local edit');
  await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
}

beforeEach(() => {
  vi.useFakeTimers();
  resetRenderer();
  useTimelineStore.setState({ delegateHistory: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a main-initiated document switch', () => {
  it('clears the window history and adopts the snapshot entry-free, so undo cannot resurrect the old document', async () => {
    useProjectStore.setState({ isLoaded: true, filePath: null, name: 'Local' });
    const window = mount();
    await mountWithLocalEdit(window);
    const epochBefore = controller().getHistoryEpoch();
    expect(controller().canUndo()).toBe(true);

    window.apply(JSON.stringify(createEmptyProject('Switched Doc')), {
      source: 'main',
      kind: 'edit',
      mainEntryId: 9,
      sequence: 10,
      documentEpoch: 1,
      filePath: '/docs/switched.vproj',
    });

    expect(controller().getProject().name).toBe('Switched Doc');
    expect(useProjectStore.getState().filePath).toBe('/docs/switched.vproj');
    expect(useProjectStore.getState().name).toBe('Switched Doc');
    // Entry-free: no ReplaceProjectCommand for the switch, and the local
    // entry that preceded it is gone with the replaced document.
    expect(controller().getHistoryEpoch()).toBe(epochBefore + 1);
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().getHistoryRedoSnapshot()).toEqual([]);
    expect(controller().canUndo()).toBe(false);
    // The cleared history is reported with its new epoch -- the report that
    // makes main drop its history for the old document.
    expect(latestRegistration(window)).toMatchObject({
      epoch: epochBefore + 1,
      undo: [],
      redo: [],
    });

    expect(controller().undo()).toBe(false);
    expect(controller().getProject().name).toBe('Switched Doc');
    window.sync.dispose();
  });

  it('still clears when the switch is untitled to untitled (null to null)', async () => {
    useProjectStore.setState({ isLoaded: true, filePath: null, name: 'Old Untitled' });
    const window = mount();
    await mountWithLocalEdit(window);
    expect(useProjectStore.getState().filePath).toBeNull();

    window.apply(JSON.stringify(createEmptyProject('Brand New Untitled')), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      documentEpoch: 1,
      filePath: null,
    });

    expect(controller().getProject().name).toBe('Brand New Untitled');
    expect(useProjectStore.getState().filePath).toBeNull();
    expect(useProjectStore.getState().name).toBe('Brand New Untitled');
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().canUndo()).toBe(false);
    window.sync.dispose();
  });

  it('still clears when the same path is reopened', async () => {
    useProjectStore.setState({
      isLoaded: true,
      filePath: '/docs/same.vproj',
      name: 'Same Path Doc',
    });
    const window = mount();
    await mountWithLocalEdit(window);

    window.apply(JSON.stringify(createEmptyProject('Reopened Same Path')), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      documentEpoch: 1,
      filePath: '/docs/same.vproj',
    });

    expect(controller().getProject().name).toBe('Reopened Same Path');
    expect(useProjectStore.getState().filePath).toBe('/docs/same.vproj');
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().canUndo()).toBe(false);
    window.sync.dispose();
  });

  it('does not re-clear on a replayed switch signal after new local edits', async () => {
    const window = mount();
    await mountWithLocalEdit(window);
    const switchProject = createEmptyProject('Switched Doc');
    window.apply(JSON.stringify(switchProject), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      documentEpoch: 1,
      filePath: null,
    });
    const epochAfterSwitch = controller().getHistoryEpoch();

    controller().addTrack('video', 'Edit on the new document');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(controller().canUndo()).toBe(true);

    // The same epoch again -- a duplicate broadcast of the switch -- is an
    // ordinary push of the current document, never a second clear.
    window.apply(JSON.stringify(controller().getProject()), {
      source: 'main',
      kind: 'edit',
      sequence: 11,
      documentEpoch: 1,
      filePath: null,
    });

    expect(controller().getHistoryEpoch()).toBe(epochAfterSwitch);
    expect(controller().canUndo()).toBe(true);
    // And the local edit is still undoable in its own right.
    expect(controller().undo()).toBe(true);
    expect(controller().getProject().name).toBe('Switched Doc');
    window.sync.dispose();
  });

  it('applies a switch held behind a pending local write, after that write settles', async () => {
    useProjectStore.setState({ isLoaded: true, filePath: null, name: 'Local' });
    const window = mount();
    await mountWithLocalEdit(window);

    // A second local edit arms the debounce; both broadcasts behind it are
    // held. The ordinary one sequences at the coming acknowledgement and is
    // superseded by the local write; the switch sequences after it.
    controller().addTrack('video', 'Pending local edit');
    const epochBefore = controller().getHistoryEpoch();
    window.apply(JSON.stringify(createEmptyProject('Stale Agent Edit')), {
      source: 'main',
      kind: 'edit',
      sequence: 3,
    });
    window.apply(JSON.stringify(createEmptyProject('Held Switch Doc')), {
      source: 'main',
      kind: 'edit',
      sequence: 4,
      documentEpoch: 1,
      filePath: '/docs/held-switch.vproj',
    });
    // Nothing adopted mid-flight: the pending commit still owns the window.
    expect(controller().getProject().name).toBe('Local');

    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);

    expect(controller().getProject().name).toBe('Held Switch Doc');
    expect(useProjectStore.getState().filePath).toBe('/docs/held-switch.vproj');
    // The switch cleared on drain, taking both local edits with the old
    // document; the superseded ordinary push published nothing.
    expect(controller().getHistoryEpoch()).toBe(epochBefore + 1);
    expect(controller().getHistorySnapshot()).toEqual([]);
    expect(controller().canUndo()).toBe(false);
    window.sync.dispose();
  });
});

describe('ordinary main edits on the current document', () => {
  it('do not clear, even when they carry the current document epoch', async () => {
    const window = mount();
    await mountWithLocalEdit(window);
    window.apply(JSON.stringify(createEmptyProject('First Doc')), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      documentEpoch: 1,
      filePath: null,
    });
    const epochAfterSwitch = controller().getHistoryEpoch();

    controller().addTrack('video', 'Edit on first doc');
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    const tracksBefore = controller().getTracks().length;

    window.apply(JSON.stringify(createEmptyProject('Agent Edit On First Doc')), {
      source: 'main',
      kind: 'edit',
      sequence: 11,
      documentEpoch: 1,
      filePath: null,
    });

    expect(controller().getProject().name).toBe('Agent Edit On First Doc');
    expect(controller().getHistoryEpoch()).toBe(epochAfterSwitch);
    // Both the local edit and the adopted ordinary edit are on the stack...
    expect(controller().getHistorySnapshot()).toHaveLength(2);
    // ...and undo walks them in order, never across the switch.
    expect(controller().undo()).toBe(true);
    expect(controller().getProject().name).toBe('First Doc');
    expect(controller().getTracks()).toHaveLength(tracksBefore);
    expect(controller().undo()).toBe(true);
    expect(controller().getTracks()).toHaveLength(tracksBefore - 1);
    window.sync.dispose();
  });

  it('seeds the seen epoch from the mount pull, so the current document is not cleared on its first ordinary push', async () => {
    useProjectStore.setState({ isLoaded: true, filePath: null, name: 'Mine' });
    controller().loadProject(createEmptyProject('Mine'));
    controller().addTrack('video', 'Local edit');
    const epochBefore = controller().getHistoryEpoch();

    const window = mount({
      pullState: async () => ({ project: null, filePath: null, documentEpoch: 5 }),
    });
    await window.sync.ready;

    window.apply(JSON.stringify(createEmptyProject('Main Ordinary Edit')), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      documentEpoch: 5,
      filePath: null,
    });

    expect(controller().getProject().name).toBe('Main Ordinary Edit');
    expect(controller().getHistoryEpoch()).toBe(epochBefore);
    expect(controller().getHistorySnapshot()).toHaveLength(2);
    expect(controller().undo()).toBe(true);
    expect(controller().getProject().name).toBe('Mine');
    window.sync.dispose();
  });

  it('treats an unusable epoch as absent, degrading to the ordinary adopt', async () => {
    const window = mount();
    await mountWithLocalEdit(window);
    const epochBefore = controller().getHistoryEpoch();

    window.apply(JSON.stringify(createEmptyProject('Legacy Adopt')), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      documentEpoch: 'next',
      filePath: null,
    });

    expect(controller().getProject().name).toBe('Legacy Adopt');
    expect(controller().getHistoryEpoch()).toBe(epochBefore);
    expect(controller().getHistorySnapshot()).toHaveLength(2);
    window.sync.dispose();
  });

  it('treats an absent epoch as absent, exactly as before the field existed', async () => {
    const window = mount();
    await mountWithLocalEdit(window);
    const epochBefore = controller().getHistoryEpoch();

    window.apply(JSON.stringify(createEmptyProject('Untagged Epoch Edit')), {
      source: 'main',
      kind: 'edit',
      sequence: 10,
      filePath: null,
    });

    expect(controller().getProject().name).toBe('Untagged Epoch Edit');
    expect(controller().getHistoryEpoch()).toBe(epochBefore);
    expect(controller().getHistorySnapshot()).toHaveLength(2);
    window.sync.dispose();
  });
});