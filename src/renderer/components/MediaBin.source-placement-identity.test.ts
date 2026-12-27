/** Same-fiber client update and real controller placement. No media DOM/playback claim. */
import { expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { SourcePlaceStrip } from './MediaBin';
import { useTimelineStore } from '../store/timeline';
import { useMediaPanelStore } from '../store/media-panel';
import { useUiStore } from '../store/ui';
import { createEmptyProject } from '../../shared/types/project';
import {
  activeSourcePreviewTab, emptySourcePreviewState, openSourcePreview, selectLiveSourcePreview, useSourcePreviewStore,
} from '../lib/source-preview';

interface Props {
  children?: React.ReactNode;
  value?: string;
  disabled?: boolean;
  'aria-label'?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onClick?: () => void;
}
type Element = React.ReactElement<Props>;

function elements(node: React.ReactNode, predicate: (element: Element) => boolean): Element[] {
  if (Array.isArray(node)) {
    return node.flatMap((child) => elements(child as React.ReactNode, predicate));
  }
  if (!React.isValidElement<Props>(node)) return [];
  return [...(predicate(node) ? [node] : []), ...elements(node.props.children, predicate)];
}

async function withStrip(run: (strip: ReturnType<typeof mountStrip>) => void, centralPreviewAvailable = true): Promise<void> {
  const strip = mountStrip(centralPreviewAvailable);
  try {
    run(strip);
  } finally {
    await strip.dispose();
  }
}

function mountStrip(centralPreviewAvailable: boolean) {
  const controller = useTimelineStore.getState().controller;
  const beforeProject = controller.getProject();
  const beforeSelection = useMediaPanelStore.getState().selection;
  const beforeNotice = useMediaPanelStore.getState().notice;
  const beforeLocale = useUiStore.getState().languagePreference;
  const beforeSourcePreview = useSourcePreviewStore.getState();
  useSourcePreviewStore.setState(emptySourcePreviewState(), true);
  const doc = {
    nodeType: 9, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    activeElement: null, body: {}, documentElement: {}, defaultView: null as unknown,
  };
  const win = { document: doc, HTMLIFrameElement: class {} };
  doc.defaultView = win;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const container = {
    nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as HTMLElement;
  const errors: string[] = [];
  const root = createRoot(container, { onUncaughtError: (err) => { errors.push(String(err)); } });

  const project = createEmptyProject('Source placement');
  project.settings.fps = 30;
  project.media = ([['A', 'video'], ['B', 'video'], ['C', 'audio']] as const).map(([id, type], i) => ({
    id, type, path: 'C:/fixture/' + id + '.webm', filename: id, duration: 300,
    fileSize: i + 1, addedAt: '2026-12-27T00:00:00Z',
  }));
  useTimelineStore.getState().loadProject(project);
  useUiStore.setState({ languagePreference: 'en' });
  useMediaPanelStore.getState().adoptSelectionIds(['A']);
  useMediaPanelStore.getState().setNotice(null);

  let tree: React.ReactNode = null;
  function Harness() {
    tree = SourcePlaceStrip({ centralPreviewAvailable });
    return null;
  }
  function render(action?: () => void) {
    flushSync(() => { action?.(); root.render(React.createElement(Harness)); });
    expect(errors).toEqual([]);
  }
  function inputs() { return elements(tree, (e) => e.type === 'input'); }
  function select(id: string) { render(() => useMediaPanelStore.getState().adoptSelectionIds([id])); }
  function marks(inSec: string, outSec: string) {
    render(() => {
      const [input, output] = inputs();
      input!.props.onChange!({ target: { value: inSec } });
      output!.props.onChange!({ target: { value: outSec } });
    });
  }
  function values() { return inputs().map((e) => e.props.value); }
  function track() { return elements(tree, (e) => e.type === 'select' && e.props['aria-label'] === 'Target track')[0]!; }
  function placementMode() { return elements(tree, (e) => e.type === 'select' && e.props['aria-label'] === 'Placement mode')[0]!; }
  function options() { return elements(track(), (e) => e.type === 'option').map((e) => e.props.value); }
  function button() { return elements(tree, (e) => e.type === 'button' && e.props.children === 'Place at playhead')[0]!; }
  function place() { render(() => button().props.onClick!()); }
  function notice() { return useMediaPanelStore.getState().notice; }
  function videoKey() { return elements(tree, (e) => e.type === 'video')[0]?.key; }
  function previewButton(label: string) {
    return elements(tree, (e) => e.type === 'button' && e.props.children === label)[0]!;
  }
  render();

  return {
    controller, render, select, marks, values, track, placementMode, options, button, place, notice, videoKey, previewButton,
    dispose: async () => {
      flushSync(() => root.unmount());
      useTimelineStore.getState().loadProject(beforeProject);
      useMediaPanelStore.setState({ selection: beforeSelection, notice: beforeNotice });
      useUiStore.setState({ languagePreference: beforeLocale });
      useSourcePreviewStore.setState(beforeSourcePreview, true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      vi.unstubAllGlobals();
    },
  };
}

it('does not apply A source marks to B; unmarked placement stays full source', () => withStrip((strip) => {
  strip.marks('2', '3');
  expect(strip.values()).toEqual(['2', '3']);
  const oldVideo = strip.videoKey();
  strip.select('B');
  expect(strip.values()).toEqual(['0', '']);
  expect(strip.videoKey()).not.toBe(oldVideo);
  strip.place();
  const placed = strip.controller.getClips().find((c) => c.assetId === 'B')!;
  expect([placed.inPoint, placed.outPoint, placed.durationFrames]).toEqual([0, 300, 300]);
}));

it('appends marked video and audio at each track tail and resets unmarked append to the full source', () => withStrip((strip) => {
  strip.render(() => {
    strip.controller.addClip({ assetId:'B', trackId:'v1', startFrame:80, durationFrames:20 });
    strip.controller.addClip({ assetId:'C', trackId:'a1', startFrame:50, durationFrames:10 });
  });
  strip.marks('2','3');
  strip.render(() => strip.placementMode().props.onChange!({ target:{ value:'append' } }));
  strip.place();
  const video=strip.controller.getClips().find(c=>c.assetId==='A')!;
  expect([video.trackId,video.startFrame,video.inPoint,video.outPoint,video.durationFrames])
    .toEqual(['v1',100,60,90,30]);
  strip.select('C');
  expect(strip.values()).toEqual(['0','']);
  strip.marks('1.5','2.5');
  strip.place();
  const audio=strip.controller.getClips().find(c=>c.assetId==='C'&&c.startFrame===60)!;
  expect([audio.trackId,audio.startFrame,audio.inPoint,audio.outPoint,audio.durationFrames])
    .toEqual(['a1',60,45,75,30]);
  strip.select('B');
  expect(strip.values()).toEqual(['0','']);
  strip.place();
  const full=strip.controller.getClips().find(c=>c.assetId==='B'&&c.startFrame===130)!;
  expect([full.trackId,full.startFrame,full.inPoint,full.outPoint,full.durationFrames])
    .toEqual(['v1',130,0,300,300]);
}));

it('refuses invalid marks without overwriting or adding history, then places a valid one-sided range', () => withStrip((strip) => {
  const before = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  for (const [start, end] of [['3', '2'], ['1junk', '3'], ['9.99', '']]) {
    strip.marks(start, end);
    strip.place();
    expect(strip.controller.getProject()).toBe(before);
    expect(strip.controller.getHistoryRevision()).toBe(revision);
    expect(strip.notice()).toContain('valid source In and Out');
  }
  strip.marks('2', '');
  strip.place();
  const placed = strip.controller.getClips().find((c) => c.assetId === 'A')!;
  expect([placed.inPoint, placed.outPoint, placed.durationFrames]).toEqual([60, 300, 240]);
  expect(strip.controller.getHistoryRevision()).toBe(revision + 1);
  expect(strip.notice()).toBeNull();
}));

it('resets marks after same-id relink or new document, and refuses old rendered placement handlers', () => withStrip((strip) => {
  strip.marks('1', '2');
  const stalePlace = strip.button().props.onClick!;
  const oldVideo = strip.videoKey();
  strip.render(() => {
    const p = strip.controller.getProject();
    strip.controller.setProjectSilent({
      ...p, media: p.media.map((m) => m.id === 'A' ? { ...m, path: 'C:/replacement/A.webm' } : m),
    });
    // Call before even updating the store snapshot: the live controller,
    // not the previous UI snapshot, must refuse the now-relinked asset.
    stalePlace();
    useTimelineStore.getState().syncFromController();
  });
  expect(strip.notice()).toContain('source or timeline changed');
  expect(strip.controller.getClips()).toHaveLength(0);
  expect(strip.values()).toEqual(['0', '']);
  expect(strip.videoKey()).not.toBe(oldVideo);
  const before = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  strip.render(stalePlace);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.controller.getHistoryRevision()).toBe(revision);
  expect(strip.notice()).toContain('source or placement settings changed');
  strip.marks('1', '2');
  const epoch = strip.controller.getHistoryEpoch();
  strip.render(() => useTimelineStore.getState().loadProject(strip.controller.getProject()));
  expect(strip.controller.getHistoryEpoch()).toBeGreaterThan(epoch);
  expect(strip.values()).toEqual(['0', '']);
}));

it('defaults audio to an unlocked audio track and refuses a previously rendered locked target', () => withStrip((strip) => {
  strip.select('C');
  expect(strip.options()).toEqual(['a1']);
  expect(strip.track().props.value).toBe('a1');
  const stalePlace = strip.button().props.onClick!;
  strip.render(() => { strip.controller.setTrackLocked('a1', true); });
  expect(strip.options()).toEqual([]);
  expect(strip.button().props.disabled).toBe(true);
  const before = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  strip.render(stalePlace);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.controller.getHistoryRevision()).toBe(revision);
  expect(strip.notice()).toContain('source or placement settings changed');
}));

it('uses the unlocked active nested target and its cursor, not root tracks or a stale root action', () => withStrip((strip) => {
  const id = strip.controller.addClip({ assetId: 'A', trackId: 'v1', startFrame: 0, durationFrames: 60 });
  const nest = strip.controller.nestClips([id]);
  strip.render();
  strip.select('B');
  const oldRootPlace = strip.button().props.onClick!;
  let childTrack = '';
  strip.render(() => {
    expect(useTimelineStore.getState().openCompoundClip(nest.compoundClipId)).toBe(true);
    childTrack = strip.controller.addTrack('video', 'Nested target');
    for (const track of strip.controller.getActiveTimeline().tracks) {
      if (track.type === 'video' && track.id !== childTrack) strip.controller.setTrackLocked(track.id, true);
    }
    useTimelineStore.getState().setPlayhead(17);
    useTimelineStore.getState().setPlayhead(80, null);
  });
  expect(strip.options()).toEqual([childTrack]);
  expect(strip.track().props.value).toBe(childTrack);
  expect(strip.controller.getProject().timeline.tracks.some((t) => t.id === childTrack)).toBe(false);
  const before = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  strip.render(oldRootPlace);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.controller.getHistoryRevision()).toBe(revision);
  strip.marks('', '3');
  strip.place();
  const placed = strip.controller.getClips().find((c) => c.assetId === 'B')!;
  expect([placed.trackId, placed.startFrame, placed.inPoint, placed.outPoint]).toEqual([childTrack, 17, 0, 90]);
  expect(strip.controller.getProject().timeline.playheadFrame).toBe(80);
  expect(strip.controller.getProject().timeline.clips).toEqual(before.timeline.clips);
  expect(strip.controller.getHistoryRevision()).toBe(revision + 1);
}));


