/** Deterministic, in-memory model and DOM seam. No renderer, trusted input, OS, or I/O. */
import { useMediaPanelStore } from '../store/media-panel';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import { useUiStore } from '../store/ui';
import { createEmptyProject, type Clip } from '../../shared/types/project';

export const timelineStore = useTimelineStore;
export const shell: typeof useProjectStore = useProjectStore;
export const ui: typeof useUiStore = useUiStore;
export const media = useMediaPanelStore;
export const controller = () => timelineStore.getState().controller;

function title(id: string, startFrame: number): Clip {
  return {
    id, type: 'title', text: id, assetId: '', trackId: 'v1',
    startFrame, durationFrames: 40, inPoint: 0, outPoint: 40,
    x: 0, y: 0, width: 200, height: 64, rotation: 0, scaleX: 1, scaleY: 1,
    anchorX: 0, anchorY: 0, opacity: 1, volume: 1, muted: false, fadeInFrames: 3,
  };
}

export function seedNest() {
  const project = createEmptyProject('Shortcut fixture');
  project.updatedAt = '2024-01-01T00:00:00.000Z';
  project.timeline.tracks[0].visible = false;
  project.timeline.clips = [title('a', 30), title('b', 100), title('keep', 200)];
  project.timeline.clips[0].opacityTrack = [{ frame: 31, value: 0.25 }, { frame: 62, value: 0.75 }];
  project.timeline.markers = [{ id: 'm', name: 'Keep', startFrame: 12, durationFrames: 0, comment: '', status: 'open', color: '#007AFF' }];
  shell.setState({ ...shell.getInitialState(), name: project.name, isLoaded: true });
  ui.setState(ui.getInitialState());
  media.setState(media.getInitialState());
  timelineStore.setState(timelineStore.getInitialState());
  timelineStore.getState().loadProject(project);
  timelineStore.getState().selectClip('a');
  timelineStore.getState().selectClip('b', true);
}

export function snapshot() {
  const c = controller();
  return {
    project: c.getProject(), bytes: JSON.stringify(c.getProject()), epoch: c.getHistoryEpoch(),
    revision: c.getHistoryRevision(), writes: c.getUnhistoryedWrites(), undo: c.getHistorySnapshot(),
    redo: c.getHistoryRedoSnapshot(), selection: timelineStore.getState().selectedClipIds,
    ids: [...timelineStore.getState().selectedClipIds], dirty: shell.getState().hasUnsavedChanges,
  };
}

// The authority accepts DOM nodes from the owning document's realm. Model only
// the selectors and rendered rectangles used here; native focus is checked separately.
export class ElementSeam {
  readonly nodeType = 1;
  readonly children: ElementSeam[] = [];
  readonly attrs = new Map<string, string>();
  style = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', userSelect: '' };
  rect = { left: 0, top: 0, right: 240, bottom: 120, width: 240, height: 120 };
  isContentEditable = false;
  constructor(readonly ownerDocument: DocumentSeam, readonly tagName: string, public parentElement: ElementSeam | null) {
    parentElement?.children.push(this);
  }
  get isConnected(): boolean { return this.ownerDocument.documentElement.contains(this); }
  getBoundingClientRect() { return this.rect; }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  contains(node: ElementSeam | null): boolean {
    for (let p = node; p; p = p.parentElement) if (p === this) return true;
    return false;
  }
  matches(s: string) {
    if (s === '[data-command-palette][role="dialog"]') return this.attrs.has('data-command-palette') && this.attrs.get('role') === 'dialog';
    if (s === '[contenteditable]:not([contenteditable="false"])') return this.isContentEditable;
    if (s === ':disabled') return this.attrs.has('disabled');
    if (s === 'dialog[open]') return this.tagName === 'DIALOG' && this.attrs.has('open');
    if (s.startsWith('[aria-haspopup]')) return this.attrs.has('aria-haspopup') && this.attrs.get('aria-haspopup') !== 'false' && this.attrs.get('aria-expanded') === 'true';
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(s);
    return attr ? this.attrs.has(attr[1]) && (attr[2] === undefined || this.attrs.get(attr[1]) === attr[2]) : this.tagName === s.toUpperCase();
  }
  closest(selectors: string): ElementSeam | null {
    for (let p: ElementSeam | null = this; p; p = p.parentElement) if (selectors.split(',').some(s => p!.matches(s))) return p;
    return null;
  }
  walk(): ElementSeam[] { return this.children.filter(c => c.parentElement === this).flatMap(c => [c, ...c.walk()]); }
  querySelectorAll(selectors: string) {
    return this.walk().filter(n => selectors === '[data-clip-id] input'
      ? n.tagName === 'INPUT' && !!n.closest('[data-clip-id]')
      : selectors.split(',').some(s => n.matches(s)));
  }
  asHtml(): HTMLElement { return this as unknown as HTMLElement; }
}
export class DocumentSeam {
  defaultView = { HTMLElement: ElementSeam, innerWidth: 1200, innerHeight: 800, getComputedStyle: (n: ElementSeam) => n.style };
  documentElement = new ElementSeam(this, 'HTML', null);
  body = new ElementSeam(this, 'BODY', this.documentElement);
  activeElement = this.body;
  focused = true;
  hasFocus() { return this.focused; }
  querySelectorAll(selectors: string) { return this.documentElement.querySelectorAll(selectors); }
  node(tag: string, parent = this.body, attrs: Record<string, string> = {}) {
    const node = new ElementSeam(this, tag.toUpperCase(), parent);
    for (const [key, value] of Object.entries(attrs)) node.attrs.set(key, value);
    return node;
  }
}

export function workspace() {
  const doc = new DocumentSeam();
  const section = doc.node('section', doc.body, { 'data-tour-anchor': 'timeline' });
  const lane = doc.node('div', section);
  const grid = doc.node('div', doc.body, { role: 'listbox' });
  return { doc, section, lane, grid };
}
export function key(target: ElementSeam, props: Record<string, unknown> = {}): KeyboardEvent {
  return { target, type: 'keydown', key: 'g', altKey: true, isTrusted: true, cancelable: true,
    defaultPrevented: false, isComposing: false, repeat: false, getModifierState: () => false, ...props } as unknown as KeyboardEvent;
}
export function paletteFixture(w = workspace()) {
  const { doc } = w;
  const palette = doc.node('div', doc.body, { 'data-command-palette': '', role: 'dialog' });
  const nest = doc.node('button', palette, { 'data-command-id': 'nestSelected' });
  const label = doc.node('span', nest);
  const other = doc.node('button', palette);
  const search = doc.node('input', palette);
  doc.activeElement = search;
  ui.getState().openCommandPalette();
  return { ...w, palette, nest, label, other, search,
    input: search.asHtml() as HTMLInputElement,
    enter: () => key(doc.activeElement, { key: 'Enter', altKey: false }),
    click: (target = label) => ({ type: 'click', isTrusted: true, button: 0, target } as unknown as MouseEvent),
    detach: () => { palette.parentElement = null; doc.activeElement = doc.body; },
  };
}
