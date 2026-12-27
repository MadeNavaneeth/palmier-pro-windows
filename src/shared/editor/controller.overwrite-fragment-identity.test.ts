/** Independent identities for surviving fragments of an overwrite. */
import { describe, expect, it } from 'vitest';
import { EditorController } from './controller';
import type { Clip } from '../types/project';

function controllerWithMedia(): EditorController {
  const ctrl = new EditorController();
  for (const [id, type] of [['victim', 'video'], ['insert', 'video'], ['audio', 'audio']] as const) {
    ctrl.addMedia({
      id, type, path: '/synthetic/' + id, filename: id, duration: 1000,
      fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
    });
  }
  return ctrl;
}
function fragments(ctrl: EditorController, assetId: string): Clip[] {
  return ctrl.getClips().filter(clip => clip.assetId === assetId).sort((a, b) => a.startFrame - b.startFrame);
}
function geometry(clips: readonly Clip[]) {
  return clips.map(clip => [clip.startFrame, clip.durationFrames, clip.inPoint, clip.outPoint]);
}
function uniqueIds(ctrl: EditorController): void {
  const ids = ctrl.getClips().map(clip => clip.id);
  expect(new Set(ids).size).toBe(ids.length);
}

describe('overwrite survivor clip identity', () => {
  it('places over a retimed middle, keeps exact source spans, and independently edits/deletes its tail', () => {
    const ctrl = controllerWithMedia();
    const originalId = ctrl.addClip({ assetId: 'victim', trackId: 'v1', startFrame: 10, durationFrames: 100 });
    ctrl.trimClip(originalId, 20, 120);
    ctrl.setClipSpeed(originalId, 2);
    const before = structuredClone(ctrl.getClips());
    const revision = ctrl.getHistoryRevision();
    expect(ctrl.placeClipWithMode({
      assetId: 'insert', trackId: 'v1', mode: 'overwrite', startFrame: 40, durationFrames: 20,
    })?.clipIds).toHaveLength(1);
    const after = structuredClone(ctrl.getClips());
    const [head, tail] = fragments(ctrl, 'victim');
    expect(head?.id).toBe(originalId);
    expect(tail?.id).not.toBe(originalId);
    expect(geometry([head!, tail!])).toEqual([[10, 30, 20, 80], [60, 50, 120, 220]]);
    expect([head!.speed, tail!.speed]).toEqual([2, 2]);
    uniqueIds(ctrl);
    expect(ctrl.getHistoryRevision()).toBe(revision + 1);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getClips()).toEqual(before);
    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getClips()).toEqual(after); // Redo reuses exactly the minted IDs.

    expect(ctrl.setClipOpacity(tail!.id, 0.25)).toBe(true);
    expect(fragments(ctrl, 'victim').map(clip => clip.opacity)).toEqual([1, 0.25]);
    expect(ctrl.removeClip(tail!.id)).toBe(true);
    expect(fragments(ctrl, 'victim').map(clip => clip.id)).toEqual([originalId]);
    expect(ctrl.undo()).toBe(true);
    expect(fragments(ctrl, 'victim').map(clip => clip.id)).toEqual([originalId, tail!.id]);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getClips()).toEqual(after);
  });

  it('pastes over a middle with distinct head/tail IDs, preserving one undo/redo and independent deletion', () => {
    const ctrl = controllerWithMedia();
    const victim = ctrl.addClip({ assetId: 'victim', trackId: 'v1', startFrame: 10, durationFrames: 100 });
    const source = ctrl.addClip({ assetId: 'insert', trackId: 'v1', startFrame: 150, durationFrames: 20 });
    expect(ctrl.copyClips([source])).toBe(1);
    ctrl.setPlayhead(40);
    const before = structuredClone(ctrl.getClips()), revision = ctrl.getHistoryRevision();
    const pasted = ctrl.pasteClips();
    expect(pasted).toHaveLength(1);
    const after = structuredClone(ctrl.getClips());
    const [head, tail] = fragments(ctrl, 'victim');
    expect(head!.id).toBe(victim);
    expect(tail!.id).not.toBe(victim);
    expect(geometry([head!,tail!])).toEqual([[10,30,0,30],[60,50,50,100]]);
    uniqueIds(ctrl);
    expect(ctrl.getHistoryRevision()).toBe(revision + 1);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getClips()).toEqual(before);
    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getClips()).toEqual(after);
    expect(ctrl.removeClip(head!.id)).toBe(true);
    expect(fragments(ctrl, 'victim').map(clip => clip.id)).toEqual([tail!.id]);
    expect(ctrl.getClips().some(clip => clip.id === pasted[0])).toBe(true);
  });

  it('reports actual original victim provenance for overwrite clearing, not the new fragment IDs', () => {
    const ctrl = controllerWithMedia();
    const victim = ctrl.addClip({ assetId: 'victim', trackId: 'v1', startFrame: 10, durationFrames: 100 });
    ctrl.trimClip(victim,20,120);
    ctrl.setClipSpeed(victim,2);
    const protectedId = ctrl.addClip({ assetId: 'insert', trackId: 'v1', startFrame: 40, durationFrames: 20 });
    const fullyCovered = ctrl.addClip({ assetId: 'insert', trackId: 'v1', startFrame: 45, durationFrames: 5 });
    const before = structuredClone(ctrl.getClips()), revision = ctrl.getHistoryRevision();
    expect(ctrl.overwriteClearSpan(
      { start:40, end:60 }, [protectedId], new Map([['v1',[{start:40,end:60}]]]),
    )).toEqual({ removedClipIds: [fullyCovered], trimmedClipIds: [victim] });
    const after = structuredClone(ctrl.getClips());
    const [head,tail]=fragments(ctrl,'victim');
    expect(head!.id).toBe(victim);
    expect(tail!.id).not.toBe(victim);
    expect(geometry([head!,tail!])).toEqual([[10,30,20,80],[60,50,120,220]]);
    expect(ctrl.getClips().find(clip=>clip.id===protectedId)).toEqual(before.find(clip=>clip.id===protectedId));
    uniqueIds(ctrl);
    expect(ctrl.getHistoryRevision()).toBe(revision+1);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.getClips()).toEqual(before);
    expect(ctrl.redo()).toBe(true);
    expect(ctrl.getClips()).toEqual(after);
    const settledRevision=ctrl.getHistoryRevision();
    expect(ctrl.overwriteClearSpan({start:40,end:60},[protectedId])).toEqual({removedClipIds:[],trimmedClipIds:[]});
    expect(ctrl.getHistoryRevision()).toBe(settledRevision);
  });

  it('preserves the existing linked group and speed while giving all surviving pieces distinct IDs', () => {
    const ctrl = controllerWithMedia();
    const v = ctrl.addClip({ assetId:'victim', trackId:'v1', startFrame:10, durationFrames:100 });
    const a = ctrl.addClip({ assetId:'audio', trackId:'a1', startFrame:10, durationFrames:100 });
    ctrl.linkClips([v,a]);
    ctrl.setClipSpeed(v,2);
    const group = ctrl.getClips().find(clip=>clip.id===v)!.linkGroupId;
    expect(group).toBeDefined();
    const before = structuredClone(ctrl.getClips()), revision = ctrl.getHistoryRevision();
    const receipt=ctrl.overwriteClearSpan({start:40,end:60},[], new Map([['v1',[{start:40,end:60}]]]));
    expect(receipt).toEqual({removedClipIds:[],trimmedClipIds:[v,a]});
    const video=fragments(ctrl,'victim'), audio=fragments(ctrl,'audio');
    expect(video[0]!.id).toBe(v);expect(audio[0]!.id).toBe(a);
    expect(video[1]!.id).not.toBe(v);expect(audio[1]!.id).not.toBe(a);
    expect(geometry(video)).toEqual([[10,30,0,60],[60,50,100,200]]);
    expect(geometry(audio)).toEqual(geometry(video));
    expect([...video,...audio].every(clip=>clip.linkGroupId===group&&clip.speed===2)).toBe(true);
    uniqueIds(ctrl);
    expect(ctrl.getHistoryRevision()).toBe(revision+1);
    const after=structuredClone(ctrl.getClips());
    expect(ctrl.undo()).toBe(true);expect(ctrl.getClips()).toEqual(before);
    expect(ctrl.redo()).toBe(true);expect(ctrl.getClips()).toEqual(after);
    // Explicit single-half removal must address the unique ID, without
    // changing the existing normal whole-link-group removal policy.
    expect(ctrl.removeClips([video[1]!.id],false)).toBe(true);
    expect(ctrl.getClips().map(clip=>clip.id).sort()).toEqual([v,a,audio[1]!.id].sort());
    expect(ctrl.undo()).toBe(true);expect(ctrl.getClips()).toEqual(after);
  });

  it('keeps the original identity when only a tail survives the overwrite', () => {
    const ctrl = controllerWithMedia();
    const id=ctrl.addClip({assetId:'victim',trackId:'v1',startFrame:10,durationFrames:100});
    const receipt=ctrl.overwriteClearSpan({start:0,end:40},[]);
    expect(receipt).toEqual({removedClipIds:[],trimmedClipIds:[id]});
    const remaining=fragments(ctrl,'victim');
    expect(remaining.map(clip=>clip.id)).toEqual([id]);
    expect(geometry(remaining)).toEqual([[40,70,30,100]]);
    uniqueIds(ctrl);
  });
});
