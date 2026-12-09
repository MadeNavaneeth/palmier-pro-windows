/**
 * Ripple refusal diagnostics: every bare-null exit of the ripple operations
 * records its specific reason (mirroring UndoRefusal for undo/redo), and the
 * next ripple attempt — successful or not — replaces it. These pin the
 * reason at each site; the surfacing (timeline notice, Agent receipts) has
 * its own suites.
 */
import { describe, expect, it } from 'vitest';
import { EditorController } from './controller';
import { createEmptyProject, type Clip, type Project, type Track } from '../types/project';

function clip(
  id: string,
  trackId: string,
  startFrame: number,
  durationFrames: number,
  linkGroupId?: string,
): Clip {
  return {
    id,
    assetId: `${id}-asset`,
    type: trackId.startsWith('a') ? 'audio' : 'video',
    trackId,
    linkGroupId,
    startFrame,
    durationFrames,
    inPoint: 0,
    outPoint: durationFrames,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 960,
    anchorY: 540,
    volume: 1,
    muted: false,
  };
}

function project(clips: Clip[], tracks?: Track[]): Project {
  const value = createEmptyProject('Ripple refusal test');
  return {
    ...value,
    timeline: {
      ...value.timeline,
      tracks: tracks || value.timeline.tracks,
      clips,
    },
  };
}

function lockedV1(name = 'Locked Video'): Track[] {
  return createEmptyProject().timeline.tracks.map((track) =>
    track.id === 'v1' ? { ...track, name, locked: true } : track,
  );
}

describe('rippleDeleteClips refusals', () => {
  it('records no-matching-clips for an unknown id', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 30)]));

    expect(controller.rippleDeleteClips(['missing'])).toBeNull();

    expect(controller.getLastRippleRefusal()).toEqual({
      code: 'no-matching-clips',
      message: 'Nothing to ripple-delete: no matching clips were found.',
      operation: 'ripple-delete-clips',
      clipIds: [],
      trackIds: [],
    });
  });

  it('records track-locked, naming the track and never the clip id', () => {
    const controller = new EditorController(project(
      [clip('protected', 'v1', 0, 30)],
      lockedV1(),
    ));

    expect(controller.rippleDeleteClips(['protected'])).toBeNull();

    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('track-locked');
    expect(refusal?.operation).toBe('ripple-delete-clips');
    expect(refusal?.message).toContain('Locked Video');
    expect(refusal?.message).not.toContain('protected');
    expect(refusal?.clipIds).toEqual(['protected']);
    expect(refusal?.trackIds).toEqual(['v1']);

    // The getter hands out a copy: mutating it must not rewrite the record.
    refusal!.clipIds.push('x');
    expect(controller.getLastRippleRefusal()?.clipIds).toEqual(['protected']);
  });

  it('clears the refusal when the same operation then succeeds', () => {
    const controller = new EditorController(project(
      [clip('protected', 'v1', 0, 30)],
      lockedV1(),
    ));
    expect(controller.rippleDeleteClips(['protected'])).toBeNull();
    expect(controller.getLastRippleRefusal()?.code).toBe('track-locked');

    controller.setTrackLocked('v1', false);
    expect(controller.rippleDeleteClips(['protected'])).not.toBeNull();
    expect(controller.getLastRippleRefusal()).toBeNull();
  });
});

describe('rippleDeleteGap refusals', () => {
  it('records invalid-range for an empty span', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));

    expect(controller.rippleDeleteGap('v1', { start: 60, end: 60 })).toBeNull();
    expect(controller.getLastRippleRefusal()).toMatchObject({
      code: 'invalid-range',
      operation: 'ripple-delete-gap',
      trackIds: ['v1'],
    });
  });

  it('records track-locked for a locked anchor track', () => {
    const controller = new EditorController(project(
      [clip('c1', 'v1', 0, 50)],
      lockedV1(),
    ));

    expect(controller.rippleDeleteGap('v1', { start: 50, end: 80 })).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('track-locked');
    expect(refusal?.message).toContain('Locked Video');
  });

  it('records track-not-found for an unknown track', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));

    expect(controller.rippleDeleteGap('nope', { start: 50, end: 80 })).toBeNull();
    expect(controller.getLastRippleRefusal()).toMatchObject({
      code: 'track-not-found',
      trackIds: ['nope'],
    });
  });

  it('records range-occupied when a clip covers the gap', () => {
    const controller = new EditorController(project([
      clip('covering', 'v1', 0, 50),
      clip('follower', 'v1', 80, 30),
    ]));

    expect(controller.rippleDeleteGap('v1', { start: 25, end: 75 })).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('range-occupied');
    expect(refusal?.clipIds).toEqual(['covering']);

    // A successful retry replaces the refusal with nothing.
    expect(controller.rippleDeleteGap('v1', { start: 50, end: 80 })).not.toBeNull();
    expect(controller.getLastRippleRefusal()).toBeNull();
  });

  it('records neighbor-clamp naming the track that would collide', () => {
    const controller = new EditorController(project([
      clip('v-early', 'v1', 0, 50),
      clip('v-late', 'v1', 80, 30),
      clip('a-early', 'a1', 0, 70),
      clip('a-late', 'a1', 90, 30),
    ]));

    expect(controller.rippleDeleteGap('v1', { start: 50, end: 80 })).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('neighbor-clamp');
    expect(refusal?.trackIds).toEqual(['a1']);
    expect(refusal?.message).toContain('Audio 1');
  });

  it('records nothing-to-shift when no clip follows the gap', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));

    expect(controller.rippleDeleteGap('v1', { start: 50, end: 80 })).toBeNull();
    expect(controller.getLastRippleRefusal()?.code).toBe('nothing-to-shift');
  });
});

