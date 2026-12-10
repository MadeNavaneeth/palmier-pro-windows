/**
 * Caption preview state (upstream PR #511) is transient UI state.
 *
 * Same storage stub as the keyframe-lane test beside it: the store loads
 * happen inside try/catch, then every preview action must write nothing —
 * the engagement, the on/off choice, and the center are session state,
 * never project or storage state. Leaving the Captions tab (release)
 * withdraws the preview and restores the default center while keeping
 * the on/off choice, mirroring upstream's editor-level flag clearing
 * only its published configuration on disappear.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CAPTION_PREVIEW_DEFAULT_CENTER } from '../../shared/captions/preview';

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

describe('caption preview state (#511)', () => {
  it('starts unengaged, enabled, at the default center', async () => {
    installStorage();
    const useUiStore = await loadStore();

    const state = useUiStore.getState();
    expect(state.captionPreviewEngaged).toBe(false);
    expect(state.captionPreviewEnabled).toBe(true);
    expect(state.captionPreviewCenter).toEqual(CAPTION_PREVIEW_DEFAULT_CENTER);
  });

  it('engages while the Captions tab is shown and snaps the center', async () => {
    installStorage();
    const useUiStore = await loadStore();

    useUiStore.getState().engageCaptionPreview();
    expect(useUiStore.getState().captionPreviewEngaged).toBe(true);

    useUiStore.getState().setCaptionPreviewCenter({ x: 0.51, y: 0.88 });
    expect(useUiStore.getState().captionPreviewCenter).toEqual({ x: 0.5, y: 0.88 });

    useUiStore.getState().setCaptionPreviewCenter({ x: 0.25, y: 0.489 });
    expect(useUiStore.getState().captionPreviewCenter).toEqual({ x: 0.25, y: 0.5 });
  });

  it('release withdraws the preview and restores the default center', async () => {
    installStorage();
    const useUiStore = await loadStore();

    useUiStore.getState().engageCaptionPreview();
    useUiStore.getState().setCaptionPreviewCenter({ x: 0.2, y: 0.3 });
    useUiStore.getState().releaseCaptionPreview();

    const state = useUiStore.getState();
    expect(state.captionPreviewEngaged).toBe(false);
    expect(state.captionPreviewCenter).toEqual(CAPTION_PREVIEW_DEFAULT_CENTER);
    // The on/off choice survives the session, like upstream's flag.
    expect(state.captionPreviewEnabled).toBe(true);
  });

  it('dismiss turns the preview off and release does not turn it back on', async () => {
    installStorage();
    const useUiStore = await loadStore();

    useUiStore.getState().engageCaptionPreview();
    // The generate-success / Escape / close-button path.
    useUiStore.getState().dismissCaptionPreview();
    expect(useUiStore.getState().captionPreviewEnabled).toBe(false);

    useUiStore.getState().releaseCaptionPreview();
    useUiStore.getState().engageCaptionPreview();
    expect(useUiStore.getState().captionPreviewEnabled).toBe(false);

    // The panel switch can turn it back on.
    useUiStore.getState().setCaptionPreviewEnabled(true);
    expect(useUiStore.getState().captionPreviewEnabled).toBe(true);
  });

  it('never persists any of it', async () => {
    const storage = installStorage();
    const useUiStore = await loadStore();

    useUiStore.getState().engageCaptionPreview();
    useUiStore.getState().setCaptionPreviewCenter({ x: 0.2, y: 0.3 });
    useUiStore.getState().dismissCaptionPreview();
    useUiStore.getState().setCaptionPreviewEnabled(true);
    useUiStore.getState().releaseCaptionPreview();

    expect(storage.size).toBe(0);
  });
});