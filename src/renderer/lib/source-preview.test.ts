import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject, type Project } from '../../shared/types/project';
import { useTimelineStore } from '../store/timeline';
import { useMediaPanelStore } from '../store/media-panel';
import {
  activeSourcePreviewTab, closeLiveSourcePreview, closeSourcePreview,
  emptySourcePreviewState, openLiveSourcePreview, openSourcePreview,
  readLiveSourcePreviewTime, reconcileSourcePreview, registerSourcePreviewTransport,
  rememberLiveSourcePreviewTime, rememberSourcePreviewTime, selectLiveSourcePreview,
  selectSourcePreview, useSourcePreviewStore,
} from './source-preview';
import { sourcePlacementIdentity } from './source-placement';

function fixture(): Project {
  const p = createEmptyProject('Source preview');
  p.media = (['A', 'B', 'audio'] as const).map((id) => ({
    id, filename: id + '.webm', path: 'C:/fixture/' + id + '.webm',
    type: id === 'audio' ? 'audio' : 'video',
    duration: 300, fps: 30, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  }));
  return p;
}

describe('independent source preview documents', () => {
  it('opens and deduplicates only video tabs, preserves each source clock, and returns to the preceding tab', () => {
    const c = new EditorController(fixture());
    const p = c.getProject(), e = c.getHistoryEpoch();
    let state = openSourcePreview(emptySourcePreviewState(), c, p, e, 'A', 1);
    const a = state.activeSerial!;
    expect(activeSourcePreviewTab(state)?.seconds).toBe(1);
    state = rememberSourcePreviewTime(state, a, 2.25);
    state = openSourcePreview(state, c, p, e, 'B');
    const b = state.activeSerial!;
    expect(a).not.toBe(b);
    expect(state.tabs).toHaveLength(2);
    state = openSourcePreview(state, c, p, e, 'A', 9);
    expect(state.activeSerial).toBe(a);
    expect(state.tabs).toHaveLength(2);
    expect(activeSourcePreviewTab(state)?.seconds).toBe(2.25);
    state = closeSourcePreview(state, a);
    expect(state.activeSerial).toBe(b);
    state = closeSourcePreview(state, b);
    expect(state.activeSerial).toBeNull();
    expect(state.tabs).toEqual([]);
    expect(openSourcePreview(state, c, p, e, 'audio')).toBe(state);
    expect(openSourcePreview(state, c, p, e, 'nonexistent')).toBe(state);
    expect(selectSourcePreview(state, a)).toBe(state);
    expect(openSourcePreview(state, c, p, e, 'A').activeSerial).not.toBe(a);
  });

  it('keeps a renamed source, prunes replaced/removed identities, and never restores a prior document clock', () => {
    const c = new EditorController(fixture());
    const p = c.getProject(), e = c.getHistoryEpoch();
    const a = openSourcePreview(emptySourcePreviewState(), c, p, e, 'A', 2);
    const b = openSourcePreview(a, c, p, e, 'B', 4);
    const both = selectSourcePreview(b, a.activeSerial);
    const renamed = { ...p, media: p.media.map((asset) => asset.id === 'A' ? { ...asset, filename: 'Renamed' } : asset) };
    expect(reconcileSourcePreview(both, c, renamed, e)).toBe(both);
    const relinked = { ...renamed, media: renamed.media.map((asset) => asset.id === 'A' ? { ...asset, path: 'C:/new/A.webm' } : asset) };
    const pruned = reconcileSourcePreview(both, c, relinked, e);
    expect(pruned.tabs.map((tab) => tab.assetId)).toEqual(['B']);
    expect(activeSourcePreviewTab(pruned)?.seconds).toBe(4);
    expect(rememberSourcePreviewTime(pruned, a.activeSerial!, 8)).toBe(pruned);
    const reopened = openSourcePreview(pruned, c, relinked, e, 'A');
    expect(activeSourcePreviewTab(reopened)?.seconds).toBe(0);
    expect(reopened.activeSerial).not.toBe(a.activeSerial);
    const replaced = reconcileSourcePreview(reopened, c, relinked, e + 1);
    expect(replaced.tabs).toEqual([]);
    expect(replaced.activeSerial).toBeNull();
    const duplicate = { ...p, media: [...p.media, p.media[0]!] };
    expect(openSourcePreview(both, c, duplicate, e, 'A').tabs.map((tab) => tab.assetId)).toEqual(['B']);
  });
});

