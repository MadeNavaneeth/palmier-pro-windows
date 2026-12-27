import { create } from 'zustand';
import type { EditorController } from '../../shared/editor/controller';
import type { MediaAsset, Project } from '../../shared/types/project';
import { useTimelineStore } from '../store/timeline';
import { useMediaPanelStore } from '../store/media-panel';
import { sourcePlacementDocumentKey, sourcePlacementIdentity } from './source-placement';

export interface SourcePreviewTab {
  /** Unique for the lifetime of the renderer, even if a closed asset reopens. */
  serial: number;
  assetId: string;
  sourceKey: string;
  seconds: number;
}

export interface SourcePreviewState {
  controller: EditorController | null;
  documentKey: string | null;
  tabs: readonly SourcePreviewTab[];
  activeSerial: number | null; // null is the permanent Timeline tab.
  recent: readonly (number | null)[];
  nextSerial: number;
}

export function emptySourcePreviewState(): SourcePreviewState {
  return { controller: null, documentKey: null, tabs: [], activeSerial: null, recent: [null], nextSerial: 1 };
}

export function sourceVideoAsset(project: Project, id: string): MediaAsset | undefined {
  const matches = project.media.filter((asset) => asset.id === id);
  return matches.length === 1 && matches[0]?.type === 'video' ? matches[0] : undefined;
}

function activate(state: SourcePreviewState, serial: number | null): SourcePreviewState {
  if (state.activeSerial === serial) return state;
  return { ...state, activeSerial: serial, recent: [...state.recent.filter((id) => id !== serial), serial] };
}

/** Derive the safe view before rendering; no effect-delayed old-file playback. */
export function reconcileSourcePreview(
  state: SourcePreviewState, controller: EditorController, project: Project, epoch: number,
): SourcePreviewState {
  const documentKey = sourcePlacementDocumentKey(project, epoch);
  if (state.controller !== controller || state.documentKey !== documentKey) {
    return { ...emptySourcePreviewState(), controller, documentKey, nextSerial: state.nextSerial };
  }
  if (state.tabs.length === 0) return state;
  const media = new Map<string, MediaAsset | null>();
  for (const asset of project.media) media.set(asset.id, media.has(asset.id) ? null : asset);
  const tabs = state.tabs.filter((tab) => {
    const asset = media.get(tab.assetId);
    return asset?.type === 'video' && sourcePlacementIdentity(project, asset, epoch) === tab.sourceKey;
  });
  if (tabs.length === state.tabs.length) return state;
  const valid = new Set(tabs.map((tab) => tab.serial));
  const recent = state.recent.filter((id) => id === null || valid.has(id));
  const activeSerial = state.activeSerial === null || valid.has(state.activeSerial)
    ? state.activeSerial : recent.at(-1) ?? null;
  return { ...state, tabs, recent, activeSerial };
}

export function activeSourcePreviewTab(state: SourcePreviewState): SourcePreviewTab | undefined {
  return state.tabs.find((tab) => tab.serial === state.activeSerial);
}

export function openSourcePreview(
  state: SourcePreviewState, controller: EditorController, project: Project, epoch: number,
  assetId: string, seconds = 0,
): SourcePreviewState {
  const safe = reconcileSourcePreview(state, controller, project, epoch);
  const asset = sourceVideoAsset(project, assetId);
  const sourceKey = sourcePlacementIdentity(project, asset, epoch);
  if (!sourceKey) return safe;
  const existing = safe.tabs.find((tab) => tab.sourceKey === sourceKey);
  if (existing) return activate(safe, existing.serial);
  const tab = { serial: safe.nextSerial, assetId, sourceKey, seconds: Number.isFinite(seconds) ? Math.max(0, seconds) : 0 };
  return activate({ ...safe, tabs: [...safe.tabs, tab], nextSerial: safe.nextSerial + 1 }, tab.serial);
}

export function selectSourcePreview(state: SourcePreviewState, serial: number | null): SourcePreviewState {
  return serial === null || state.tabs.some((tab) => tab.serial === serial) ? activate(state, serial) : state;
}

export function closeSourcePreview(state: SourcePreviewState, serial: number): SourcePreviewState {
  if (!state.tabs.some((tab) => tab.serial === serial)) return state;
  const tabs = state.tabs.filter((tab) => tab.serial !== serial);
  const recent = state.recent.filter((id) => id !== serial);
  const activeSerial = state.activeSerial === serial ? recent.at(-1) ?? null : state.activeSerial;
  return { ...state, tabs, recent, activeSerial };
}

export function rememberSourcePreviewTime(
  state: SourcePreviewState, serial: number, seconds: number,
): SourcePreviewState {
  if (!Number.isFinite(seconds) || seconds < 0) return state;
  const tab = state.tabs.find((item) => item.serial === serial);
  if (!tab || tab.seconds === seconds) return state;
  return { ...state, tabs: state.tabs.map((item) => item.serial === serial ? { ...item, seconds } : item) };
}

