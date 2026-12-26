/**
 * Caption-group selection expansion (upstream captionGroupTextClipIds /
 * expanding:). A generated caption is one clip of a batch sharing
 * Clip.captionGroupId; a group edit must reach every text clip of the group,
 * and ids outside a group pass through unchanged. In this port text means a
 * title clip, mirroring upstream mediaType == .text.
 */
import { describe, it, expect } from 'vitest';
import type { Clip } from '../types/project';
import {
  captionGroupTargets,
  captionGroupTextClipIds,
  expandCaptionGroupTextClipIds,
} from './group';

function clip(id: string, overrides: Partial<Clip> = {}): Clip {
  return {
    id, assetId: 'a', type: 'title', trackId: 'v1',
    startFrame: 0, durationFrames: 30, inPoint: 0, outPoint: 30,
    text: 'Cue', x: 0, y: 0, width: 800, height: 200,
    rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0,
    volume: 1, muted: false,
    ...overrides,
  } as Clip;
}

describe('captionGroupTextClipIds', () => {
  it("lists a group's text clips in clip order and ignores other groups", () => {
    const clips = [
      clip('a', { captionGroupId: 'g1' }),
      clip('b', { captionGroupId: 'g2' }),
      clip('c', { captionGroupId: 'g1' }),
    ];
    expect(captionGroupTextClipIds(clips, 'g1')).toEqual(['a', 'c']);
    expect(captionGroupTextClipIds(clips, 'missing')).toEqual([]);
  });

  it('skips a non-text clip that shares the group id', () => {
    const clips = [
      clip('a', { captionGroupId: 'g1' }),
      clip('v', { captionGroupId: 'g1', type: 'video' }),
    ];
    expect(captionGroupTextClipIds(clips, 'g1')).toEqual(['a']);
  });
});

describe('captionGroupTargets', () => {
  it('returns the whole group for a grouped clip and the id alone otherwise', () => {
    const clips = [
      clip('a', { captionGroupId: 'g1' }),
      clip('b', { captionGroupId: 'g1' }),
      clip('solo'),
    ];
    expect(captionGroupTargets(clips, 'a')).toEqual(['a', 'b']);
    expect(captionGroupTargets(clips, 'solo')).toEqual(['solo']);
    expect(captionGroupTargets(clips, 'missing')).toEqual(['missing']);
  });
});

describe('expandCaptionGroupTextClipIds', () => {
  it("expands requested ids to their groups' text clips in clip order", () => {
    const clips = [
      clip('one', { captionGroupId: 'g1' }),
      clip('two', { captionGroupId: 'g2' }),
      clip('three', { captionGroupId: 'g1' }),
    ];
    expect(expandCaptionGroupTextClipIds(clips, ['three'])).toEqual(['one', 'three']);
    expect(expandCaptionGroupTextClipIds(clips, ['two', 'three'])).toEqual(['one', 'two', 'three']);
  });

  it('keeps ungrouped ids in timeline order and appends ids not on the timeline', () => {
    const clips = [clip('solo'), clip('grouped', { captionGroupId: 'g1' }), clip('tail')];
    expect(expandCaptionGroupTextClipIds(clips, ['missing', 'grouped', 'tail']))
      .toEqual(['grouped', 'tail', 'missing']);
  });

  it('treats an empty group id as ungrouped, like the stored-field sanitizer', () => {
    const clips = [clip('a', { captionGroupId: '' }), clip('b', { captionGroupId: '' })];
    expect(expandCaptionGroupTextClipIds(clips, ['a'])).toEqual(['a']);
    expect(captionGroupTargets(clips, 'a')).toEqual(['a']);
  });

  it('drops a requested non-text group member when the group has text clips', () => {
    const clips = [
      clip('text', { captionGroupId: 'g1' }),
      clip('video', { captionGroupId: 'g1', type: 'video' }),
    ];
    expect(expandCaptionGroupTextClipIds(clips, ['video'])).toEqual(['text']);
    const textless = [clip('video', { captionGroupId: 'gx', type: 'video' })];
    expect(expandCaptionGroupTextClipIds(textless, ['video'])).toEqual(['video']);
  });
});