describe('rippleDeleteRanges refusals', () => {
  it('records invalid-range when every range is malformed', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));

    expect(controller.rippleDeleteRanges('v1', [{ start: 40, end: 40 }])).toBeNull();
    expect(controller.getLastRippleRefusal()).toMatchObject({
      code: 'invalid-range',
      operation: 'ripple-delete-ranges',
    });
  });

  it('records track-locked for a locked anchor track', () => {
    const controller = new EditorController(project(
      [clip('c1', 'v1', 0, 50)],
      lockedV1(),
    ));

    expect(controller.rippleDeleteRanges('v1', [{ start: 10, end: 20 }])).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('track-locked');
    expect(refusal?.message).toContain('Locked Video');
    expect(refusal?.trackIds).toEqual(['v1']);
  });

  it('records track-locked naming a locked linked track the ripple must change', () => {
    const tracks = createEmptyProject().timeline.tracks.map((track) =>
      track.id === 'a1' ? { ...track, locked: true, syncLocked: false, name: 'Linked Audio' } : track,
    );
    const controller = new EditorController(project([
      clip('video', 'v1', 0, 100, 'source'),
      clip('audio', 'a1', 0, 100, 'source'),
    ], tracks));

    expect(controller.rippleDeleteRanges('v1', [{ start: 40, end: 50 }])).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('track-locked');
    expect(refusal?.message).toContain('Linked Audio');
    expect(refusal?.trackIds).toEqual(['a1']);
    expect(refusal?.clipIds).toEqual(['audio']);
  });

  it('records no-change for a range that cuts and shifts nothing, then clears on success', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));

    expect(controller.rippleDeleteRanges('v1', [{ start: 100, end: 120 }])).toBeNull();
    expect(controller.getLastRippleRefusal()?.code).toBe('no-change');

    expect(controller.rippleDeleteRanges('v1', [{ start: 10, end: 20 }])).not.toBeNull();
    expect(controller.getLastRippleRefusal()).toBeNull();
  });
});

describe('ripple trim refusals', () => {
  it('records track-locked for a trim on a locked track', () => {
    const controller = new EditorController(project(
      [clip('c1', 'v1', 0, 50)],
      lockedV1(),
    ));

    expect(controller.trimClipEdge('c1', 'right', 10, true)).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('track-locked');
    expect(refusal?.operation).toBe('ripple-trim');
    expect(refusal?.message).toContain('Locked Video');
  });

  it('records trim-clamped when extending past the source start', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 10, 50)]));

    // Dragging the left edge left by 10 with inPoint 0: no source before it.
    expect(controller.trimClipEdge('c1', 'left', -10, true)).toBeNull();
    const refusal = controller.getLastRippleRefusal();
    expect(refusal?.code).toBe('trim-clamped');
    expect(refusal?.message).toContain('before the clip');
    expect(refusal?.clipIds).toEqual(['c1']);
  });

  it('records trim-clamped when shortening past the minimum length', () => {
    const controller = new EditorController(project([clip('tiny', 'v1', 10, 1)]));

    expect(controller.trimClipEdge('tiny', 'right', -10, true)).toBeNull();
    expect(controller.getLastRippleRefusal()?.message).toContain('cannot get any shorter');
  });

  it('records clip-not-found and invalid-trim for malformed requests', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));

    expect(controller.trimClipEdge('missing', 'right', 10, true)).toBeNull();
    expect(controller.getLastRippleRefusal()?.code).toBe('clip-not-found');

    expect(controller.trimClipEdge('c1', 'right', Number.NaN, true)).toBeNull();
    expect(controller.getLastRippleRefusal()?.code).toBe('invalid-trim');
  });

  it('does not record a plain (non-ripple) trim refusal', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 10, 50)]));

    expect(controller.trimClipEdge('c1', 'left', -10, false)).toBeNull();
    expect(controller.getLastRippleRefusal()).toBeNull();
  });

  it('clears the refusal when a later ripple trim applies', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 10, 50)]));

    expect(controller.trimClipEdge('c1', 'left', -10, true)).toBeNull();
    expect(controller.getLastRippleRefusal()?.code).toBe('trim-clamped');

    expect(controller.trimClipEdge('c1', 'right', 10, true)).not.toBeNull();
    expect(controller.getLastRippleRefusal()).toBeNull();
  });
});

describe('refusal lifecycle', () => {
  it('clears on reset and on loadProject, like the history', () => {
    const controller = new EditorController(project([clip('c1', 'v1', 0, 50)]));
    expect(controller.rippleDeleteClips(['missing'])).toBeNull();
    expect(controller.getLastRippleRefusal()).not.toBeNull();

    controller.reset();
    expect(controller.getLastRippleRefusal()).toBeNull();

    expect(controller.rippleDeleteClips(['missing'])).toBeNull();
    controller.loadProject(project([clip('c2', 'v1', 0, 50)]));
    expect(controller.getLastRippleRefusal()).toBeNull();
  });
});