describe('live source preview actions', () => {
  const before = useTimelineStore.getState();
  const oldProject = before.controller.getProject();
  const oldMediaSelection = useMediaPanelStore.getState().selection;
  let unregister: (() => void)[] = [];

  afterEach(() => {
    for (const release of unregister.splice(0)) release();
    useSourcePreviewStore.setState(emptySourcePreviewState(), true);
    useTimelineStore.getState().loadProject(oldProject);
    useTimelineStore.setState({ isPlaying: before.isPlaying, selectedClipIds: before.selectedClipIds,
      selectedMarkerIds: before.selectedMarkerIds, selectedGap: before.selectedGap });
    useMediaPanelStore.setState({ selection: oldMediaSelection });
  });

  it('pauses root playback without an edit or seek, samples the exact active native clock, and rejects stale live identities', () => {
    useTimelineStore.getState().loadProject(fixture());
    const c = useTimelineStore.getState().controller;
    const anchor = c.addClip({ assetId: 'A', trackId: 'v1', startFrame: 0, durationFrames: 50 });
    const nest = c.nestClips([anchor]);
    expect(useTimelineStore.getState().openCompoundClip(nest.compoundClipId)).toBe(true);
    useTimelineStore.getState().setPlayhead(17);
    useTimelineStore.getState().setPlayhead(80, null);
    const p = c.getProject(), e = c.getHistoryEpoch(), revision = c.getHistoryRevision();
    const keyA = sourcePlacementIdentity(p, p.media[0], e)!;
    const keyB = sourcePlacementIdentity(p, p.media[1], e)!;

    useMediaPanelStore.getState().adoptSelectionIds(['A']);
    useTimelineStore.setState({ isPlaying: true });
    expect(openLiveSourcePreview(c, keyA, 'A', 1)).toBe(true);
    expect(useTimelineStore.getState().isPlaying).toBe(false);
    expect(c.getProject()).toBe(p);
    expect(c.getHistoryRevision()).toBe(revision);
    const a = useSourcePreviewStore.getState().activeSerial!;
    const videoA = { isConnected: true, readyState: 2, currentTime: 1.234, pause: vi.fn() } as unknown as HTMLVideoElement;
    const releaseA = registerSourcePreviewTransport(c, a, videoA);
    unregister.push(releaseA);
    expect(readLiveSourcePreviewTime(c, keyA)).toBe(1.234);
    expect(readLiveSourcePreviewTime(c, keyB)).toBeUndefined();

    useMediaPanelStore.getState().adoptSelectionIds(['B']);
    expect(openLiveSourcePreview(c, keyA, 'A', 9)).toBe(false);
    expect(openLiveSourcePreview(c, keyB, 'B', 0)).toBe(true);
    const b = useSourcePreviewStore.getState().activeSerial!;
    const videoB = { isConnected: true, readyState: 2, currentTime: 4.567, pause: vi.fn() } as unknown as HTMLVideoElement;
    unregister.push(registerSourcePreviewTransport(c, b, videoB));
    expect(videoA.pause).toHaveBeenCalled();
    expect(readLiveSourcePreviewTime(c, keyA)).toBeUndefined();
    expect(readLiveSourcePreviewTime(c, keyB)).toBe(4.567);
    releaseA(); // Old cleanup cannot unregister the newly mounted source.
    expect(readLiveSourcePreviewTime(c, keyB)).toBe(4.567);
    const stale = { isConnected: true, readyState: 2, currentTime: 99, pause: vi.fn() } as unknown as HTMLVideoElement;
    unregister.push(registerSourcePreviewTransport(c, a, stale));
    expect(stale.pause).toHaveBeenCalled();
    expect(readLiveSourcePreviewTime(c, keyB)).toBe(4.567);
    rememberLiveSourcePreviewTime(b, 4.567, videoB);
    selectLiveSourcePreview(a);
    expect(useMediaPanelStore.getState().selection.selectedIds).toEqual(['A']);
    expect(readLiveSourcePreviewTime(c, keyB)).toBeUndefined();
    const remountedA = { isConnected: true, readyState: 2, currentTime: 2.345, pause: vi.fn() } as unknown as HTMLVideoElement;
    unregister.push(registerSourcePreviewTransport(c, a, remountedA));
    expect(videoB.pause).toHaveBeenCalled();
    rememberLiveSourcePreviewTime(a, 2.345, remountedA);
    // Same source tab/serial, different mounted visit: a queued old event
    // must not restore its clock or remove the current transport.
    rememberLiveSourcePreviewTime(a, 9, videoA);
    releaseA();
    expect(activeSourcePreviewTab(useSourcePreviewStore.getState())?.seconds).toBe(2.345);
    expect(readLiveSourcePreviewTime(c, keyA)).toBe(2.345);
    closeLiveSourcePreview(a);
    expect(activeSourcePreviewTab(useSourcePreviewStore.getState())?.seconds).toBe(4.567);
    expect(c.getProject()).toBe(p);
    expect(c.getHistoryRevision()).toBe(revision);

    // Before the store has even adopted the new controller snapshot, a
    // replaced source cannot contribute a mark or reopen its old identity.
    c.setProjectSilent({ ...p, media: p.media.map((asset) => asset.id === 'B' ? { ...asset, path: 'C:/relinked/B.webm' } : asset) });
    expect(readLiveSourcePreviewTime(c, keyB)).toBeUndefined();
    expect(openLiveSourcePreview(c, keyB, 'B', 5)).toBe(false);
    expect(c.getProject().timeline.playheadFrame).toBe(80);
    expect(c.getProject().timelines?.[nest.timelineId]?.playheadFrame).toBe(17);
  });
});
