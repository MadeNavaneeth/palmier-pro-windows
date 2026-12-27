/**
 * App-shell localization: detached windows, workspace loading state and the
 * title-bar chrome.
 *
 * English stays byte-identical to the pre-localization copy. An explicit
 * stored locale localizes panel names upstream already carries (Inspector,
 * Export, Account, Appearance, Workspace layout) while Windows-authored copy
 * with no upstream entry (Move back to workspace, Initializing...) falls back
 * to English. Nothing here is machine-translated.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each case resets and imports the complete renderer graph; keep a bounded
// allowance for cold imports on loaded Windows/Linux CI workers.
vi.setConfig({ testTimeout: 30_000 });

const LANGUAGE_STORAGE_KEY = 'palmier.ui.language';

let backing: Map<string, string>;

function installWindow(search = ''): void {
  const stub = {
    localStorage: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
    },
    location: { search },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as unknown as { window?: unknown }).window = stub;
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['en-US'], language: 'en-US' },
    configurable: true,
  });
}

beforeEach(() => {
  backing = new Map();
  vi.resetModules();
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.resetModules();
});

/** Render App fresh around a stored locale and window search. */
type HardRecoveryFixture = 'pending' | 'failed' | 'saved' | 'ordinary';

async function renderApp(locale: string, search = '', recovery?: HardRecoveryFixture): Promise<string> {
  backing.set(LANGUAGE_STORAGE_KEY, locale);
  installWindow(search);
  vi.resetModules();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { App } = await import('./App');
  if (recovery) {
    const { useTimelineStore } = await import('./store/timeline');
    const { useProjectStore } = await import('./store/project');
    const {
      hardMainHistoryRecoveryState, hardMainHistoryRecoveryNotice,
      markHardMainHistoryFailure, settleHardMainHistoryRecovery,
    } = await import('./store/main-history-authority');
    const controller = useTimelineStore.getState().controller;
    if (recovery !== 'ordinary') {
      markHardMainHistoryFailure(controller);
      const state = hardMainHistoryRecoveryState(controller)!;
      if (recovery !== 'pending') settleHardMainHistoryRecovery(controller, state.revision, recovery === 'saved');
      useProjectStore.getState().recordUndoRefusal(hardMainHistoryRecoveryNotice(controller));
    } else {
      useProjectStore.getState().recordUndoRefusal('Unrelated undo refusal');
    }
  }
  return renderToStaticMarkup(React.createElement(App));
}

describe('detached panel window chrome', () => {
  it('renders the English panel name and waiting copy by default', async () => {
    const html = await renderApp('en', '?panel=inspector');
    expect(html).toContain('data-detached-panel="inspector"');
    expect(html).toContain('>Inspector</span>');
    expect(html).toContain('Move back to workspace');
    expect(html).toContain('Open a project in the main window');
  });

  it('localizes the panel name while Windows-authored copy falls back to English', async () => {
    const html = await renderApp('fr', '?panel=inspector');
    // Inspector is an upstream-imported key (MESSAGES.fr.Inspector).
    expect(html).toContain('>Inspecteur</span>');
    expect(html).toContain('Move back to workspace');
    expect(html).toContain('Open a project in the main window');
  });
});

describe('detached agent window chrome', () => {
  it('renders the English header, move-back action and loading line', async () => {
    const html = await renderApp('en', '?panel=agent');
    expect(html).toContain('data-detached-panel="agent"');
    expect(html).toContain('Move back to workspace');
    expect(html).toContain('Loading the conversation…');
  });

  it('keeps en-only agent window copy in English under a stored locale', async () => {
    const html = await renderApp('fr', '?panel=agent');
    expect(html).toContain('Move back to workspace');
    expect(html).toContain('Loading the conversation…');
  });
});

describe('workspace bootstrap', () => {
  it('renders the initializing line in English, including fallback under a stored locale', async () => {
    const en = await renderApp('en');
    expect(en).toContain('Initializing...');
    const fr = await renderApp('fr');
    expect(fr).toContain('Initializing...');
  });
});

describe('detached hard history recovery notice', () => {
  it.each(['inspector', 'agent'])('shows only the persistent local recovery status in a detached %s window', async (panel) => {
    const search = `?panel=${panel}`;
    const pending = await renderApp('en', search, 'pending');
    expect(pending).toContain('data-hard-history-recovery-notice');
    expect(pending).toContain('Keep this panel open until a separate local recovery copy is confirmed.');
    expect(pending).toContain('Do not close or reload yet.');
    expect(pending).not.toContain('separate local recovery copy is saved');
    expect(pending).not.toContain('data-undo-refusal-notice');

    const failed = await renderApp('en', search, 'failed');
    expect(failed).toContain('data-hard-history-recovery-notice');
    expect(failed).toContain('Could not save a separate local recovery copy. Keep this panel open; do not close or reload yet.');
    expect(failed).not.toContain('separate local recovery copy is saved');

    const saved = await renderApp('en', search, 'saved');
    expect(saved).toContain('data-hard-history-recovery-notice');
    expect(saved).toContain('A separate local recovery copy is saved. Close this detached panel, then reload the workspace to review it as an unsaved project.');
    expect(saved).not.toContain('do not close or reload yet');
    // Not a dismiss button: the warning remains tied to the failed controller.
    expect(saved).toMatch(/<p[^>]*data-hard-history-recovery-notice[^>]*lang="en"/);
    expect(saved).not.toContain('data-undo-refusal-notice');

    const ordinary = await renderApp('en', search, 'ordinary');
    expect(ordinary).not.toContain('data-hard-history-recovery-notice');
    expect(ordinary).not.toContain('data-undo-refusal-notice');
  });

  it('does not mount an extra hard-recovery-only notice in the normal workspace', async () => {
    const html = await renderApp('en', '', 'saved');
    expect(html).not.toContain('data-hard-history-recovery-notice');
    expect(html).not.toContain('Close this detached panel');
  });
});