/** Window-local view state, never part of the project or history. */
export const useSourcePreviewStore = create<SourcePreviewState>(() => emptySourcePreviewState());

function liveSourcePreview(): SourcePreviewState {
  const controller = useTimelineStore.getState().controller;
  return reconcileSourcePreview(
    useSourcePreviewStore.getState(), controller, controller.getProject(), controller.getHistoryEpoch(),
  );
}

function commitSourcePreview(state: SourcePreviewState, syncSelection: boolean): void {
  const previous = useSourcePreviewStore.getState();
  if (state !== previous) useSourcePreviewStore.setState(state, true);
  const active = activeSourcePreviewTab(state);
  if (active && syncSelection) {
    // View selection only: clip/marker Inspector must not obscure the source.
    useTimelineStore.setState({
      isPlaying: false, selectedClipIds: new Set(), selectedGap: null, selectedMarkerIds: new Set(),
    });
    useMediaPanelStore.getState().adoptSelectionIds([active.assetId]);
  }
}

/** Open only the actually selected, still-identical video, not a stale render. */
export function openLiveSourcePreview(
  expectedController: EditorController, expectedSourceKey: string, assetId: string, seconds: number,
): boolean {
  const controller = useTimelineStore.getState().controller;
  const project = controller.getProject();
  const epoch = controller.getHistoryEpoch();
  const selected = useMediaPanelStore.getState().selection.selectedIds;
  if (controller !== expectedController || selected.length !== 1 || selected[0] !== assetId
    || sourcePlacementIdentity(project, sourceVideoAsset(project, assetId), epoch) !== expectedSourceKey) return false;
  const next = openSourcePreview(useSourcePreviewStore.getState(), controller, project, epoch, assetId, seconds);
  commitSourcePreview(next, true);
  return true;
}

export function selectLiveSourcePreview(serial: number | null): void {
  const state = liveSourcePreview();
  const next = selectSourcePreview(state, serial);
  // A stale tab click may reconcile removal, but never targets another tab.
  commitSourcePreview(next, serial !== null && next.activeSerial === serial);
}

export function closeLiveSourcePreview(serial: number): void {
  const state = liveSourcePreview();
  const next = closeSourcePreview(state, serial);
  commitSourcePreview(next, next.activeSerial !== state.activeSerial);
}

/** Call after a committed editor snapshot changes; derived view already hid
 * removed/stale sources. Reconciliation never mutates the editor document. */
export function reconcileLiveSourcePreview(): void {
  const previous = useSourcePreviewStore.getState();
  const next = liveSourcePreview();
  commitSourcePreview(next, next.activeSerial !== previous.activeSerial);
}

export function rememberLiveSourcePreviewTime(
  serial: number, seconds: number, element: HTMLVideoElement,
): void {
  // Tab serial identifies the durable view entry; the element identifies
  // this particular mounted visit. A retired same-tab element cannot write
  // its late clock over the newly mounted visit.
  if (nativeTransport?.serial !== serial || nativeTransport.element !== element) return;
  const previous = useSourcePreviewStore.getState();
  const state = liveSourcePreview();
  // Let the editor-snapshot reconciliation own invalidation and fallback
  // selection; a late old-media event must never perform that transition.
  if (state !== previous) return;
  const next = rememberSourcePreviewTime(state, serial, seconds);
  if (next !== state) useSourcePreviewStore.setState(next, true);
}

/** One current central video element, not a persisted path or IPC capability. */
let nativeTransport: { controller: EditorController; serial: number; element: HTMLVideoElement } | null = null;

export function registerSourcePreviewTransport(
  controller: EditorController, serial: number, element: HTMLVideoElement,
): () => void {
  const state = liveSourcePreview();
  if (state.controller !== controller || state.activeSerial !== serial) {
    element.pause();
    return () => element.pause();
  }
  const registration = { controller, serial, element };
  if (nativeTransport && nativeTransport.element !== element) {
    const previous = nativeTransport;
    if (previous.element.readyState >= 1) {
      rememberLiveSourcePreviewTime(previous.serial, previous.element.currentTime, previous.element);
    }
    previous.element.pause();
  }
  nativeTransport = registration;
  return () => {
    if (nativeTransport === registration) {
      if (element.readyState >= 1) rememberLiveSourcePreviewTime(serial, element.currentTime, element);
      nativeTransport = null;
    }
    element.pause();
  };
}

/** Marks sample exact native currentTime (not the last timeupdate). */
export function readLiveSourcePreviewTime(expectedController: EditorController, sourceKey: string): number | undefined {
  const state = liveSourcePreview();
  const active = activeSourcePreviewTab(state);
  const native = nativeTransport;
  if (state.controller !== expectedController || active?.sourceKey !== sourceKey
    || native?.controller !== expectedController || native.serial !== active.serial
    || !native.element.isConnected || native.element.readyState < 1) return undefined;
  const seconds = native.element.currentTime;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/** Same native local-file playback used by the media strip. */
export function sourcePreviewFileUrl(path: string): string {
  return encodeURI('file:///' + path.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F');
}
