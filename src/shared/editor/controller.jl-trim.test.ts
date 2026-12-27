/**
 * Regression coverage for the J/L affordance (roadmap R1): Alt-trim scopes
 * to the grabbed half of a linked pair while the pair keeps its link group,
 * so audio can extend past picture and both still move together afterwards.
 */

import { describe, it, expect } from 'vitest';
import { EditorController } from './controller';
import { sourceSecondsForTimelineFrame } from '../media/source-time';
import { MAX_FRAME } from '../utils/safe-number';

function controllerWithLinkedPair() {
  const ctrl = new EditorController();
  ctrl.addMedia({
    id: 'asset-av',
    path: '/test/av.mp4',
    filename: 'av.mp4',
    type: 'video',
    duration: 5000,
    fileSize: 1,
    audioCodec: 'aac',
    addedAt: new Date().toISOString(),
  });
  ctrl.placeMediaAssets(['asset-av'], 'v1', 100);
  return ctrl;
}

describe('Alt-trim single half (J/L, R1)', () => {
  it("extends only the audio half's out edge while linked", () => {
    const ctrl = controllerWithLinkedPair();
    const video = ctrl.getClips().find((c) => c.type === 'video')!;
    const audio = ctrl.getClips().find((c) => c.type === 'audio')!;
    const pairDur = video.durationFrames;

    // Free 50 frames of shared source headroom by shortening the picture.
    ctrl.trimClipEdge(video.id, 'right', -50);
    const vShorter = ctrl.getClips().find((c) => c.id === video.id)!;
    expect(vShorter.durationFrames).toBe(pairDur - 50);

    // Now the audio tail extends those 50 frames back: the J shape.
    const report = ctrl.trimClipEdge(audio.id, 'right', 50, false, 'single');
    expect(report).not.toBeNull();

    const vAfter = ctrl.getClips().find((c) => c.id === video.id)!;
    const aAfter = ctrl.getClips().find((c) => c.id === audio.id)!;
    expect(aAfter.durationFrames).toBe(pairDur); // audio back to full span
    expect(vAfter.durationFrames).toBe(pairDur - 50); // picture stays short
    // The group survives so the pair still moves together.
    expect(aAfter.linkGroupId).toBe(vAfter.linkGroupId);
  });

  it('default scope still moves both halves together', () => {
    const ctrl = controllerWithLinkedPair();
    const video = ctrl.getClips().find((c) => c.type === 'video')!;

    ctrl.trimClipEdge(video.id, 'right', -20);
    const vAfter = ctrl.getClips().find((c) => c.id === video.id)!;
    const aAfter = ctrl.getClips().find((c) =>
      c.type === 'audio' && c.linkGroupId === vAfter.linkGroupId)!;
    expect(vAfter.durationFrames).toBe(video.durationFrames - 20);
    expect(aAfter.durationFrames).toBe(video.durationFrames - 20);
  });

  it('a J-cut pair keeps moving as one after the asymmetric trim', () => {
    const ctrl = controllerWithLinkedPair();
    const video = ctrl.getClips().find((c) => c.type === 'video')!;
    const audio = ctrl.getClips().find((c) => c.type === 'audio')!;
    ctrl.trimClipEdge(audio.id, 'right', 30, false, 'single');

    const beforeVideoStart = video.startFrame;
    ctrl.moveClip(video.id, beforeVideoStart + 200);
    const vMoved = ctrl.getClips().find((c) => c.id === video.id)!;
    const aMoved = ctrl.getClips().find((c) =>
      c.type === 'audio' && c.linkGroupId === vMoved.linkGroupId)!;
    expect(aMoved.startFrame).toBe(audio.startFrame + 200);
  });
  it.each(['video', 'audio'] as const)('keeps %s J/L trim synchronized at frame zero', (type) => {
    const ctrl = controllerWithLinkedPair();
    const lead = ctrl.getClips().find(c => c.type === type)!;
    const partner = ctrl.getClips().find(c => c.id !== lead.id)!;
    ctrl.trimClipEdge(lead.id, 'left', 30, false, 'single');
    const before = ctrl.getClips();
    const prior = ctrl.getUndoEntryId();
    ctrl.moveClip(lead.id, 0);
    const after = ctrl.getClips();
    const moved = after.find(c => c.id === lead.id)!;
    const linked = after.find(c => c.id === partner.id)!;
    expect(moved.startFrame).toBe(30);
    expect(linked.startFrame).toBe(0);
    expect(sourceSecondsForTimelineFrame(moved, 30, 30))
      .toBe(sourceSecondsForTimelineFrame(linked, 30, 30));
    const entry = ctrl.getUndoEntryId();
    expect(entry).not.toBe(prior);
    ctrl.moveClip(lead.id, 0);
    expect(ctrl.getUndoEntryId()).toBe(entry);
    expect(ctrl.getClips()).toEqual(after);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getClips()).toEqual(before);
    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getClips()).toEqual(after);
  });

  it('clamps linked move at upper frame cap without changing offsets', () => {
    const ctrl = controllerWithLinkedPair();
    const video = ctrl.getClips().find(c => c.type === 'video')!;
    const audio = ctrl.getClips().find(c => c.type === 'audio')!;
    ctrl.trimClipEdge(video.id, 'left', 30, false, 'single');
    ctrl.moveClip(audio.id, MAX_FRAME - 10);
    expect(ctrl.getClips().find(c => c.id === video.id)?.startFrame).toBe(MAX_FRAME);
    expect(ctrl.getClips().find(c => c.id === audio.id)?.startFrame).toBe(MAX_FRAME - 30);
  });

  it.each([Number.NaN, 100.5, MAX_FRAME + 1])(
    'refuses to move a linked group with invalid start frame %s',
    (invalid) => {
      const project = controllerWithLinkedPair().getProject();
      const invalidProject = {
        ...project,
        timeline: {
          ...project.timeline,
          clips: project.timeline.clips.map(clip =>
            clip.type === 'audio' ? { ...clip, startFrame: invalid } : clip),
        },
      };
      const ctrl = new EditorController(invalidProject);
      const video = ctrl.getClips().find(c => c.type === 'video')!;
      const before = ctrl.getClips();
      const entry = ctrl.getUndoEntryId();
      ctrl.moveClip(video.id, 30);
      expect(ctrl.getClips()).toEqual(before);
      expect(ctrl.getUndoEntryId()).toBe(entry);
    },
  );

  it('refuses a malformed selected start before coercing it', () => {
    const project = controllerWithLinkedPair().getProject();
    const ctrl = new EditorController({
      ...project,
      timeline: {
        ...project.timeline,
        clips: project.timeline.clips.map(clip => clip.type === 'video'
          ? { ...clip, startFrame: { valueOf: null, toString: null } as unknown as number }
          : clip),
      },
    });
    const before = ctrl.getClips();
    const entry = ctrl.getUndoEntryId();
    const video = before.find(c => c.type === 'video')!;
    expect(() => ctrl.moveClip(video.id, 30)).not.toThrow();
    expect(ctrl.getClips()).toEqual(before);
    expect(ctrl.getUndoEntryId()).toBe(entry);
  });

});
