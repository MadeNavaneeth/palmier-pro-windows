import { expect, it, vi } from 'vitest';
const harness = vi.hoisted(() => ({
  state: { shortcutPreset: 'default' as 'default' | 'fcp', shortcutHelpOpen: false, commandPaletteOpen: false },
  dispatch: vi.fn(), cleanup: null as null | (() => void),
}));
vi.mock('react', () => ({
  useCallback: <T>(fn: T) => fn,
  useEffect: (effect: () => void | (() => void)) => { harness.cleanup = effect() ?? null; },
}));
vi.mock('../store/ui', () => ({ useUiStore: { getState: () => harness.state } }));
vi.mock('../lib/shortcut-dispatcher', () => ({ dispatchShortcut: harness.dispatch }));
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
function Harness() { useKeyboardShortcuts(); return null; }

it('routes key events without a CommonJS global and reads the current preset', () => {
  let listener: ((e: KeyboardEvent) => void) | undefined;
  const add = vi.fn((_name: string, fn: (e: KeyboardEvent) => void) => { listener = fn; });
  const remove = vi.fn();
  class FakeElement {
    constructor(readonly tagName = 'DIV') {}
    isContentEditable = false;
    closest() { return null; }
  }
  vi.stubGlobal('window', { addEventListener: add, removeEventListener: remove });
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('require', undefined);
  const key = (key: string, extras: Partial<KeyboardEvent> = {}) => {
    const preventDefault = vi.fn();
    listener!({ key, target: null, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, preventDefault, ...extras } as KeyboardEvent);
    return preventDefault;
  };
  try {
    Harness();
    expect(add).toHaveBeenCalledWith('keydown', expect.any(Function));
    expect(key('v')).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenLastCalledWith('pointerTool', false);
    expect(key('t')).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenLastCalledWith('trimTool', false);
    expect(key('o', { ctrlKey: true })).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenLastCalledWith('openProject', false);
    harness.state.shortcutPreset = 'fcp';
    harness.dispatch.mockClear();
    expect(key('v')).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    expect(key('a')).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenLastCalledWith('pointerTool', false);
    harness.dispatch.mockClear();
    expect(key('t', { target: new FakeElement('INPUT') as unknown as EventTarget })).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    harness.state.commandPaletteOpen = true;
    expect(key('t')).not.toHaveBeenCalled();
    expect(key('Escape')).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenLastCalledWith('deselectAll', true);
    harness.cleanup?.();
    expect(remove).toHaveBeenCalledWith('keydown', listener);
  } finally {
    harness.state.shortcutPreset = 'default'; harness.state.commandPaletteOpen = false; harness.state.shortcutHelpOpen = false;
    harness.dispatch.mockReset(); harness.cleanup = null; vi.unstubAllGlobals();
  }
});
