import { beforeEach, describe, expect, it } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { useMediaPanelStore } from './media-panel';
import { useTimelineStore } from './timeline';
import { useProjectStore } from './project';

function addMedia(controller: EditorController, id: string, duration: number) {
  controller.addMedia({
    id, path: `C:/${id}.mp4`, filename: id, type: 'video', duration,
    fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
}

function fixture() {
  const controller = new EditorController();
  useTimelineStore.setState({ controller, project: controller.getProject() });
  addMedia(controller, 'a', 300);
  addMedia(controller, 'b', 400);
  addMedia(controller, 'short', 20);
  const id = controller.addClip({ assetId: 'a', trackId: 'v1', startFrame: 0, durationFrames: 100 });
  return { controller, id };
}

beforeEach(() => {
  useMediaPanelStore.setState({ armedSwap: null, notice: null });
  useProjectStore.getState().markClean();
});

describe('armed swap commit guards', () => {
  it.each(['trim', 'rate', 'reload', 'identical-reopen', 'controller', 'scope', 'relink', 'other-edit'] as const)(
    'refuses stale %s without another edit', (change) => {
      const state = fixture();
      let controller = state.controller;
      const { id } = state;
      let compoundId = '';
      if (change === 'scope') {
        const other = controller.addClip({ assetId: 'a', trackId: 'v1', startFrame: 100, durationFrames: 100 });
        const nest = controller.nestClips([other], { name: 'Nested' });
        compoundId = nest.compoundClipId;
        const project = structuredClone(controller.getProject());
        const root = project.timeline.clips.find(clip => clip.id === id)!;
        const nested = project.timelines![nest.timelineId]!;
        nested.clips = [{ ...root }];
        nested.tracks = structuredClone(project.timeline.tracks);
        controller.loadProject(project);
      }
      useMediaPanelStore.getState().armMediaSwap(id);
      switch (change) {
        case 'trim': controller.trimClip(id, 20, 120); break;
        case 'rate': controller.setClipSpeed(id, 2); break;
        case 'reload': {
          const project = structuredClone(controller.getProject());
          project.name = 'Different project';
          project.media[0]!.path = 'B:/other.mp4';
          controller.loadProject(project);
          break;
        }
        case 'identical-reopen': controller.loadProject(structuredClone(controller.getProject())); break;
        case 'controller':
          controller = new EditorController(structuredClone(controller.getProject()));
          useTimelineStore.setState({ controller, project: controller.getProject() });
          break;
        case 'scope': controller.openCompoundClip(compoundId); break;
        case 'relink': controller.relinkAsset('a', 'C:/new-source.mp4'); break;
        case 'other-edit': controller.addClip({ assetId: 'b', trackId: 'v1', startFrame: 200, durationFrames: 100 }); break;
      }
      const before = controller.serialize(), undo = controller.getUndoEntryId();
      expect(useMediaPanelStore.getState().completeArmedSwap('b')).toEqual({ swapped: false });
      expect(controller.serialize()).toBe(before);
      expect(controller.getUndoEntryId()).toBe(undo);
      expect(useMediaPanelStore.getState().armedSwap).toBeNull();
      expect(useMediaPanelStore.getState().notice).toMatch(/cancelled/i);
    },
  );

  it.each(['view', 'add-media', 'clean'] as const)('permits valid pick after %s', (change) => {
    const { controller, id } = fixture();
    useMediaPanelStore.getState().armMediaSwap(id);
    if (change === 'view') {
      controller.setPlayhead(40);
      controller.setMarkedRange(1, 20);
    }
    if (change === 'add-media') addMedia(controller, 'new', 400);
    const picked = change === 'add-media' ? 'new' : 'b';
    expect(useMediaPanelStore.getState().completeArmedSwap(picked)).toEqual({ swapped: true });
    expect(controller.getClips().find(clip => clip.id === id)?.assetId).toBe(picked);
    expect(useMediaPanelStore.getState().armedSwap).toBeNull();
  });


  it.each(['local', 'peer', 'nested-peer'] as const)(
    'permits view-only %s track solo while armed', (mode) => {
      const { controller, id } = fixture();
      let nestedId: string | undefined;
      if (mode === 'nested-peer') {
        const extra = controller.addClip({ assetId: 'a', trackId: 'v1', startFrame: 200, durationFrames: 100 });
        nestedId = controller.nestClips([extra], { name: 'Other nest' }).timelineId;
      }
      useMediaPanelStore.getState().armMediaSwap(id);
      if (mode === 'local') controller.toggleTrackSolo('a1');
      else {
        const project = structuredClone(controller.getProject());
        const timeline = nestedId ? project.timelines![nestedId]! : project.timeline;
        timeline.tracks[0]!.soloed = true;
        controller.setProjectSilent(project);
      }
      expect(useMediaPanelStore.getState().completeArmedSwap('b')).toEqual({ swapped: true });
      expect(controller.getClips().find(clip => clip.id === id)?.assetId).toBe('b');
      expect(useMediaPanelStore.getState().armedSwap).toBeNull();
    },
  );

  it('keeps authored track lock in the stale guard', () => {
    const { controller, id } = fixture();
    useMediaPanelStore.getState().armMediaSwap(id);
    controller.setTrackLocked('v1', true);
    const before = controller.serialize(), undo = controller.getUndoEntryId();
    expect(useMediaPanelStore.getState().completeArmedSwap('b')).toEqual({ swapped: false });
    expect(controller.serialize()).toBe(before);
    expect(controller.getUndoEntryId()).toBe(undo);
    expect(useMediaPanelStore.getState().armedSwap).toBeNull();
    expect(useMediaPanelStore.getState().notice).toMatch(/cancelled/i);
  });

  it('permits an unrelated replacement asset to be relinked after arming', () => {
    const { controller, id } = fixture();
    useMediaPanelStore.getState().armMediaSwap(id);
    controller.relinkAsset('b', 'C:/new-b.mp4');
    expect(useMediaPanelStore.getState().completeArmedSwap('b')).toEqual({ swapped: true });
    expect(controller.getClips().find(clip => clip.id === id)?.assetId).toBe('b');
  });

  it('keeps the arm for an ordinary ineligible pick', () => {
    const { controller, id } = fixture();
    useMediaPanelStore.getState().armMediaSwap(id);
    const before = controller.serialize();
    expect(useMediaPanelStore.getState().completeArmedSwap('short')).toEqual({ swapped: false });
    expect(controller.serialize()).toBe(before);
    expect(useMediaPanelStore.getState().armedSwap?.clipId).toBe(id);
    expect(useMediaPanelStore.getState().notice).toMatch(/too short/i);
  });
});
