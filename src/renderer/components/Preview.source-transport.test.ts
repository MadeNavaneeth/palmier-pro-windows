/** The real Preview effect, PlaybackEngine and audio plan run in one client fiber.
 * Native media elements and raf/IPC are controlled test boundaries; this does
 * not pretend to play audible device output. */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { expect, it, vi } from 'vitest';
import { Preview } from './Preview';
import { getPlaybackEngine } from '../engine/PlaybackEngine';
import { useTimelineStore } from '../store/timeline';
import { useMediaPanelStore } from '../store/media-panel';
import { useUiStore } from '../store/ui';
import { emptySourcePreviewState, openLiveSourcePreview, selectLiveSourcePreview, useSourcePreviewStore } from '../lib/source-preview';
import { sourcePlacementIdentity } from '../lib/source-placement';
import { createEmptyProject } from '../../shared/types/project';

it('does not restart timeline audio on paused source-tab return, but real playback ticks still play it', async () => {
  const before = useTimelineStore.getState();
  const beforeProject = before.controller.getProject();
  const beforeMedia = useMediaPanelStore.getState().selection;
  const beforeLocale = useUiStore.getState().languagePreference;
  const beforeTabs = useSourcePreviewStore.getState();
  useSourcePreviewStore.setState(emptySourcePreviewState(), true);

  const audioElements: Array<{
    src: string; preload: string; paused: boolean; currentTime: number; volume: number; plays: number;
    play(): Promise<void>; pause(): void;
  }> = [];
  const doc = {
    nodeType: 9, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    activeElement: null, body: {}, documentElement: {}, defaultView: null as unknown,
    createElement(tag: string) {
      if (tag !== 'audio') throw new Error('unexpected media element: ' + tag);
      const audio = {
        src: '', preload: '', paused: true, currentTime: 0, volume: 1, plays: 0,
        play() { this.paused = false; this.plays++; return Promise.resolve(); },
        pause() { this.paused = true; },
      };
      audioElements.push(audio);
      return audio;
    },
  };
  const win = {
    document: doc, HTMLIFrameElement: class {}, setInterval, clearInterval,
    palmier: { preview: {
      compositeFrame: async () => ({ success: true }), prefetch: async () => ({ success: true }),
    } },
  };
  doc.defaultView = win;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  let nextRaf = 1;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    const id = nextRaf++; frames.set(id, fn); return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });

  const container = {
    nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as HTMLElement;
  const errors: string[] = [];
  const root = createRoot(container, { onUncaughtError: (err) => errors.push(String(err)) });

  const project = createEmptyProject('Source transport audio');
  project.settings.fps = 30;
  project.media = [
    { id:'source', type:'video', path:'C:/fixture/source.webm', filename:'source.webm', duration:300,
      fileSize:1, addedAt:'2026-12-27T00:00:00Z' },
    { id:'root-dialogue', type:'audio', path:'C:/fixture/root-dialogue.wav', filename:'root-dialogue.wav', duration:300,
      sampleRate:48000, channels:1, fileSize:1, addedAt:'2026-12-27T00:00:00Z' },
  ];
  useTimelineStore.getState().loadProject(project);
  const controller = useTimelineStore.getState().controller;
  controller.addClip({ assetId:'root-dialogue', trackId:'a1', startFrame:0, durationFrames:200 });
  useTimelineStore.getState().setPlayhead(20, null);
  useTimelineStore.setState({ isPlaying:true, playbackRate:1 });
  useUiStore.setState({ languagePreference:'en' });
  useMediaPanelStore.getState().adoptSelectionIds(['source']);
  const source = controller.getProject().media.find(asset=>asset.id==='source')!;
  const key = sourcePlacementIdentity(controller.getProject(), source, controller.getHistoryEpoch())!;
  const revision = controller.getHistoryRevision();

  function Harness() { Preview(); return null; }
  function render(action?: () => void) {
    flushSync(() => { action?.(); root.render(React.createElement(Harness)); });
    expect(errors).toEqual([]);
  }
  function tick() {
    const next = frames.entries().next().value;
    expect(next).toBeTruthy();
    const [id, frame] = next!;
    frames.delete(id);
    render(() => frame(performance.now() + 100));
  }

  try {
    render();
    expect(getPlaybackEngine().isPlaying()).toBe(true);
    tick();
    expect(audioElements).toHaveLength(1);
    const audio = audioElements[0]!;
    expect(audio.paused).toBe(false);
    expect(audio.plays).toBeGreaterThan(0);

    render(() => { expect(openLiveSourcePreview(controller,key,'source',1)).toBe(true); });
    expect(useTimelineStore.getState().isPlaying).toBe(false);
    expect(getPlaybackEngine().isPlaying()).toBe(false);
    expect(audio.paused).toBe(true);
    expect(frames.size).toBe(0);
    const parked = controller.getProject().timeline.playheadFrame;
    const playsBeforeReturn = audio.plays;

    render(() => selectLiveSourcePreview(null));
    expect(useTimelineStore.getState().isPlaying).toBe(false);
    expect(getPlaybackEngine().isPlaying()).toBe(false);
    expect(controller.getProject().timeline.playheadFrame).toBe(parked);
    expect(audio.plays).toBe(playsBeforeReturn);
    expect(audio.paused).toBe(true);
    expect(frames.size).toBe(0);
    expect(controller.getHistoryRevision()).toBe(revision);

    render(() => useTimelineStore.setState({ isPlaying:true }));
    expect(getPlaybackEngine().isPlaying()).toBe(true);
    tick();
    expect(audio.plays).toBeGreaterThan(playsBeforeReturn);
    expect(audio.paused).toBe(false);
    expect(controller.getProject().timeline.playheadFrame).toBeGreaterThan(parked);
    expect(controller.getHistoryRevision()).toBe(revision);
  } finally {
    flushSync(() => root.unmount());
    useTimelineStore.getState().loadProject(beforeProject);
    useTimelineStore.setState({ isPlaying:before.isPlaying, playbackRate:before.playbackRate,
      selectedClipIds:before.selectedClipIds, selectedMarkerIds:before.selectedMarkerIds, selectedGap:before.selectedGap });
    useMediaPanelStore.setState({ selection:beforeMedia });
    useUiStore.setState({ languagePreference:beforeLocale });
    useSourcePreviewStore.setState(beforeTabs, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.unstubAllGlobals();
  }
});
