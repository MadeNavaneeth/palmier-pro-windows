/**
 * `nestedFramesAtRenderFrame`: the inverse of `resolveRenderTimeline`'s nest
 * map, one render (root) frame at a time.
 *
 * The forward map rebases nested keyframes INTO render frames for evaluation
 * on the resolved clip (preview compositing, export). Renderer-side title
 * rasterization draws the STORED clip, so sampling anything frame-dependent
 * inside the raster (animated text size, #539) needs the map run backward:
 * root frame -> nested-local frame. These cases pin that inverse against the
 * constructions the forward map already handles: in-point offsets, a sped
 * compound, two levels of nesting, and clips no compound reaches.
 */
import { describe, it, expect } from 'vitest';
import type { Clip, Project } from '../types/project';
import { createEmptyProject } from '../types/project';
import { nestedFramesAtRenderFrame } from './compound';

let seq = 0;
function clip(overrides: Partial<Clip>): Clip {
  seq += 1;
  return {
    id: `clip-${seq}`,
    assetId: 'v',
    type: 'video',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 90,
    inPoint: 0,
    outPoint: 90,
    x: 10,
    y: 10,
    width: 100,
    height: 60,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
    ...overrides,
  };
}

function compound(overrides: Partial<Clip>): Clip {
  return clip({
    assetId: '__compound__',
    type: 'compound',
    compoundTimelineId: 'n1',
    label: 'Nest',
    ...overrides,
  });
}

function title(id: string, overrides: Partial<Clip> = {}): Clip {
  return clip({
    id,
    assetId: '__title__',
    type: 'title',
    text: 'Nested',
    startFrame: 0,
    durationFrames: 90,
    inPoint: 0,
    outPoint: 90,
    ...overrides,
  });
}

function nestedTimeline(project: Project, _id: string, clips: Clip[], name = 'Nest') {
  return {
    tracks: project.timeline.tracks,
    playheadFrame: 0,
    name,
    clips,
  };
}

describe('nestedFramesAtRenderFrame', () => {
  it('maps root frames to nested-local frames across an in-point offset', () => {
    const project = createEmptyProject();
    project.timeline.clips = [
      compound({ id: 'nest', startFrame: 100, durationFrames: 60, inPoint: 10, outPoint: 70 }),
      title('main-title', { startFrame: 100, durationFrames: 60 }),
    ];
    project.timelines = { n1: nestedTimeline(project, 'n1', [title('nested-title')]) };

    // Root 100 is the compound head: nested frame == inPoint (10).
    expect(nestedFramesAtRenderFrame(project, 100).get('nested-title')).toBe(10);
    expect(nestedFramesAtRenderFrame(project, 105).get('nested-title')).toBe(15);
    expect(nestedFramesAtRenderFrame(project, 159).get('nested-title')).toBe(69);
    // Outside the compound window there is no nested frame, and the
    // main-timeline title is never in the map (its frame IS the root frame).
    expect(nestedFramesAtRenderFrame(project, 99).has('nested-title')).toBe(false);
    expect(nestedFramesAtRenderFrame(project, 160).has('nested-title')).toBe(false);
    expect(nestedFramesAtRenderFrame(project, 105).has('main-title')).toBe(false);
  });

  it('runs at the compound speed (2x advances two nested frames per root frame)', () => {
    const project = createEmptyProject();
    // The sped-compound state every writer produces: speed set, window left
    // self-consistent (durationFrames === outPoint - inPoint).
    project.timeline.clips = [
      compound({ id: 'nest', startFrame: 100, durationFrames: 60, inPoint: 10, outPoint: 70, speed: 2 }),
    ];
    project.timelines = {
      n1: nestedTimeline(project, 'n1', [title('nested-title', { durationFrames: 200, outPoint: 200 })]),
    };

    expect(nestedFramesAtRenderFrame(project, 100).get('nested-title')).toBe(10);
    expect(nestedFramesAtRenderFrame(project, 110).get('nested-title')).toBe(30);
    expect(nestedFramesAtRenderFrame(project, 159).get('nested-title')).toBe(128);
    expect(nestedFramesAtRenderFrame(project, 160).has('nested-title')).toBe(false);
  });

  it('composes through two levels of nesting', () => {
    const project = createEmptyProject();
    project.timeline.clips = [
      compound({ id: 'outer', startFrame: 100, durationFrames: 100, inPoint: 0, outPoint: 100 }),
    ];
    project.timelines = {
      n1: nestedTimeline(project, 'n1', [
        compound({
          id: 'inner', compoundTimelineId: 'n2', startFrame: 10, durationFrames: 50, inPoint: 5, outPoint: 55,
        }),
      ], 'Outer'),
      n2: nestedTimeline(project, 'n2', [
        title('deep-title', { durationFrames: 80, outPoint: 80 }),
      ], 'Inner'),
    };

    // Root 125 -> outer-local 25 -> inner-local 5 + (25 - 10) = 20.
    expect(nestedFramesAtRenderFrame(project, 125).get('deep-title')).toBe(20);
    expect(nestedFramesAtRenderFrame(project, 110).get('deep-title')).toBe(5);
    expect(nestedFramesAtRenderFrame(project, 159).get('deep-title')).toBe(54);
    // Before the inner compound's window (root < 110) and after it (root >= 160)
    // the deep title is not being shown, so it has no local frame.
    expect(nestedFramesAtRenderFrame(project, 109).has('deep-title')).toBe(false);
    expect(nestedFramesAtRenderFrame(project, 160).has('deep-title')).toBe(false);
  });

  it('reports nothing for trimmed-away spans, orphans, and compound-free projects', () => {
    const project = createEmptyProject();
    project.timeline.clips = [
      compound({ id: 'nest', startFrame: 0, durationFrames: 50, inPoint: 0, outPoint: 50 }),
    ];
    project.timelines = {
      n1: nestedTimeline(project, 'n1', [
        title('nested-title', { startFrame: 20, durationFrames: 30, outPoint: 50 }),
      ]),
      orphan: nestedTimeline(project, 'orphan', [title('orphan-title')], 'Orphan'),
    };

    // The title's own span starts at local 20; the compound window ends at 50.
    expect(nestedFramesAtRenderFrame(project, 10).has('nested-title')).toBe(false);
    expect(nestedFramesAtRenderFrame(project, 25).get('nested-title')).toBe(25);
    expect(nestedFramesAtRenderFrame(project, 50).has('nested-title')).toBe(false);
    expect(nestedFramesAtRenderFrame(project, 25).has('orphan-title')).toBe(false);

    const flat = createEmptyProject();
    flat.timeline.clips = [title('main-title')];
    expect(nestedFramesAtRenderFrame(flat, 10).size).toBe(0);
  });
});