it('refuses stale same-source placement callbacks after changing the marks or compatible target', () => withStrip((strip) => {
  strip.marks('1', '2');
  const oldMarks = strip.button().props.onClick!;
  strip.marks('3', '4');
  const before = strip.controller.getProject();
  strip.render(oldMarks);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.notice()).toContain('source or placement settings changed');

  let second = '';
  strip.render(() => { second = strip.controller.addTrack('video', 'Second'); });
  const oldTarget = strip.button().props.onClick!;
  strip.render(() => strip.track().props.onChange!({ target: { value: second } }));
  const beforeTarget = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  strip.render(oldTarget);
  expect(strip.controller.getProject()).toBe(beforeTarget);
  expect(strip.controller.getHistoryRevision()).toBe(revision);
  strip.place();
  const placed = strip.controller.getClips().find((c) => c.assetId === 'A')!;
  expect([placed.trackId, placed.inPoint, placed.outPoint]).toEqual([second, 90, 120]);
}));

it('opens the selected video in the central tab and releases the inline player without losing manual marks', () => withStrip((strip) => {
  strip.marks('1', '2');
  expect(strip.videoKey()).toBeTruthy();
  const before = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  strip.render(() => strip.previewButton('Open in Preview').props.onClick!());
  const openedA = activeSourcePreviewTab(useSourcePreviewStore.getState())!;
  expect(openedA.assetId).toBe('A');
  expect(strip.videoKey()).toBeUndefined();
  expect(strip.values()).toEqual(['1', '2']);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.controller.getHistoryRevision()).toBe(revision);

  strip.select('B');
  expect(strip.videoKey()).toBeUndefined();
  expect(strip.values()).toEqual(['0', '']);
  expect(strip.previewButton('Set In here').props.disabled).toBe(true);
  expect(strip.previewButton('Set Out here').props.disabled).toBe(true);
  strip.marks('2', '3');
  strip.render(() => strip.previewButton('Open in Preview').props.onClick!());
  expect(activeSourcePreviewTab(useSourcePreviewStore.getState())?.assetId).toBe('B');
  expect(strip.values()).toEqual(['2', '3']);
  expect(useSourcePreviewStore.getState().tabs).toHaveLength(2);
  strip.render(() => strip.previewButton('Open in Preview').props.onClick!());
  expect(useSourcePreviewStore.getState().tabs).toHaveLength(2);
  strip.render(() => selectLiveSourcePreview(null));
  expect(strip.videoKey()).toBeTruthy();
  expect(strip.values()).toEqual(['2', '3']);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.controller.getHistoryRevision()).toBe(revision);
}));

