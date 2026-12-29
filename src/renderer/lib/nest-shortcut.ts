/** Local, root-only authoring authority for the new Nest shortcut and its palette row. */
import type { EditorController } from '../../shared/editor/controller';
import { validateCompoundGraph } from '../../shared/editor/compound';
import type { Clip, Project, Timeline, Track } from '../../shared/types/project';
import { MAX_FRAME } from '../../shared/utils/safe-number';
import { useMediaPanelStore } from '../store/media-panel';
import { useProjectStore } from '../store/project';
import { useTimelineStore } from '../store/timeline';
import { useUiStore } from '../store/ui';

const clipKinds = new Set<Clip['type']>(['video', 'audio', 'image', 'title', 'generated', 'shape', 'compound']);
const timelineSelector = '[data-tour-anchor="timeline"]';
const popupSelector = '[role="menu"],[role="dialog"],[role="alertdialog"],dialog[open],[aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]';
const foreignFocus = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="listbox"],[role="menu"],[role="dialog"],[role="alertdialog"]';

function frame(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_FRAME;
}

function uniqueById<T extends { id: string }>(items: readonly T[]): Map<string, T> | null {
  const result = new Map<string, T>();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || item.id.length === 0 || result.has(item.id)) return null;
    result.set(item.id, item);
  }
  return result;
}

function memberScalars(clip: Clip, track: Track) {
  return Object.freeze([
    clip.id, clip.type, clip.assetId, clip.trackId, clip.linkGroupId, clip.compoundTimelineId,
    clip.startFrame, clip.durationFrames, clip.inPoint, clip.outPoint,
    track.id, track.name, track.type, track.locked, track.visible, track.soloed, track.syncLocked, track.order,
  ]);
}

interface NestMember {
  readonly clip: Clip;
  readonly track: Track;
  readonly scalars: ReturnType<typeof memberScalars>;
}

export interface NestSelection {
  readonly controller: EditorController;
  readonly project: Project;
  readonly root: Timeline;
  readonly selection: ReadonlySet<string>;
  readonly ids: readonly string[];
  readonly members: readonly NestMember[];
  readonly epoch: number;
  readonly revision: number;
  readonly unhistoryedWrites: number;
  readonly name: string;
  readonly filePath: string | null;
  readonly preset: ReturnType<typeof useUiStore.getState>['shortcutPreset'];
}

/** Capture only settled, unambiguous root selection. No command or clipboard operation. */
export function captureNestSelection(): NestSelection | null {
  const state = useTimelineStore.getState();
  const shell = useProjectStore.getState();
  const media = useMediaPanelStore.getState();
  const ui = useUiStore.getState();
  const { controller, project, activeTimelineId, drag, selectedClipIds } = state;
  if (!shell.isLoaded || shell.droppedSync || ui.shortcutHelpOpen || ui.captionPreviewEngaged
    || media.armedSwap || media.selection.selectedIds.length > 0 || selectedClipIds.size === 0
    || state.isPlaying || state.selectedGap || state.selectedMarkerIds.size > 0
    || drag.mode !== 'none' || drag.frameBefore !== undefined || drag.frameAfter !== undefined
    || drag.frameScopeId !== undefined || state.marqueeBaseIds !== null || state.marqueeAnchorIds !== null
    || activeTimelineId !== null || controller.getActiveTimelineId() !== null
    || project !== controller.getProject() || controller.isPreviewFrameActive()) return null;

  // The ambient controller and renderer both fall back to root for a dangling
  // nested scope. Do not let this new entry point use either fallback.
  const root = project?.timeline;
  if (!root || !Array.isArray(root.clips) || !Array.isArray(root.tracks)) return null;
  if (state.timelinePath.length !== 1 || state.timelinePath[0].id !== null
    || controller.getTimelineBreadcrumbs().length !== 1
    || controller.getTimelineInScope(null) !== root || controller.getActiveTimeline() !== root
    || state.getScopeTimeline() !== root || root.inFrame !== undefined || root.outFrame !== undefined) return null;

  const clips = uniqueById(root.clips);
  const tracks = uniqueById(root.tracks);
  if (!clips || !tracks) return null;
  const ids = [...selectedClipIds];
  if (ids.some(id => !clips.has(id))) return null;
  // Match the existing canonical operation's linked expansion exactly.
  const expanded = controller.expandLinkedClipIds(ids, root.clips);
  if (new Set(expanded).size !== expanded.length || ids.some(id => !expanded.includes(id))) return null;
  const members: NestMember[] = [];
  for (const id of expanded) {
    const clip = clips.get(id);
    if (!clip || !clipKinds.has(clip.type)) return null;
    const track = tracks.get(clip.trackId);
    if (!track || track.locked !== false || !['video', 'audio'].includes(track.type)
      || !Number.isSafeInteger(track.order)
      || !frame(clip.startFrame) || !frame(clip.durationFrames) || clip.durationFrames === 0
      || !frame(clip.startFrame + clip.durationFrames) || !frame(clip.inPoint)
      || !frame(clip.outPoint) || clip.outPoint < clip.inPoint) return null;
    if (clip.linkGroupId !== undefined && (typeof clip.linkGroupId !== 'string' || !clip.linkGroupId)) return null;
    if (clip.type === 'compound'
      && (!clip.compoundTimelineId || !Object.prototype.hasOwnProperty.call(project.timelines ?? {}, clip.compoundTimelineId))) return null;
    members.push(Object.freeze({ clip, track, scalars: memberScalars(clip, track) }));
  }
  // Existing root compound graph and nest depth policy stay in the canonical
  // planner. Do not enter it from this new route on an already malformed graph.
  try { if (validateCompoundGraph(project).length > 0) return null; } catch { return null; }

  return Object.freeze({
    controller, project, root, selection: selectedClipIds, ids: Object.freeze(ids), members: Object.freeze(members),
    epoch: controller.getHistoryEpoch(), revision: controller.getHistoryRevision(), unhistoryedWrites: controller.getUnhistoryedWrites(),
    name: shell.name, filePath: shell.filePath, preset: ui.shortcutPreset,
  });
}

