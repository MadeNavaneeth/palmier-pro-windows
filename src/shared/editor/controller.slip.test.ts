import { describe, expect, it } from 'vitest';
import { EditorController } from './controller';
import { sourceSecondsForTimelineFrame } from '../media/source-time';

function linkedPair() {
  const ctrl = new EditorController();
  ctrl.addMedia({
    id: 'av', path: '/test/av.mp4', filename: 'av.mp4', type: 'video',
    duration: 300, fps: 60, audioCodec: 'aac', fileSize: 1,
    addedAt: '2026-12-27T00:00:00Z',
  });
  const videoId = ctrl.addClip({ assetId: 'av', trackId: 'v1', startFrame: 100, durationFrames: 100 });
  const audioId = ctrl.getClips().find(c => c.type === 'audio')!.id;
  ctrl.trimClip(videoId, 30, 130);
  return { ctrl, videoId, audioId };
}

describe('EditorController slip editing', () => {
  it('previews without mutation; commits the linked AV windows as one undoable edit', () => {
    const { ctrl, videoId, audioId } = linkedPair();
    ctrl.applyClipProperties([videoId], 'Animate clip', draft => {
      draft.motionX = [{ frame: 100, value: 0 }, { frame: 199, value: 120 }];
      draft.fadeInFrames = 12;
      return true;
    });
    const before = ctrl.getProject();
    const entry = ctrl.getUndoEntryId();
    const expected = [
      { clipId: videoId, inPoint: 20, outPoint: 120 },
      { clipId: audioId, inPoint: 20, outPoint: 120 },
    ];
    expect(ctrl.planClipSlip(videoId, 10)).toEqual({
      status: 'ready', deltaFrames: 10, windows: expected,
    });
    expect(ctrl.getProject()).toBe(before);
    expect(ctrl.getUndoEntryId()).toBe(entry);
    expect(ctrl.slipClip(videoId, 10)).toEqual({
      status: 'applied', deltaFrames: 10, windows: expected,
    });
    const after = ctrl.getClips();
    expect(after).toEqual(before.timeline.clips.map(clip => ({
      ...clip, inPoint: 20, outPoint: 120,
    })));
    for (const clip of after) {
      expect(sourceSecondsForTimelineFrame(clip, 100, 30)).toBe(20 / 30);
    }
    expect(ctrl.getUndoEntryId()).not.toBe(entry);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getClips()).toEqual(before.timeline.clips);
    expect(ctrl.getUndoEntryId()).toBe(entry);
    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getClips()).toEqual(after);
  });
  it('clamps both halves at the tightest headroom after a single-half trim at speed 2', () => {
    const { ctrl, videoId, audioId } = linkedPair();
    expect(ctrl.setClipSpeed(videoId, 2)).toBe(true);
    expect(ctrl.trimClipEdge(videoId, 'left', 2, false, 'single')).not.toBeNull();
    expect(ctrl.slipClip(videoId, 80)).toEqual({
      status: 'applied', deltaFrames: 15, windows: [
        { clipId: videoId, inPoint: 4, outPoint: 200 },
        { clipId: audioId, inPoint: 0, outPoint: 200 },
      ],
    });
    const video = ctrl.getClips().find(c => c.id === videoId)!;
    const audio = ctrl.getClips().find(c => c.id === audioId)!;
    expect(video.startFrame).toBe(102);
    expect(audio.startFrame).toBe(100);
    expect(sourceSecondsForTimelineFrame(video, 102, 30))
      .toBe(sourceSecondsForTimelineFrame(audio, 102, 30));
    const entry = ctrl.getUndoEntryId();
    expect(ctrl.slipClip(videoId, 1)).toEqual({ status: 'noop', reason: 'source-limit', deltaFrames: 0 });
    expect(ctrl.getUndoEntryId()).toBe(entry);
  });
  it('uses project-frame asset duration, including after a project fps change', () => {
    const { ctrl, videoId } = linkedPair();
    expect(ctrl.setClipSpeed(videoId, 2)).toBe(true);
    expect(ctrl.slipClip(videoId, -999).status).toBe('applied');
    expect(ctrl.getClips().map(c => c.outPoint)).toEqual([300, 300]);
    expect(ctrl.undo()).toBe(true);
    ctrl.applyProjectSettings({ fps: 60 });
    expect(ctrl.getMedia()[0].duration).toBe(600);
    expect(ctrl.slipClip(videoId, -999).status).toBe('applied');
    expect(ctrl.getClips().map(c => c.outPoint)).toEqual([600, 600]);
  });
  it('refuses a locked linked target, while explicit single-half slip stays independent', () => {
    const { ctrl, videoId, audioId } = linkedPair();
    const audio = ctrl.getClips().find(c => c.id === audioId)!;
    ctrl.setTrackLocked(audio.trackId, true);
    const before = ctrl.getProject();
    const entry = ctrl.getUndoEntryId();
    expect(ctrl.slipClip(videoId, 10)).toEqual({ status: 'refused', reason: 'track-locked', clipId: audioId });
    expect(ctrl.getProject()).toBe(before);
    expect(ctrl.getUndoEntryId()).toBe(entry);
    expect(ctrl.slipClip(videoId, 10, false)).toEqual({
      status: 'applied', deltaFrames: 10, windows: [{ clipId: videoId, inPoint: 20, outPoint: 120 }],
    });
    expect(ctrl.getClips().find(c => c.id === audioId)).toEqual(audio);
  });
  it('keeps linked static clips untouched and refuses a static lead', () => {
    const { ctrl, videoId } = linkedPair();
    const titleId = ctrl.addTitleClip({ trackId: 'v1', startFrame: 100, durationFrames: 100, text: 'Title' });
    ctrl.linkClips([videoId, titleId]);
    const title = ctrl.getClips().find(c => c.id === titleId)!;
    const entry = ctrl.getUndoEntryId();
    expect(ctrl.slipClip(titleId, 10)).toEqual({ status: 'refused', reason: 'unsupported-clip', clipId: titleId });
    expect(ctrl.getUndoEntryId()).toBe(entry);
    expect(ctrl.slipClip(videoId, 10).status).toBe('applied');
    expect(ctrl.getClips().find(c => c.id === titleId)).toEqual(title);
  });
  it('refuses an unknown linked source duration instead of moving one half', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({
      id: 'v', path: '/test/v.mp4', filename: 'v.mp4', type: 'video',
      duration: 300, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
    });
    ctrl.addMedia({
      id: 'a', path: '/test/a.wav', filename: 'a.wav', type: 'audio',
      duration: 0, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
    });
    const videoId = ctrl.addClip({ assetId: 'v', trackId: 'v1', startFrame: 100, durationFrames: 100 });
    const audioId = ctrl.addClip({ assetId: 'a', trackId: 'a1', startFrame: 100, durationFrames: 100 });
    ctrl.linkClips([videoId, audioId]);
    ctrl.trimClip(videoId, 30, 130);
    const before = ctrl.getProject();
    const entry = ctrl.getUndoEntryId();
    expect(ctrl.slipClip(videoId, 10)).toEqual({
      status: 'refused', reason: 'source-unavailable', clipId: audioId,
    });
    expect(ctrl.getProject()).toBe(before);
    expect(ctrl.getUndoEntryId()).toBe(entry);
  });
  it('refuses invalid movement and produces no history for sub-frame movement', () => {
    const { ctrl, videoId } = linkedPair();
    expect(ctrl.setClipSpeed(videoId, 0.25)).toBe(true);
    const before = ctrl.getProject();
    const entry = ctrl.getUndoEntryId();
    expect(ctrl.slipClip(videoId, Infinity)).toEqual({ status: 'refused', reason: 'invalid-delta' });
    expect(ctrl.slipClip(videoId, -1)).toEqual({ status: 'noop', reason: 'sub-frame', deltaFrames: -1 });
    expect(ctrl.getProject()).toBe(before);
    expect(ctrl.getUndoEntryId()).toBe(entry);
  });
  it('edits media within an open nest only, and undo/redo retains its scope', () => {
    const { ctrl, videoId } = linkedPair();
    const receipt = ctrl.nestClips([videoId], { name: 'Take' });
    expect(ctrl.slipClip(receipt.compoundClipId, 10)).toEqual({
      status: 'refused', reason: 'unsupported-clip', clipId: receipt.compoundClipId,
    });
    ctrl.openCompoundClip(receipt.compoundClipId);
    const rootClips = ctrl.getProject().timeline.clips;
    const before = ctrl.getClips();
    expect(ctrl.slipClip(videoId, 10).status).toBe('applied');
    const after = ctrl.getClips();
    expect(after.map(c => [c.inPoint, c.outPoint])).toEqual([[20, 120], [20, 120]]);
    expect(ctrl.getProject().timeline.clips).toBe(rootClips);
    expect(ctrl.getActiveTimelineId()).toBe(receipt.timelineId);
    ctrl.navigateToScope(null);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getProject().timelines?.[receipt.timelineId].clips).toEqual(before);
    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getProject().timelines?.[receipt.timelineId].clips).toEqual(after);
    expect(ctrl.getProject().timeline.clips).toEqual(rootClips);
  });
  it('refuses duplicated imported clip ids rather than changing unrelated clips', () => {
    const { ctrl, videoId } = linkedPair();
    const project = ctrl.getProject();
    const duplicate = { ...project.timeline.clips.find(c => c.id === videoId)!, trackId: 'a1', startFrame: 240 };
    const imported = new EditorController({
      ...project, timeline: { ...project.timeline, clips: [...project.timeline.clips, duplicate] },
    });
    const before = imported.getProject();
    const entry = imported.getUndoEntryId();
    expect(imported.slipClip(videoId, 10)).toEqual({ status: 'refused', reason: 'duplicate-target', clipId: videoId });
    expect(imported.getProject()).toBe(before);
    expect(imported.getUndoEntryId()).toBe(entry);
  });

  it('refuses a malformed generated visual clip backed by an audio-only asset', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({ id: 'a', path: '/test/a.wav', filename: 'a.wav', type: 'audio',
      duration: 300, fileSize: 1, addedAt: '2026-12-27T00:00:00Z' });
    const id = ctrl.addClip({ assetId: 'a', trackId: 'a1', startFrame: 100, durationFrames: 100 });
    ctrl.trimClip(id, 30, 130);
    const project = ctrl.getProject();
    const imported = new EditorController({
      ...project, timeline: {
        ...project.timeline, clips: project.timeline.clips.map(c => ({ ...c, type: 'generated' as const })),
      },
    });
    const before = imported.getProject();
    expect(imported.slipClip(id, 10)).toEqual({ status: 'refused', reason: 'source-unavailable', clipId: id });
    expect(imported.getProject()).toBe(before);
  });

});
