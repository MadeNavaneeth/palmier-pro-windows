import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandPalette } from '../components/CommandPalette';
import type * as UiStoreModule from '../store/ui';
import { captureNestPaletteAuthority as capture, commitNestShortcut, markNestPaletteClosed as confirmClose } from './nest-shortcut';
import { controller, key, paletteFixture, seedNest, snapshot, timelineStore, ui } from './nest-shortcut.test-fixture';

// SSR normally uses Zustand's initial state. Read the live fixture for React
// selectors only, preserving the real getState/setState and real close action.
vi.mock('../store/ui', async importOriginal => {
  const original = await importOriginal<typeof UiStoreModule>();
  const api = original.useUiStore;
  const select = <T>(selector: (s: ReturnType<typeof api.getState>) => T) => selector(api.getState());
  return { ...original, useUiStore: Object.assign(select, api) };
});

beforeEach(seedNest);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type P = ReturnType<typeof paletteFixture>;
type Props = {
  children?: React.ReactNode;
  ref?: { current: unknown };
  role?: string;
  'data-index'?: number;
  'data-command-id'?: string;
  onMouseEnter?: () => void;
  onClick?: (e: { nativeEvent: MouseEvent }) => void;
  onKeyDown?: (e: { key: string; preventDefault: () => void; nativeEvent: KeyboardEvent }) => void;
};
function descendants(node: React.ReactNode): React.ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement<Props>(node)) return [];
  return [node, ...descendants(node.props.children)];
}

// Real component closures and refs, captured during server rendering; the
// synthetic DOM and manually drained RAF below do not stand in for native UI.
function rows(p: P) {
  let picked = false;
  let nodes: React.ReactElement<Props>[] = [];
  function Probe() {
    const tree = CommandPalette();
    nodes = descendants(tree);
    const nest = nodes.find(n => n.props['data-command-id'] === 'nestSelected')!;
    if (!picked) {
      picked = true;
      nest.props.onMouseEnter!(); // highlighted Nest; actual focus can still be elsewhere
    }
    return tree;
  }
  const html = renderToStaticMarkup(React.createElement(Probe));
  const button = nodes.find(n => n.props['data-command-id'] === 'nestSelected')!;
  const input = nodes.find(n => n.type === 'input')!;
  const list = nodes.find(n => n.type === 'div' && n.props.ref)!;
  const dialog = nodes.find(n => n.props.role === 'dialog')!;
  input.props.ref!.current = p.input;
  list.props.ref!.current = {
    querySelector: (selector: string) => selector === 'button[data-index="' + button.props['data-index'] + '"]' ? p.nest.asHtml() : null,
  };
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  return {
    html, frames,
    enter: () => dialog.props.onKeyDown!({ key: 'Enter', preventDefault: () => {}, nativeEvent: p.enter() }),
    click: () => button.props.onClick!({ nativeEvent: p.click() }),
  };
}

it.each(['search', 'active Nest button', 'primary click'] as const)('the actual highlighted palette row closes and defers one canonical command from %s', origin => {
  const p = paletteFixture();
  ui.setState({ shortcutPreset: 'fcp' });
  const r = rows(p);
  const exactRow = r.html.match(/<button\b[^>]*data-command-id="nestSelected"[^>]*>[\s\S]*?<\/button>/)?.[0];
  expect(exactRow).toContain('Nest selected into sequence');
  expect(exactRow).not.toContain('Alt+G');
  const before = snapshot();
  if (origin === 'active Nest button') p.doc.activeElement = p.nest;
  if (origin === 'primary click') r.click(); else r.enter();
  expect(ui.getState().commandPaletteOpen).toBe(false);
  expect(r.frames).toHaveLength(1);
  expect(snapshot()).toEqual(before);
  p.detach();
  r.frames[0](12);
  const c = controller();
  expect(c.getHistorySnapshot()).toEqual([{ kind: 'local', name: 'replaceProject', id: expect.any(Number) }]);
  const authored = snapshot();
  r.frames[0](13); // stale/replayed scheduled callback cannot nest twice
  expect(snapshot()).toEqual(authored);
});

it('the highlighted Nest row cannot hijack Enter on another actually focused command', () => {
  const p = paletteFixture();
  const r = rows(p);
  const exactRow = r.html.match(/<button\b[^>]*data-command-id="nestSelected"[^>]*>[\s\S]*?<\/button>/)?.[0];
  expect(exactRow).toContain('Alt+G');
  p.doc.activeElement = p.other;
  const before = snapshot();
  r.enter();
  expect(ui.getState().commandPaletteOpen).toBe(true);
  expect(r.frames).toHaveLength(0);
  expect(snapshot()).toEqual(before);
  p.doc.activeElement = p.search;
  r.enter();
  expect(r.frames).toHaveLength(1);
});