/** Recheck before dispatch, including across the palette close/animation frame. */
export function nestSelectionIsCurrent(target: NestSelection): boolean {
  const now = captureNestSelection();
  return !!now && now.controller === target.controller && now.project === target.project
    && now.root === target.root && now.selection === target.selection
    && now.epoch === target.epoch && now.revision === target.revision && now.unhistoryedWrites === target.unhistoryedWrites
    && now.name === target.name && now.filePath === target.filePath && now.preset === target.preset
    && now.ids.length === target.ids.length && now.ids.every((id, i) => id === target.ids[i])
    && now.members.length === target.members.length && now.members.every((member, i) => {
      const before = target.members[i];
      return member.clip === before.clip && member.track === before.track
        && member.scalars.every((value, j) => Object.is(value, before.scalars[j]));
    });
}

export interface NestShortcutAuthority {
  readonly model: NestSelection;
  readonly timeline: HTMLElement;
  readonly document: Document;
  readonly origin: 'keyboard' | 'palette';
  readonly focus: HTMLElement;
  readonly repeated: boolean;
  readonly palette: HTMLElement | null;
}

const issued = new WeakSet<NestShortcutAuthority>();
const pendingPalette = new WeakMap<HTMLElement, NestShortcutAuthority>();
const closedPaletteState = new WeakMap<NestShortcutAuthority, ReturnType<typeof useUiStore.getState>>();

function htmlElement(value: EventTarget | null): HTMLElement | null {
  if (!value || typeof (value as HTMLElement).closest !== 'function' || (value as HTMLElement).nodeType !== 1) return null;
  const node = value as HTMLElement;
  return node.ownerDocument.defaultView && node instanceof node.ownerDocument.defaultView.HTMLElement ? node : null;
}