it('retains the detached inline monitor and never offers an unavailable central tab', () => withStrip((strip) => {
  expect(strip.previewButton('Open in Preview')).toBeUndefined();
  const initialVideo = strip.videoKey();
  expect(initialVideo).toBeTruthy();
  expect(strip.previewButton('Set In here').props.disabled).toBe(false);
  expect(strip.previewButton('Set Out here').props.disabled).toBe(false);
  strip.marks('1', '2');

  // Even if a window-local tab state were left behind, it may not steal
  // the only native transport from a renderer without central Preview.
  const before = strip.controller.getProject();
  const revision = strip.controller.getHistoryRevision();
  strip.render(() => {
    useSourcePreviewStore.setState(openSourcePreview(useSourcePreviewStore.getState(),
      strip.controller, before, strip.controller.getHistoryEpoch(), 'A'), true);
  });
  expect(activeSourcePreviewTab(useSourcePreviewStore.getState())?.assetId).toBe('A');
  expect(strip.videoKey()).toBe(initialVideo);
  expect(strip.values()).toEqual(['1', '2']);
  expect(strip.previewButton('Set In here').props.disabled).toBe(false);
  expect(strip.previewButton('Set Out here').props.disabled).toBe(false);

  strip.select('B');
  expect(strip.videoKey()).toBeTruthy();
  expect(strip.videoKey()).not.toBe(initialVideo);
  expect(strip.previewButton('Open in Preview')).toBeUndefined();
  expect(strip.previewButton('Set In here').props.disabled).toBe(false);
  expect(strip.previewButton('Set Out here').props.disabled).toBe(false);
  expect(strip.values()).toEqual(['0', '']);
  expect(strip.controller.getProject()).toBe(before);
  expect(strip.controller.getHistoryRevision()).toBe(revision);
}, false));
