/**
 * EditorOnboardingGuide — editor-scoped guidance shown once, after the first
 * project is open (upstream PRs #456/#458; the remainder of the onboarding
 * row in docs/UPSTREAM_PARITY.md).
 *
 * The welcome tour covers choosing a project. This covers working in one:
 * timeline basics and Agent basics, as three plain cards. It is deliberately
 * not upstream's anchored spotlight tour — no element highlighting and no
 * clip or tab preparation — so it needs no knowledge of where panels sit.
 *
 * Dismissal uses the welcome tour's contract: one localStorage key, written
 * on every dismissal path (Skip, Done, Escape, backdrop), so the guide
 * shows once per stored profile and reappears only with fresh storage.
 * Showing also requires the welcome tour to be done or skipped, so the two
 * tours never stack.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../store/project';
import { isWelcomeTourDismissed } from './OnboardingTour';

export const EDITOR_GUIDE_STORAGE_KEY = 'palmier.onboarding.editor.dismissed';

export const EDITOR_GUIDE_STEPS = [
  {
    title: 'Timeline',
    body: 'Drag media from the Media panel onto a timeline track to place a clip. Select a clip to change it in the Inspector. Press Space to play or pause.',
  },
  {
    title: 'Move and trim',
    body: 'Drag a clip to move it, and drag a clip edge to trim it. Press Ctrl+Z to undo.',
  },
  {
    title: 'Agent panel',
    body: 'Type a request in the Agent panel to make edits, such as removing silence or adding a title. The result appears on the timeline, ready to play back or adjust by hand.',
  },
] as const;

export function isEditorGuideDismissed(): boolean {
  try {
    return window.localStorage?.getItem(EDITOR_GUIDE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissEditorGuide(): void {
  try {
    window.localStorage?.setItem(EDITOR_GUIDE_STORAGE_KEY, '1');
  } catch { /* quota */ }
}

/**
 * The one place the show-once decision is made: a project is open, the
 * welcome tour is done or skipped, and this guide has not been dismissed.
 */
export function shouldShowEditorGuide(args: {
  projectOpen: boolean;
  welcomeDismissed: boolean;
  editorDismissed: boolean;
}): boolean {
  return args.projectOpen && args.welcomeDismissed && !args.editorDismissed;
}

export function EditorOnboardingGuide() {
  const isLoaded = useProjectStore((s) => s.isLoaded);
  const [index, setIndex] = useState(0);
  // Read once at mount: the guide is mounted when the workspace opens a
  // project, so the storage facts at that moment decide. Dismissal writes
  // the editor key and hides it for this session as well.
  const [visible, setVisible] = useState(() =>
    shouldShowEditorGuide({
      projectOpen: useProjectStore.getState().isLoaded,
      welcomeDismissed: isWelcomeTourDismissed(),
      editorDismissed: isEditorGuideDismissed(),
    }),
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // Move focus into the guide on open and back to where it was on close,
  // the same pattern ShortcutHelpDialog uses, so keyboard focus is never
  // left behind the overlay.
  useEffect(() => {
    if (!visible) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    primaryRef.current?.focus();
    return () => restoreFocusRef.current?.focus();
  }, [visible]);

  const close = useCallback(() => {
    dismissEditorGuide();
    setVisible(false);
  }, []);

  if (!visible || !isLoaded) return null;

  const step = EDITOR_GUIDE_STEPS[index];
  const last = index === EDITOR_GUIDE_STEPS.length - 1;

  // Escape dismisses here rather than falling through to the global
  // shortcut layer, where Escape means deselectAll on the timeline behind
  // the guide. Tab stays inside the panel while it is open.
  const handleKeyDown = (event: React.KeyboardEvent) => {
    // Keep every keydown from reaching the global shortcut layer while the
    // guide is open; it guards only the shortcut sheet and palette as
    // modals, so editor shortcuts (M for a marker, for example) would
    // otherwise fire behind the guide. Stopping propagation does not
    // cancel the default action, so Space and Enter still activate the
    // focused button.
    event.stopPropagation();
    if (event.key === 'Escape') {
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = panelRef.current?.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (!focusable || focusable.length === 0) return;
    const first = focusable[0];
    const lastFocusable = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      lastFocusable.focus();
    } else if (!event.shiftKey && document.activeElement === lastFocusable) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Editor guide"
        onKeyDown={handleKeyDown}
        className="w-[420px] rounded-lg border border-surface-3 bg-surface-1 p-5 shadow-2xl"
      >
        <p className="text-[10px] uppercase tracking-wide text-text-muted">Step {index + 1} of {EDITOR_GUIDE_STEPS.length}</p>
        <h2 className="mt-1 text-sm font-medium text-text-primary">{step.title}</h2>
        <p className="mt-2 text-xs leading-5 text-text-secondary">{step.body}</p>
        <div className="mt-4 flex items-center justify-between">
          <button onClick={close} className="text-[11px] text-text-muted hover:text-text-secondary">Skip tour</button>
          <div className="flex items-center gap-2">
            {index > 0 && (
              <button
                onClick={() => {
                  setIndex((i) => i - 1);
                  // Returning to the first step unmounts this button; move
                  // focus to Next so it is not lost to the document body.
                  if (index === 1) primaryRef.current?.focus();
                }}
                className="rounded border border-surface-3 px-3 py-1.5 text-xs text-text-secondary hover:bg-surface-2"
              >
                Back
              </button>
            )}
            <button
              ref={primaryRef}
              onClick={() => {
                if (last) close();
                else setIndex((i) => i + 1);
              }}
              className="rounded bg-accent px-3 py-1.5 text-xs font-medium text-surface-0 hover:bg-accent-hover"
            >
              {last ? 'Done' : 'Next'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