function rendered(node: HTMLElement): boolean {
  const view = node.ownerDocument.defaultView;
  if (!view || !node.isConnected || node.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
  for (let p: HTMLElement | null = node; p; p = p.parentElement) {
    const style = view.getComputedStyle(p);
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false;
  }
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function visibleInWorkspace(node: HTMLElement): boolean {
  if (!rendered(node)) return false;
  const view = node.ownerDocument.defaultView!;
  const rect = node.getBoundingClientRect();
  let left = Math.max(0, rect.left), right = Math.min(view.innerWidth, rect.right);
  let top = Math.max(0, rect.top), bottom = Math.min(view.innerHeight, rect.bottom);
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const style = view.getComputedStyle(parent);
    const box = parent.getBoundingClientRect();
    if (/^(hidden|clip|scroll|auto)$/.test(style.overflowX)) { left = Math.max(left, box.left); right = Math.min(right, box.right); }
    if (/^(hidden|clip|scroll|auto)$/.test(style.overflowY)) { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
  }
  return left < right && top < bottom;
}

function timelineOwner(doc: Document): HTMLElement | null {
  if (!doc.hasFocus() || !doc.body || doc.body.style.userSelect === 'none') return null;
  const sections = doc.querySelectorAll<HTMLElement>(timelineSelector);
  if (sections.length !== 1) return null;
  const node = sections[0];
  if (node.tagName !== 'SECTION' || !doc.body.contains(node) || !visibleInWorkspace(node)
    || node.closest('[role="dialog"],[role="menu"]')) return null;
  if (Array.from(node.querySelectorAll<HTMLElement>('[data-clip-id] input')).some(rendered)) return null;
  return node;
}

function competingPopup(doc: Document, allowed: HTMLElement | null = null): boolean {
  // A persistent MediaBin role=listbox is not an open popup.
  return Array.from(doc.querySelectorAll<HTMLElement>(popupSelector)).some(node => node !== allowed && rendered(node));
}

function ownsTimelineFocus(doc: Document, timeline: HTMLElement, focus: HTMLElement): boolean {
  if (focus.ownerDocument !== doc || focus !== doc.activeElement || !focus.isConnected) return false;
  if (focus === doc.body || focus === doc.documentElement) return true;
  return timeline.contains(focus) && !focus.isContentEditable && !focus.closest(foreignFocus)
    && !focus.closest(':disabled,[aria-disabled="true"]') && visibleInWorkspace(focus);
}

function token(model: NestSelection, timeline: HTMLElement, focus: HTMLElement, origin: NestShortcutAuthority['origin'], repeated = false, palette: HTMLElement | null = null): NestShortcutAuthority {
  const authority = Object.freeze({ model, timeline, document: timeline.ownerDocument, origin, focus, repeated, palette });
  issued.add(authority);
  return authority;
}

export function captureNestKeyboardAuthority(event: KeyboardEvent): NestShortcutAuthority | null {
  if (!event.isTrusted || event.type !== 'keydown' || !event.cancelable || event.defaultPrevented
    || event.isComposing || event.key.toLowerCase() !== 'g'
    || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.getModifierState('AltGraph')) return null;
  const focus = htmlElement(event.target);
  if (!focus) return null;
  const doc = focus.ownerDocument;
  const timeline = timelineOwner(doc);
  if (!timeline || !ownsTimelineFocus(doc, timeline, focus) || competingPopup(doc)
    || useUiStore.getState().commandPaletteOpen) return null;
  const model = captureNestSelection();
  if (!model || model.preset !== 'default') return null;
  // Eligible repeat events can be claimed by the hook, but cannot author.
  return token(model, timeline, focus, 'keyboard', event.repeat);
}

/** Only a real explicit activation of this exact row may cross the palette RAF. */
export function captureNestPaletteAuthority(event: Event, trigger: HTMLElement, searchInput: HTMLInputElement | null): NestShortcutAuthority | null {
  if (!event.isTrusted || trigger.tagName !== 'BUTTON' || trigger.getAttribute('data-command-id') !== 'nestSelected'
    || trigger.closest(':disabled,[aria-disabled="true"]') || !visibleInWorkspace(trigger)) return null;
  const doc = trigger.ownerDocument;
  const focus = htmlElement(doc.activeElement);
  const target = htmlElement(event.target);
  const palette = trigger.closest<HTMLElement>('[data-command-palette][role="dialog"]');
  const timeline = timelineOwner(doc);
  if (!focus || !target || !palette || !timeline || !useUiStore.getState().commandPaletteOpen
    || !palette.contains(focus) || pendingPalette.has(palette) || competingPopup(doc, palette)) return null;
  const input = event as KeyboardEvent | MouseEvent;
  if (input.ctrlKey || input.metaKey || input.shiftKey || input.altKey) return null;
  if (event.type === 'keydown') {
    const key = event as KeyboardEvent;
    // The highlighted row can differ from the button reached with Tab.
    const fromSearch = focus === searchInput && focus.tagName === 'INPUT'
      && focus.closest('[data-command-palette][role="dialog"]') === palette
      && !focus.closest(':disabled,[aria-disabled="true"]') && visibleInWorkspace(focus);
    if (key.key !== 'Enter' || key.repeat || key.isComposing || target !== focus
      || (focus !== trigger && !fromSearch)) return null;
  } else if (event.type === 'click') {
    const click = event as MouseEvent;
    if (click.button !== 0 || !trigger.contains(target)) return null;
  } else return null;
  const model = captureNestSelection();
  if (!model) return null;
  const authority = token(model, timeline, focus, 'palette', false, palette);
  pendingPalette.set(palette, authority);
  return authority;
}

/** Pin the exact close transition, including a later open/close ABA before RAF. */
export function markNestPaletteClosed(authority: NestShortcutAuthority): boolean {
  const ui = useUiStore.getState();
  if (!issued.has(authority) || !authority.palette || authority.origin !== 'palette'
    || pendingPalette.get(authority.palette) !== authority || closedPaletteState.has(authority)) return false;
  if (ui.commandPaletteOpen) {
    // The synchronous close did not hold. Retire only this unconfirmed token
    // so the still-open palette can accept another deliberate activation.
    pendingPalette.delete(authority.palette);
    issued.delete(authority);
    return false;
  }
  closedPaletteState.set(authority, ui);
  return true;
}

/** Consume one issued authority, then invoke the existing canonical action once. */
export function commitNestShortcut(authority: NestShortcutAuthority | undefined): boolean {
  if (!authority || !issued.delete(authority) || authority.repeated) return false;
  if (authority.palette) {
    if (pendingPalette.get(authority.palette) !== authority) return false;
    pendingPalette.delete(authority.palette);
    const closed = closedPaletteState.get(authority);
    closedPaletteState.delete(authority);
    if (!closed || closed !== useUiStore.getState() || authority.palette.isConnected) return false;
  }
  const doc = authority.document;
  const focus = htmlElement(doc.activeElement);
  if (!focus || timelineOwner(doc) !== authority.timeline || !ownsTimelineFocus(doc, authority.timeline, focus)
    || (authority.origin === 'keyboard' && focus !== authority.focus)
    || competingPopup(doc) || useUiStore.getState().commandPaletteOpen
    || !nestSelectionIsCurrent(authority.model)) return false;
  return useTimelineStore.getState().nestSelected() !== null;
}
