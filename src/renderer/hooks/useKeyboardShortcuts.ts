/**
 * useKeyboardShortcuts — global keyboard handler for the timeline editor.
 *
 * The chords themselves live in `shared/editor/shortcuts.ts`. This hook only
 * maps a matched command id to an action, which keeps the help panel and the
 * handler from drifting apart: an id with no case here is a TypeScript error,
 * not a key that silently does nothing.
 *
 * Upstream issue #164 (Premiere / DaVinci Resolve keyboard parity).
 */

import { useEffect, useCallback } from 'react';
import { dispatchShortcut } from '../lib/shortcut-dispatcher';
import { captureNestKeyboardAuthority } from '../lib/nest-shortcut';
import { useUiStore } from '../store/ui';
import { matchShortcut, shortcutsForPreset, type ShortcutId } from '../../shared/editor/shortcuts';

/**
 * Commands that stay live while a modal is open.
 *
 * Everything else belongs to the dialog. Escape has to keep working or a modal
 * could trap the keyboard, and the shortcut sheet stays toggleable so it can be
 * dismissed the same way it was opened.
 */
const MODAL_SAFE_SHORTCUTS: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  'deselectAll',
  'showShortcuts',
  'showCommandPalette',
]);

/**
 * True when the focused element should consume this key itself.
 *
 * Text entry claims every key — otherwise `c` would razor the timeline while
 * renaming a clip. A focused button claims only its activation keys, so Space
 * still presses the button (which keyboard-only navigation depends on) while
 * J/K/L and the rest keep working after a toolbar click leaves focus behind.
 */
function targetConsumesKey(target: EventTarget | null, key: string): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;

  switch (target.tagName) {
    case 'INPUT':
    case 'TEXTAREA':
    case 'SELECT':
      return true;
    case 'BUTTON':
    case 'A':
      return key === ' ' || key === 'Enter';
    default:
      return false;
  }
}

export function useKeyboardShortcuts() {
  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    if (targetConsumesKey(event.target, event.key)) {
      const target = event.target as HTMLElement | null;
      const inPalette = target?.closest?.('[data-command-palette]') !== null;
      if (!inPalette) return;
      if (event.key !== 'Escape') return;
    }

    const ui = useUiStore.getState();

    // The preset is resolved per event rather than cached, so a switch takes
    // effect on the next keypress without re-binding the listener.
    const shortcut = matchShortcut(event, shortcutsForPreset(ui.shortcutPreset));
    if (!shortcut) return;

    // The export surface is a workspace panel (#166), not a modal: shortcuts
    // stay live while it is open, which is the point of being able to adjust
    // settings between renders. Only the shortcut sheet blocks.
    const modalOpen = ui.shortcutHelpOpen || ui.commandPaletteOpen;
    if (modalOpen && !MODAL_SAFE_SHORTCUTS.has(shortcut.id)) return;

    if (shortcut.id === 'nestSelected') {
      const authority = captureNestKeyboardAuthority(event);
      if (!authority) return;
      event.preventDefault();
      // A held key must not wrap the newly selected compound again.
      if (event.repeat) return;
      dispatchShortcut(shortcut.id, authority);
      return;
    }

    const selectForward = shortcut.id === 'selectForwardOnTrack'
      || shortcut.id === 'selectForwardOnAllTracks';
    // These two selection commands belong to the timeline. When a different
    // panel's control owns focus (media grid, preview, curve editor, etc.),
    // leave its unhandled A/Shift+A alone. A plain body/document target is
    // still the normal focus after clicking a non-focusable timeline clip.
    if (selectForward && event.target instanceof HTMLElement
      && event.target.tagName !== 'BODY' && event.target.tagName !== 'HTML'
      && !event.target.closest('[data-tour-anchor="timeline"]')) return;

    event.preventDefault();
    // Link expansion can introduce an earlier member on another track.
    // Re-running on OS key auto-repeat would unexpectedly re-anchor the
    // selection; a separate press is still an intentional new command.
    if (selectForward && event.repeat) return;
    dispatchShortcut(shortcut.id);
  }, []);

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);
}