describe('palette owner and ordered close', () => {
  it('accepts only the same live search ref or active Nest button', () => {
    const p = paletteFixture();
    const anotherInput = p.doc.node('input', p.palette);
    const foreign = p.doc.node('input');
    for (const supplied of [null, anotherInput.asHtml() as HTMLInputElement]) {
      expect(capture(p.enter(), p.nest.asHtml(), supplied)).toBeNull();
    }
    p.doc.activeElement = anotherInput;
    expect(capture(p.enter(), p.nest.asHtml(), p.input)).toBeNull();
    p.doc.activeElement = foreign;
    expect(capture(p.enter(), p.nest.asHtml(), foreign.asHtml() as HTMLInputElement)).toBeNull();
    p.doc.activeElement = p.search;
    p.search.attrs.set('aria-disabled', 'true');
    expect(capture(p.enter(), p.nest.asHtml(), p.input)).toBeNull();
    p.search.attrs.delete('aria-disabled');
    p.search.style.display = 'none';
    expect(capture(p.enter(), p.nest.asHtml(), p.input)).toBeNull();
    p.search.style.display = 'block';
    expect(capture(key(p.other, { key: 'Enter', altKey: false }), p.nest.asHtml(), p.input)).toBeNull();
    expect(capture(key(p.search, { key: 'Enter', altKey: false, repeat: true }), p.nest.asHtml(), p.input)).toBeNull();
    expect(capture(key(p.search, { key: 'Enter' }), p.nest.asHtml(), p.input)).toBeNull();
    expect(capture(p.click(p.other), p.nest.asHtml(), p.input)).toBeNull();
    expect(capture(p.enter(), p.other.asHtml(), p.input)).toBeNull();
    expect(capture(p.enter(), p.nest.asHtml(), p.input)).not.toBeNull();
  });

  it('retires a failed-close token without wedging the next explicit activation or revoking its confirmed close', () => {
    const p = paletteFixture();
    const first = capture(p.enter(), p.nest.asHtml(), p.input)!;
    expect(first).toBeTruthy();
    expect(capture(p.enter(), p.nest.asHtml(), p.input)).toBeNull();
    expect(confirmClose(first)).toBe(false); // still open: retry from this row must remain possible
    const next = capture(p.enter(), p.nest.asHtml(), p.input)!;
    expect(next).toBeTruthy();
    expect(confirmClose(first)).toBe(false);
    expect(commitNestShortcut(first)).toBe(false);
    ui.getState().closeCommandPalette();
    expect(confirmClose(next)).toBe(true);
    expect(confirmClose(next)).toBe(false);
    p.detach();
    expect(commitNestShortcut(next)).toBe(true);
    expect(commitNestShortcut(next)).toBe(false);
  });

  it.each([
    ['reopened and closed again', (p: P) => { p.detach(); ui.getState().openCommandPalette(); ui.getState().closeCommandPalette(); }],
    ['still attached', (p: P) => { p.doc.activeElement = p.doc.body; }],
    ['new foreign focus', (p: P) => { p.detach(); p.doc.activeElement = p.grid; }],
    ['competing popup', (p: P) => { p.detach(); p.doc.node('div', p.doc.body, { role: 'dialog' }); }],
    ['replaced timeline', (p: P) => { p.detach(); p.section.parentElement = null; p.doc.node('section', p.doc.body, { 'data-tour-anchor': 'timeline' }); }],
    ['changed selection', (p: P) => { p.detach(); timelineStore.getState().selectClip('keep'); }],
    ['new project', (p: P) => { p.detach(); timelineStore.getState().loadProject(structuredClone(controller().getProject())); }],
    ['new preset', (p: P) => { p.detach(); ui.setState({ shortcutPreset: 'fcp' }); }],
  ] as const)('refuses the actual scheduled command after %s without rolling anything back', (_name, change) => {
    const p = paletteFixture();
    const r = rows(p);
    r.enter();
    expect(r.frames).toHaveLength(1);
    change(p);
    const current = snapshot();
    r.frames[0](10);
    expect(snapshot()).toEqual(current);
    expect(controller().getProject()).toBe(current.project);
  });
});
