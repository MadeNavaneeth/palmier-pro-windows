/**
 * Language-preference adoption across windows (detached panels).
 *
 * A detached renderer boots from the same localStorage as the main
 * window, so it starts with the current preference — but its zustand
 * state was a snapshot: switching languages in the main window never
 * reached the already-open panel, which kept its startup locale until
 * reattach or reload. The fix is a storage-event listener in the UI
 * store: saving in one window fires `storage` in the others sharing the
 * storage area (never in the writer), and adoption narrows without
 * re-saving, so it cannot echo back.
 *
 * Two store instances stand in for the two renderers: each loads against
 * its own fake window (own listener list) over one shared storage
 * backing (the shared partition). Dispatching the captured listener is
 * what the browser does for the receiving document.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LANGUAGE_STORAGE_KEY = 'palmier.ui.language';

type StorageListener = (event: { key: string | null; newValue: string | null }) => void;

interface FakeWindow {
  localStorage: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    clear: () => void;
  };
  listeners: StorageListener[];
  addEventListener: (type: string, listener: StorageListener) => void;
}

let backing: Map<string, string>;
let writes: Array<[string, string]>;

function fakeWindow(): FakeWindow {
  const listeners: StorageListener[] = [];
  return {
    listeners,
    localStorage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        writes.push([key, value]);
        backing.set(key, value);
      },
      clear: () => backing.clear(),
    },
    addEventListener: (type, listener) => {
      if (type === 'storage') listeners.push(listener);
    },
  };
}

/** Point the global window at `win` and load a fresh UI store against it. */
async function loadStore(win: FakeWindow) {
  (globalThis as unknown as { window?: unknown }).window = win;
  vi.resetModules();
  const { useUiStore } = await import('./ui');
  return useUiStore;
}

function dispatch(win: FakeWindow, key: string | null, newValue: string | null): void {
  for (const listener of win.listeners) listener({ key, newValue });
}

beforeEach(() => {
  backing = new Map();
  writes = [];
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.resetModules();
});

describe('language preference adoption across windows', () => {
  it('a detached store adopts the preference the main store saved, without writing back', async () => {
    const mainWin = fakeWindow();
    const detachedWin = fakeWindow();
    const main = await loadStore(mainWin);
    // The detached panel booted before any switch: same startup value.
    const detached = await loadStore(detachedWin);
    expect(main.getState().languagePreference).toBe('system');
    expect(detached.getState().languagePreference).toBe('system');

    main.getState().setLanguagePreference('fr');
    expect(main.getState().languagePreference).toBe('fr');
    expect(backing.get(LANGUAGE_STORAGE_KEY)).toBe('fr');
    // The writer's own document never receives a storage event; adopting
    // in the other window must not move either store beyond the switch.
    expect(detached.getState().languagePreference).toBe('system');

    const writesBeforeAdoption = writes.length;
    dispatch(detachedWin, LANGUAGE_STORAGE_KEY, 'fr');

    expect(detached.getState().languagePreference).toBe('fr');
    // Adoption does not re-save: no echo loop back to the main window.
    expect(writes.length).toBe(writesBeforeAdoption);
    expect(main.getState().languagePreference).toBe('fr');
  });

  it('is idempotent: repeated or own-window events change nothing and write nothing', async () => {
    const win = fakeWindow();
    const store = await loadStore(win);
    store.getState().setLanguagePreference('de');
    const writesBefore = writes.length;

    // Same value again — including delivered to the writer's own window,
    // which a browser would not do, the equality guard makes it a no-op.
    dispatch(win, LANGUAGE_STORAGE_KEY, 'de');
    dispatch(win, LANGUAGE_STORAGE_KEY, 'de');

    expect(store.getState().languagePreference).toBe('de');
    expect(writes.length).toBe(writesBefore);
  });

  it('narrows adopted values like the setter: legacy tags canonicalize, garbage follows the system', async () => {
    const win = fakeWindow();
    const store = await loadStore(win);

    // The other window's write is already committed to shared storage by
    // the time its event is delivered; the handler re-reads it from there.
    for (const [saved, expected] of [
      ['pt-br', 'pt-BR'],
      ['zh-tw', 'zh-Hant'],
      ['xx-YY', 'system'],
    ] as const) {
      win.localStorage.setItem(LANGUAGE_STORAGE_KEY, saved);
      dispatch(win, LANGUAGE_STORAGE_KEY, saved);
      expect(store.getState().languagePreference).toBe(expected);
    }

    // Key removed in the other window (newValue null).
    win.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'fr');
    dispatch(win, LANGUAGE_STORAGE_KEY, 'fr');
    expect(store.getState().languagePreference).toBe('fr');
    backing.delete(LANGUAGE_STORAGE_KEY);
    dispatch(win, LANGUAGE_STORAGE_KEY, null);
    expect(store.getState().languagePreference).toBe('system');
  });

  it('a queued stale event cannot regress a newer saved preference', async () => {
    const win = fakeWindow();
    const store = await loadStore(win);

    // Another window saved fr (its event is queued, snapshot 'fr'), then
    // this window saved de before that event was delivered — the common
    // two-main-windows race. Adopting the event's snapshot would regress
    // this window to fr while storage stays de, with no correcting event
    // (this window never receives its own writes). Re-reading storage
    // converges on the latest saved value instead.
    store.getState().setLanguagePreference('de');
    const writesBefore = writes.length;

    dispatch(win, LANGUAGE_STORAGE_KEY, 'fr');

    expect(store.getState().languagePreference).toBe('de');
    expect(backing.get(LANGUAGE_STORAGE_KEY)).toBe('de');
    expect(writes.length).toBe(writesBefore);
  });

  it('ignores unrelated storage keys and follows a storage clear', async () => {
    const win = fakeWindow();
    const store = await loadStore(win);
    store.getState().setLanguagePreference('fr');

    dispatch(win, 'palmier.ui.appearance', 'dark');
    dispatch(win, 'palmier.layout.panels', '{}');
    expect(store.getState().languagePreference).toBe('fr');

    // A clear() in the other window reports key === null and lands on the
    // same follow-the-system a fresh boot from the emptied storage reads.
    win.localStorage.clear();
    dispatch(win, null, null);
    expect(store.getState().languagePreference).toBe('system');
  });

  it('direct adoption mirrors the setter narrowing without persisting', async () => {
    const win = fakeWindow();
    const store = await loadStore(win);

    store.getState().adoptLanguagePreference('fr');
    expect(store.getState().languagePreference).toBe('fr');
    expect(backing.has(LANGUAGE_STORAGE_KEY)).toBe(false);
    expect(writes).toEqual([]);
  });
});