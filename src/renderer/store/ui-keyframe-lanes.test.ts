/**
 * The timeline keyframe lane disclosure is session-only UI state.
 *
 * Same storage stub as the splits/panels tests beside it: the contract is that
 * toggling changes the in-memory set and writes nothing, so a restart (or a
 * project switch) cannot leave the timeline in an expanded layout the user did
 * not ask for.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

function installStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    },
  });
  return store;
}

async function loadStore() {
  vi.resetModules();
  const module = await import('./ui');
  return module.useUiStore;
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('timeline keyframe lane stacks (#535-541)', () => {
  it('starts collapsed', async () => {
    installStorage();
    const useUiStore = await loadStore();
    expect(useUiStore.getState().expandedKeyframeTrackIds.size).toBe(0);
  });

  it('toggles one track at a time and never persists the set', async () => {
    const storage = installStorage();
    const useUiStore = await loadStore();

    useUiStore.getState().toggleKeyframeTrackLanes('track-1');
    expect([...useUiStore.getState().expandedKeyframeTrackIds]).toEqual(['track-1']);

    useUiStore.getState().toggleKeyframeTrackLanes('track-2');
    expect([...useUiStore.getState().expandedKeyframeTrackIds]).toEqual(['track-1', 'track-2']);

    useUiStore.getState().toggleKeyframeTrackLanes('track-1');
    expect([...useUiStore.getState().expandedKeyframeTrackIds]).toEqual(['track-2']);

    expect(storage.size).toBe(0);
  });
});
