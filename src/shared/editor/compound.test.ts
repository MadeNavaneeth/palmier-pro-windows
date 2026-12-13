/**
 * Compound clips / nested sequences (upstream issue #155, slice 1).
 *
 * No upstream implementation exists at b4b1333 (verified by the orchestrator),
 * so this covers the original Windows design in shared/editor/compound.ts:
 * sanitize/narrow on load, nest/flatten round trips as one undo step each,
 * cycle/depth/dangling refusals, recursive-render equivalence with the
 * flattened timeline, and project-frame timebase mapping (including trims
 * and absolute-frame keyframe rebasing).
 */
import { describe, it, expect } from 'vitest';
import { EditorController } from './controller';
import { diagnoseTimeline } from './diagnostics';
import {
  COMPOUND_ASSET_ID,
  MAX_COMPOUND_DEPTH,
  narrowCompoundClip,
  planFlatten,
  planNest,
  resolveRenderTimeline,
  sanitizeCompoundTimelineId,
  validateCompoundGraph,
  withNarrowedCompounds,
} from './compound';
import { createEmptyProject } from '../types/project';
import type { Clip, Project } from '../types/project';
import { evaluateMotion } from '../media/motion';
import { effectiveAnimatedOpacity } from './fade';

let clipSeq = 0;

function videoClip(overrides: Partial<Clip> = {}): Clip {
  clipSeq += 1;
  return {
    id: `clip-${clipSeq}`,
    assetId: 'v',
    type: 'video',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 60,
    inPoint: 0,
    outPoint: 60,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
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

function mediaProject(): Project {
  const project = createEmptyProject();
  project.media = [{
    id: 'v',
    path: 'C:\\media\\take.mp4',
    filename: 'take.mp4',
    type: 'video',
    duration: 900,
    width: 1920,
    height: 1080,
    fileSize: 1000,
    addedAt: '2026-07-29T00:00:00.000Z',
  }];
  return project;
}

/** Two adjacent clips on v1: [0, 60) and [60, 100). */
function twoClipProject(): Project {
  const project = mediaProject();
  project.timeline.clips = [
    videoClip({ id: 'a', startFrame: 0, durationFrames: 60, inPoint: 0, outPoint: 60 }),
    videoClip({ id: 'b', startFrame: 60, durationFrames: 40, inPoint: 10, outPoint: 50 }),
  ];
  return project;
}

function sortedRenderClips(project: Project): Clip[] {
  return [...resolveRenderTimeline(project).clips]
    .sort((a, b) => a.startFrame - b.startFrame || (a.id < b.id ? -1 : 1));
}

/**
 * Render clips with the nest namespace stripped from track ids
 * (`<compound-id>/…#<track-id>` → `<track-id>`): namespacing preserves the
 * nested layer order through the flatten, so geometry/timing equivalence
 * with a flattened timeline compares modulo that prefix.
 */
function denamespaced(clips: Clip[]): Clip[] {
  return clips
    .map((clip) => {
      const hash = clip.trackId.lastIndexOf('#');
      return hash === -1 ? clip : { ...clip, trackId: clip.trackId.slice(hash + 1) };
    })
    .sort((a, b) => a.startFrame - b.startFrame || (a.id < b.id ? -1 : 1));
}

describe('sanitizeCompoundTimelineId', () => {
  it('keeps a non-empty string and drops everything else', () => {
    expect(sanitizeCompoundTimelineId('abc')).toBe('abc');
    expect(sanitizeCompoundTimelineId('')).toBeUndefined();
    expect(sanitizeCompoundTimelineId(42)).toBeUndefined();
    expect(sanitizeCompoundTimelineId(null)).toBeUndefined();
    expect(sanitizeCompoundTimelineId(undefined)).toBeUndefined();
  });
});

describe('narrowCompoundClip', () => {
  it('strips the field from non-compound clips and keeps clean ones untouched', () => {
    const plain = videoClip({ id: 'plain' });
    expect(narrowCompoundClip(plain)).toBe(plain);
    const tainted = videoClip({ id: 'tainted', compoundTimelineId: 'x' as unknown as undefined });
    const narrowed = narrowCompoundClip(tainted);
    expect(narrowed).not.toBe(tainted);
    expect('compoundTimelineId' in narrowed).toBe(false);
  });

  it('keeps valid and dangling-but-well-formed references, drops hostile ones', () => {
    const valid = videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'nested-1' });
    expect(narrowCompoundClip(valid)).toBe(valid);
    // Dangling is kept: render skips it and diagnostics reports it, so a load
    // never destroys meaning.
    const dangling = videoClip({ id: 'd', type: 'compound', compoundTimelineId: 'gone' });
    expect(narrowCompoundClip(dangling)).toBe(dangling);
    const hostile = videoClip({ id: 'e', type: 'compound', compoundTimelineId: 42 as unknown as string });
    const narrowed = narrowCompoundClip(hostile);
    expect('compoundTimelineId' in narrowed).toBe(false);
  });
});

describe('withNarrowedCompounds', () => {
  it('narrows hostile fields on the main and nested timelines', () => {
    const project = twoClipProject();
    project.timeline.clips = [
      videoClip({ id: 'tainted', compoundTimelineId: 'x' as unknown as undefined }),
    ];
    project.timelines = {
      nested: {
        tracks: project.timeline.tracks,
        clips: [videoClip({ id: 'inner-tainted', compoundTimelineId: 7 as unknown as string })],
        playheadFrame: 0,
      },
    };
    const narrowed = withNarrowedCompounds(project);
    expect(narrowed).not.toBe(project);
    expect('compoundTimelineId' in narrowed.timeline.clips[0]).toBe(false);
    expect('compoundTimelineId' in narrowed.timelines!.nested.clips[0]).toBe(false);
  });

  it('returns the project untouched when clean', () => {
    const project = twoClipProject();
    expect(withNarrowedCompounds(project)).toBe(project);
  });
});

describe('planNest', () => {
  it('moves clips verbatim into a sub-timeline behind one compound clip', () => {
    const project = twoClipProject();
    const { project: next, receipt } = planNest(project, ['a', 'b'], { name: 'Intro' });
    expect(receipt.timelineName).toBe('Intro');
    expect(receipt.nestedClipIds).toEqual(expect.arrayContaining(['a', 'b']));
    expect(receipt.startFrame).toBe(0);
    expect(receipt.durationFrames).toBe(100);
    expect(next.timeline.clips).toHaveLength(1);

    const compound = next.timeline.clips[0];
    expect(compound.type).toBe('compound');
    expect(compound.assetId).toBe(COMPOUND_ASSET_ID);
    expect(compound.compoundTimelineId).toBe(receipt.timelineId);
    expect(compound.startFrame).toBe(0);
    expect(compound.durationFrames).toBe(100);
    expect(compound.inPoint).toBe(0);
    expect(compound.outPoint).toBe(100);

    const nested = next.timelines![receipt.timelineId];
    expect(nested.name).toBe('Intro');
    expect(nested.clips.map((clip) => clip.id).sort()).toEqual(['a', 'b']);
    // Inner content is rebased to the nested origin.
    expect(nested.clips.find((clip) => clip.id === 'a')?.startFrame).toBe(0);
    expect(nested.clips.find((clip) => clip.id === 'b')?.startFrame).toBe(60);
  });

  it('rebases absolute-frame keyframe tracks with the move', () => {
    const project = mediaProject();
    project.timeline.clips = [
      videoClip({
        id: 'k',
        startFrame: 40,
        durationFrames: 60,
        inPoint: 0,
        outPoint: 60,
        motionX: [{ frame: 40, value: 0 }, { frame: 100, value: 80 }],
      }),
    ];
    const { project: next, receipt } = planNest(project, ['k']);
    const inner = next.timelines![receipt.timelineId].clips[0];
    expect(inner.startFrame).toBe(0);
    expect(inner.motionX).toEqual([{ frame: 0, value: 0 }, { frame: 60, value: 80 }]);
    // Resolution shifts them back to absolute main-timeline frames.
    const resolved = resolveRenderTimeline(next).clips[0];
    expect(resolved.motionX).toEqual([{ frame: 40, value: 0 }, { frame: 100, value: 80 }]);
    expect(resolved.startFrame).toBe(40);
  });

  it('rebases opacityTrack on nest and resolution (siblings unchanged)', () => {
    const project = mediaProject();
    project.timeline.clips = [
      videoClip({
        id: 'k',
        startFrame: 40,
        durationFrames: 60,
        inPoint: 0,
        outPoint: 60,
        motionX: [{ frame: 40, value: 0 }, { frame: 100, value: 80 }],
        volumeDb: [{ frame: 40, value: 0 }, { frame: 100, value: -12 }],
        opacityTrack: [{ frame: 40, value: 0.2 }, { frame: 100, value: 0.8 }],
      }),
    ];
    const { project: next, receipt } = planNest(project, ['k']);
    const inner = next.timelines![receipt.timelineId].clips[0]!;
    // Inner timeline: every absolute-frame track rebased by -40.
    expect(inner.opacityTrack).toEqual([{ frame: 0, value: 0.2 }, { frame: 60, value: 0.8 }]);
    expect(inner.motionX).toEqual([{ frame: 0, value: 0 }, { frame: 60, value: 80 }]);
    expect(inner.volumeDb).toEqual([{ frame: 0, value: 0 }, { frame: 60, value: -12 }]);

    // Resolution shifts it back to absolute main-timeline frames.
    const resolved = resolveRenderTimeline(next).clips[0]!;
    expect(resolved.opacityTrack).toEqual([{ frame: 40, value: 0.2 }, { frame: 100, value: 0.8 }]);
    expect(resolved.motionX).toEqual([{ frame: 40, value: 0 }, { frame: 100, value: 80 }]);

    // Evaluation equivalence: nested opacity at root frame T equals the
    // inner evaluation at the mapped local frame (T - compound start).
    // (100 is the clip's exclusive end, where the fade gate is legitimately 0.)
    for (const rootFrame of [40, 55, 70, 99]) {
      const localFrame = rootFrame - 40;
      expect(evaluateMotion(resolved.opacityTrack, rootFrame))
        .toBeCloseTo(evaluateMotion(inner.opacityTrack, localFrame)!, 10);
      expect(effectiveAnimatedOpacity(resolved, rootFrame))
        .toBeCloseTo(evaluateMotion(inner.opacityTrack, localFrame)!, 10);
    }
    // Mid-ramp spot check, independent of interpolation above.
    expect(effectiveAnimatedOpacity(resolved, 70)).toBeCloseTo(0.5, 10);
  });

  it('keeps rebased negative opacity frames through an fps rescale (PR #184 follow-up)', () => {
    // A fade that starts before the nest point rebases to a negative frame
    // inside the sub-timeline; an fps change must scale that point, not
    // clamp it to 0 and change the ramp.
    const project = mediaProject();
    project.timeline.clips = [
      videoClip({
        id: 'k',
        startFrame: 40,
        durationFrames: 60,
        inPoint: 0,
        outPoint: 60,
        opacityTrack: [{ frame: 0, value: 0 }, { frame: 100, value: 1 }],
      }),
    ];
    const { project: nested, receipt } = planNest(project, ['k']);
    const inner = nested.timelines![receipt.timelineId].clips[0]!;
    expect(inner.opacityTrack).toEqual([{ frame: -40, value: 0 }, { frame: 60, value: 1 }]);

    const controller = new EditorController();
    controller.loadProject(nested);
    controller.applyProjectSettings({ fps: 60 });
    const after = controller.getProject();

    const scaledInner = after.timelines![receipt.timelineId].clips[0]!;
    expect(scaledInner.opacityTrack).toEqual([{ frame: -80, value: 0 }, { frame: 120, value: 1 }]);
    const resolved = resolveRenderTimeline(after).clips[0]!;
    expect(resolved.opacityTrack).toEqual([{ frame: 0, value: 0 }, { frame: 200, value: 1 }]);
    expect(effectiveAnimatedOpacity(resolved, 80)).toBeCloseTo(0.4, 10);
  });

  it('scales opacityTrack frames through a sped-up compound window', () => {
    // Hand-built sped compound (see compound-speed.test.ts): speed 2, window
    // [0,100) satisfies duration === out-in while frameScale is 1/2.
    const leaf = videoClip({
      id: 'leaf',
      startFrame: 0,
      durationFrames: 200,
      inPoint: 0,
      outPoint: 200,
      opacityTrack: [{ frame: 0, value: 0 }, { frame: 200, value: 1 }],
      motionX: [{ frame: 0, value: 0 }, { frame: 200, value: 400 }],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 20,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      speed: 2,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'leaf');
    expect(resolved).toBeDefined();
    // frameScale 1/2, frameOffset = startFrame - inPoint/speed = 20.
    expect(resolved!.opacityTrack).toEqual([{ frame: 20, value: 0 }, { frame: 120, value: 1 }]);
    expect(resolved!.motionX).toEqual([{ frame: 20, value: 0 }, { frame: 120, value: 400 }]);
    // Root T=70 -> local 100 (20 + (70-20)*2); both evaluate to 0.5.
    expect(evaluateMotion(resolved!.opacityTrack, 70))
      .toBeCloseTo(evaluateMotion(leaf.opacityTrack, 100)!, 10);
    expect(evaluateMotion(resolved!.opacityTrack, 70)).toBeCloseTo(0.5, 10);
  });

  it('rounds the complete frame mapping for a fractional sped window offset', () => {
    // speed 2, window [1,101) at startFrame 20: frameOffset = 20 - 1/2 = 19.5.
    // Points go through round(scale*frame + offset) like nestFrame; rounding
    // the scaled frame before adding 19.5 left fractional keyframes and read
    // 0.5 at the root frame whose local frame is already 3.
    const leaf = videoClip({
      id: 'leaf',
      startFrame: 0,
      durationFrames: 200,
      inPoint: 0,
      outPoint: 200,
      opacityTrack: [{ frame: 1, value: 0 }, { frame: 3, value: 1 }],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 20,
      durationFrames: 100,
      inPoint: 1,
      outPoint: 101,
      speed: 2,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'leaf');
    expect(resolved).toBeDefined();
    expect(resolved!.opacityTrack).toEqual([{ frame: 20, value: 0 }, { frame: 21, value: 1 }]);
    // Root 21 maps to local 3, whose opacity is already 1.
    expect(evaluateMotion(resolved!.opacityTrack, 21)).toBe(1);

    const { project: flat } = planFlatten(project, 'outer');
    expect(flat.timeline.clips.find((clip) => clip.id === 'leaf')!.opacityTrack)
      .toEqual([{ frame: 20, value: 0 }, { frame: 21, value: 1 }]);
  });

  it('folds collapsed opacity points into static opacity instead of a one-point track', () => {
    // speed 4 maps the leaf's (0,0),(1,1) points onto root frame 20 twice. A
    // one-point track is deleted by sanitizeOpacityTrack on load, which would
    // silently replace the animated 1 with the leaf's static 0.2.
    const leaf = videoClip({
      id: 'leaf',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      opacity: 0.2,
      opacityTrack: [{ frame: 0, value: 0 }, { frame: 1, value: 1 }],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 20,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      speed: 4,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'leaf')!;
    // The ramp collapses to the two frames it spans, so the sanitizer keeps
    // it and the root frame past the fold reads 1, not the static 0.2.
    expect(resolved.opacityTrack).toEqual([{ frame: 20, value: 0 }, { frame: 21, value: 1 }]);
    expect(resolved.opacity).toBe(0.2);
    expect(effectiveAnimatedOpacity(resolved, 20)).toBeCloseTo(0, 10);
    expect(effectiveAnimatedOpacity(resolved, 21)).toBeCloseTo(1, 10);

    // Survives the load-time narrowing that would delete a one-point track.
    const { project: flat } = planFlatten(project, 'outer');
    const controller = new EditorController();
    controller.loadProject(flat);
    const loaded = controller.getProject().timeline.clips.find((clip) => clip.id === 'leaf')!;
    expect(loaded.opacityTrack).toEqual([{ frame: 20, value: 0 }, { frame: 21, value: 1 }]);
    expect(effectiveAnimatedOpacity(loaded, 21)).toBeCloseTo(1, 10);

    // A fade-OUT folds to (last frame, 1), (last frame + 1, 0) rather than a
    // constant 0, so the clip stays visible for its whole render span.
    const fadeOutLeaf = videoClip({
      id: 'fade-out',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      opacity: 0.2,
      opacityTrack: [{ frame: 100, value: 1 }, { frame: 101, value: 0 }],
    });
    const fadeOutProject: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [fadeOutLeaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const fadeOut = resolveRenderTimeline(fadeOutProject).clips.find((clip) => clip.id === 'fade-out')!;
    expect(fadeOut.opacityTrack).toEqual([{ frame: 45, value: 1 }, { frame: 46, value: 0 }]);
    expect(effectiveAnimatedOpacity(fadeOut, 30)).toBeCloseTo(1, 10);
  });

  it('preserves pre-collapse motion and volume values for a sped window', () => {
    // speed 4 folds both (80,*) and (81,*) onto root frame 40. A last-value
    // singleton would read 100 at root 30; the value the renderer shows at 40
    // is the sample at local 80, and the run's last value lands one frame on.
    const leaf = videoClip({
      id: 'leaf',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      motionX: [{ frame: 80, value: 0 }, { frame: 81, value: 100 }],
      volumeDb: [{ frame: 80, value: -20 }, { frame: 81, value: 0 }],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 20,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      speed: 4,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'leaf')!;
    expect(resolved.motionX).toEqual([{ frame: 40, value: 0 }, { frame: 41, value: 100 }]);
    expect(resolved.volumeDb).toEqual([{ frame: 40, value: -20 }, { frame: 41, value: 0 }]);
    expect(evaluateMotion(resolved.motionX, 30)).toBe(0);
    expect(evaluateMotion(resolved.motionX, 41)).toBe(100);
  });

  it('samples the frame after a folded run instead of restoring its last value', () => {
    // CodeRabbit #184: speed 4 from frame 20 folds (2,0),(3,0) onto root 21
    // and (10,1) onto 23. The fold sample at 21 is the local-4 value (1/7);
    // the inserted point at 22 must be the local-8 value (5/7), not the
    // run's last value 0, which would punch a transparent frame into a fade.
    const leaf = videoClip({
      id: 'leaf',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      opacityTrack: [{ frame: 2, value: 0 }, { frame: 3, value: 0 }, { frame: 10, value: 1 }],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 20,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      speed: 4,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'leaf')!;
    expect(resolved.opacityTrack!.map((point) => point.frame)).toEqual([20, 21, 22, 23]);
    expect(evaluateMotion(resolved.opacityTrack, 21)).toBeCloseTo(1 / 7, 10);
    expect(evaluateMotion(resolved.opacityTrack, 22)).toBeCloseTo(5 / 7, 10);
    expect(evaluateMotion(resolved.opacityTrack, 23)).toBeCloseTo(1, 10);
    // And it equals the inner track evaluated at the inverse-mapped locals.
    expect(evaluateMotion(resolved.opacityTrack, 22))
      .toBeCloseTo(evaluateMotion(leaf.opacityTrack, 8)!, 10);
  });

  it('samples the frame before a folded run instead of restoring its first value', () => {
    // Symmetric case: (-8,1) lands on root 18, the (2,0),(3,0) run folds
    // onto 21, and root 20 inverse-maps to local 0, where the falling
    // segment (-8,1)->(2,0) reads 0.2 - not the run's first value 0.
    const leaf = videoClip({
      id: 'leaf',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      opacityTrack: [
        { frame: -8, value: 1 },
        { frame: 2, value: 0 },
        { frame: 3, value: 0 },
        { frame: 10, value: 1 },
      ],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 20,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      speed: 4,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'leaf')!;
    expect(resolved.opacityTrack!.map((point) => point.frame)).toEqual([18, 20, 21, 22, 23]);
    expect(evaluateMotion(resolved.opacityTrack, 20)).toBeCloseTo(0.2, 10);
    expect(evaluateMotion(resolved.opacityTrack, 21)).toBeCloseTo(1 / 7, 10);
    expect(evaluateMotion(resolved.opacityTrack, 22)).toBeCloseTo(5 / 7, 10);
  });

  it('does not fold a V-shaped opacity run that hides an interior peak', () => {
    // Equal endpoints (0 and 0) with an interior 1; folding to a constant 0
    // would make the clip invisible at root frame 0, where it renders 1.
    const leaf = videoClip({
      id: 'v-shape',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      opacity: 0.2,
      opacityTrack: [{ frame: -1, value: 0 }, { frame: 0, value: 1 }, { frame: 1, value: 0 }],
    });
    const compound = videoClip({
      id: 'outer',
      type: 'compound',
      assetId: COMPOUND_ASSET_ID,
      compoundTimelineId: 'leaf-tl',
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
      speed: 4,
    });
    const tracks = mediaProject().timeline.tracks;
    const base = mediaProject();
    const project: Project = {
      ...base,
      timeline: { ...base.timeline, clips: [compound] },
      timelines: {
        'leaf-tl': { tracks, clips: [leaf], playheadFrame: 0, name: 'Leaf' },
      },
    };
    const resolved = resolveRenderTimeline(project).clips.find((clip) => clip.id === 'v-shape')!;
    expect(resolved.opacityTrack).toEqual([
      { frame: -1, value: 0 },
      { frame: 0, value: 1 },
      { frame: 1, value: 0 },
    ]);
    expect(effectiveAnimatedOpacity(resolved, 0)).toBeCloseTo(1, 10);

    const { project: flat } = planFlatten(project, 'outer');
    const controller = new EditorController();
    controller.loadProject(flat);
    const loaded = controller.getProject().timeline.clips.find((clip) => clip.id === 'v-shape')!;
    expect(loaded.opacityTrack).toEqual([
      { frame: -1, value: 0 },
      { frame: 0, value: 1 },
      { frame: 1, value: 0 },
    ]);
    expect(effectiveAnimatedOpacity(loaded, 0)).toBeCloseTo(1, 10);
  });

  it('restores opacityTrack frames exactly on flatten', () => {
    const project = mediaProject();
    project.timeline.clips = [
      videoClip({
        id: 'k',
        startFrame: 40,
        durationFrames: 60,
        inPoint: 0,
        outPoint: 60,
        opacityTrack: [{ frame: 40, value: 0.2 }, { frame: 100, value: 0.8 }],
      }),
    ];
    const nested = planNest(project, ['k']).project;
    const compoundId = nested.timeline.clips[0]!.id;
    const { project: flat } = planFlatten(nested, compoundId);
    expect(flat.timeline.clips.find((clip) => clip.id === 'k')!.opacityTrack)
      .toEqual([{ frame: 40, value: 0.2 }, { frame: 100, value: 0.8 }]);
  });

  it('auto-includes linked partners and refuses bad selections', () => {
    const project = mediaProject();
    project.timeline.clips = [
      videoClip({ id: 'v', startFrame: 0, durationFrames: 60, inPoint: 0, outPoint: 60, linkGroupId: 'g' }),
      { ...videoClip({ id: 'au', type: 'audio', trackId: 'a1' }), linkGroupId: 'g' },
    ];
    const { receipt } = planNest(project, ['v']);
    expect(receipt.nestedClipIds).toEqual(expect.arrayContaining(['v', 'au']));

    expect(() => planNest(project, [])).toThrow(/at least one clip/);
    expect(() => planNest(project, ['ghost'])).toThrow(/not found/);
  });

  it('refuses clips on locked tracks and over-deep nests', () => {
    const project = twoClipProject();
    project.timeline.tracks = project.timeline.tracks.map((track) =>
      (track.id === 'v1' ? { ...track, locked: true } : track));
    expect(() => planNest(project, ['a'])).toThrow(/locked/);
  });

  it('nests compounds up to the depth cap, then refuses', () => {
    let project = twoClipProject();
    for (let level = 0; level < MAX_COMPOUND_DEPTH; level += 1) {
      const ids = project.timeline.clips.map((clip) => clip.id);
      project = planNest(project, ids).project;
    }
    const ids = project.timeline.clips.map((clip) => clip.id);
    expect(() => planNest(project, ids)).toThrow(/past the maximum/);
  });

  it('truncates over-long sequence names', () => {
    const { receipt } = planNest(twoClipProject(), ['a'], { name: `x`.repeat(200) });
    expect(receipt.timelineName).toHaveLength(120);
  });
});

describe('planFlatten', () => {
  it('restores nested content at its rendered position', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    const compoundId = nested.timeline.clips[0].id;
    const { project: flat, receipt } = planFlatten(nested, compoundId);
    expect(receipt.compoundClipId).toBe(compoundId);
    expect(receipt.restoredClipIds).toEqual(expect.arrayContaining(['a', 'b']));
    expect(flat.timelines).toBeUndefined();
    const byId = new Map(flat.timeline.clips.map((clip) => [clip.id, clip]));
    expect(byId.get('a')?.startFrame).toBe(0);
    expect(byId.get('b')?.startFrame).toBe(60);
    // Round trip is exact (clip order aside: flatten appends at the end).
    const before = [...twoClipProject().timeline.clips].sort((a, b) => (a.id < b.id ? -1 : 1));
    const after = [...flat.timeline.clips].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(after).toEqual(before);
  });

  it('keeps the nested timeline while another compound still references it', () => {
    const ctrl = new EditorController(twoClipProject());
    const first = ctrl.nestClips(['a', 'b']);
    ctrl.copyClips([first.compoundClipId]);
    const pasted = ctrl.pasteClips({ startFrame: 200 });
    expect(pasted).toHaveLength(1);
    // Both compounds share one timeline id.
    const ids = new Set(ctrl.getClips().map((clip) => clip.compoundTimelineId));
    expect(ids.size).toBe(1);

    ctrl.flattenCompound(first.compoundClipId);
    const survivor = ctrl.getClips().find((clip) => clip.type === 'compound');
    expect(survivor).toBeDefined();
    expect(ctrl.getProject().timelines?.[survivor!.compoundTimelineId!]).toBeDefined();
    // The survivor still renders its content.
    expect(resolveRenderTimeline(ctrl.getProject()).clips.length).toBeGreaterThan(0);
  });

  it('refuses unknown, non-compound, dangling, and window-invalid compounds', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    expect(() => planFlatten(nested, 'ghost')).toThrow(/not found/);
    expect(() => planFlatten(twoClipProject(), 'a')).toThrow(/not a compound/);

    const dangling: Project = {
      ...twoClipProject(),
      timeline: {
        ...twoClipProject().timeline,
        clips: [videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'gone' })],
      },
    };
    expect(() => planFlatten(dangling, 'c')).toThrow(/no longer exists/);

    const broken: Project = structuredClone(nested);
    const compound = broken.timeline.clips[0];
    compound.outPoint = compound.inPoint;
    compound.durationFrames = 0;
    expect(() => planFlatten(broken, compound.id)).toThrow(/invalid nested window/);
  });
});

describe('nest/flatten undo discipline', () => {
  it('nests as exactly one undo step', () => {
    const ctrl = new EditorController(twoClipProject());
    expect(ctrl.canUndo()).toBe(false);
    const before = structuredClone(ctrl.getProject());
    ctrl.nestClips(['a', 'b']);
    expect(ctrl.getClips()).toHaveLength(1);
    expect(ctrl.canUndo()).toBe(true);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.canUndo()).toBe(false);
    expect(ctrl.getProject().timeline.clips).toEqual(before.timeline.clips);
    expect(ctrl.getProject().timelines).toEqual(before.timelines);
  });

  it('flattens as exactly one undo step', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    const ctrl = new EditorController(nested);
    const compoundId = ctrl.getClips()[0].id;
    ctrl.flattenCompound(compoundId);
    expect(ctrl.getClips()).toHaveLength(2);
    expect(ctrl.undo()).toBe(true);
    expect(ctrl.canUndo()).toBe(false);
    expect(ctrl.getClips()).toHaveLength(1);
    expect(ctrl.getClips()[0].id).toBe(compoundId);
  });

  it('leaves history untouched when nest is refused', () => {
    const ctrl = new EditorController(twoClipProject());
    expect(() => ctrl.nestClips(['ghost'])).toThrow();
    expect(ctrl.canUndo()).toBe(false);
  });
});

describe('validateCompoundGraph', () => {
  it('accepts projects without compounds', () => {
    expect(validateCompoundGraph(twoClipProject())).toEqual([]);
  });

  it('reports dangling references', () => {
    const project = twoClipProject();
    project.timeline.clips = [videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'gone' })];
    const errors = validateCompoundGraph(project);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('gone');
  });

  it('reports a missing reference on a compound clip', () => {
    const project = twoClipProject();
    project.timeline.clips = [videoClip({ id: 'c', type: 'compound' })];
    expect(validateCompoundGraph(project)[0]).toContain('no nested timeline reference');
  });

  it('reports direct and transitive cycles', () => {
    const tracks = twoClipProject().timeline.tracks;
    const project = twoClipProject();
    project.timelines = {
      n1: {
        tracks,
        clips: [videoClip({ id: 'to-n2', type: 'compound', compoundTimelineId: 'n2' })],
        playheadFrame: 0,
      },
      n2: {
        tracks,
        clips: [videoClip({ id: 'to-n1', type: 'compound', compoundTimelineId: 'n1' })],
        playheadFrame: 0,
      },
    };
    project.timeline.clips = [videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'n1' })];
    const errors = validateCompoundGraph(project);
    expect(errors.some((error) => error.includes('cycle'))).toBe(true);
  });

  it('reports chains past the depth cap', () => {
    let project = twoClipProject();
    for (let level = 0; level < MAX_COMPOUND_DEPTH; level += 1) {
      const ids = project.timeline.clips.map((clip) => clip.id);
      project = planNest(project, ids).project;
    }
    // One more level by hand (the planner refuses it): splice a compound
    // around the current one.
    const tracks = project.timeline.tracks;
    const innerId = 'hand-deep';
    const outer = videoClip({
      id: 'outer',
      type: 'compound',
      compoundTimelineId: innerId,
      startFrame: 0,
      durationFrames: 100,
      inPoint: 0,
      outPoint: 100,
    });
    const current = project.timeline.clips[0];
    project = {
      ...project,
      timeline: { ...project.timeline, clips: [outer] },
      timelines: {
        ...project.timelines,
        [innerId]: { tracks, clips: [current], playheadFrame: 0, name: 'Deep' },
      },
    };
    const errors = validateCompoundGraph(project);
    expect(errors.some((error) => error.includes('past the maximum'))).toBe(true);
  });
});

describe('resolveRenderTimeline', () => {
  it('returns the timeline untouched when there is nothing nested', () => {
    const project = twoClipProject();
    expect(resolveRenderTimeline(project)).toBe(project.timeline);
  });

  it('renders a compound exactly like its flattened content', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    const compoundId = nested.timeline.clips[0].id;
    const flat = planFlatten(nested, compoundId).project;
    expect(denamespaced(resolveRenderTimeline(nested).clips))
      .toEqual(denamespaced(resolveRenderTimeline(flat).clips));
    // Layer order and visibility survive the namespacing too (distinct
    // shapes: the resolved nest carries both the emptied main track and its
    // namespaced inner twin, and consumers key tracks by id and sort by
    // `order`, not array position).
    const trackShape = (project: Project) => [...new Set(
      resolveRenderTimeline(project)
        .tracks.map((track) => [track.order, track.visible, track.type].join(':')),
    )].sort();
    expect(trackShape(nested)).toEqual(trackShape(flat));
  });

  it('maps nested frames through the compound window, including trims', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    const compound = nested.timeline.clips[0];
    // Trim 10 frames off the head: the window slides, content stays put.
    const trimmed: Project = {
      ...nested,
      timeline: {
        ...nested.timeline,
        clips: [{
          ...compound,
          startFrame: compound.startFrame + 10,
          durationFrames: compound.durationFrames - 10,
          inPoint: compound.inPoint + 10,
        }],
      },
    };
    const resolved = sortedRenderClips(trimmed);
    // Clip 'a' loses its first 10 frames; clip 'b' is untouched.
    expect(resolved.find((clip) => clip.id === 'a')?.startFrame).toBe(10);
    expect(resolved.find((clip) => clip.id === 'a')?.durationFrames).toBe(50);
    expect(resolved.find((clip) => clip.id === 'a')?.inPoint).toBe(10);
    expect(resolved.find((clip) => clip.id === 'b')?.startFrame).toBe(60);
  });

  it('composes the outer transform onto nested content', () => {
    const project = mediaProject();
    project.timeline.clips = [videoClip({ id: 'inner', x: 10, y: 20, scaleX: 2, opacity: 0.5 })];
    const nested = planNest(project, ['inner']).project;
    const composed: Project = {
      ...nested,
      timeline: {
        ...nested.timeline,
        clips: nested.timeline.clips.map((clip) => ({
          ...clip,
          x: 5,
          y: 7,
          scaleX: 3,
          scaleY: 3,
          rotation: 90,
          opacity: 0.5,
        })),
      },
    };
    const resolved = resolveRenderTimeline(composed).clips[0];
    expect(resolved.x).toBe(15);
    expect(resolved.y).toBe(27);
    expect(resolved.scaleX).toBe(6);
    expect(resolved.rotation).toBe(90);
    expect(resolved.opacity).toBeCloseTo(0.25, 10);
  });

  it('resolves cycles, dangling references, and over-deep chains to nothing', () => {
    const tracks = twoClipProject().timeline.tracks;
    const dangling = twoClipProject();
    dangling.timeline.clips = [videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'gone' })];
    expect(resolveRenderTimeline(dangling).clips).toEqual([]);

    const cyclic = twoClipProject();
    cyclic.timelines = {
      n1: {
        tracks,
        clips: [videoClip({ id: 'to-n2', type: 'compound', compoundTimelineId: 'n2' })],
        playheadFrame: 0,
      },
      n2: {
        tracks,
        clips: [videoClip({ id: 'to-n1', type: 'compound', compoundTimelineId: 'n1' })],
        playheadFrame: 0,
      },
    };
    cyclic.timeline.clips = [videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'n1' })];
    expect(resolveRenderTimeline(cyclic).clips).toEqual([]);

    // A window-invalid compound (out before in) renders nothing, not a throw.
    const broken = planNest(twoClipProject(), ['a', 'b']).project;
    broken.timeline.clips[0].outPoint = broken.timeline.clips[0].inPoint;
    expect(resolveRenderTimeline(broken).clips).toEqual([]);
  });

  it('keeps other clips rendering when one compound dangles', () => {
    const project = twoClipProject();
    project.timeline.clips = [
      ...project.timeline.clips,
      videoClip({
        id: 'ghost',
        type: 'compound',
        compoundTimelineId: 'gone',
        startFrame: 200,
        durationFrames: 10,
        inPoint: 0,
        outPoint: 10,
      }),
    ];
    const resolved = sortedRenderClips(project).map((clip) => clip.id);
    expect(resolved).toEqual(['a', 'b']);
  });
});

describe('compound persistence and load narrowing', () => {
  it('round-trips nested timelines through JSON unchanged', () => {
    const nested = planNest(twoClipProject(), ['a', 'b'], { name: 'Intro' }).project;
    const restored = EditorController.deserialize(JSON.stringify(nested)).getProject();
    expect(restored.timelines).toEqual(nested.timelines);
    expect(restored.timeline.clips).toEqual(nested.timeline.clips);
  });

  it('narrows hostile compound fields on load instead of throwing', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    const hostile = structuredClone(nested);
    hostile.timeline.clips[0].compoundTimelineId = 42 as unknown as string;
    const ctrl = new EditorController(hostile);
    expect('compoundTimelineId' in ctrl.getClips()[0]).toBe(false);
    // A narrowed compound resolves to nothing rather than crashing render.
    expect(resolveRenderTimeline(ctrl.getProject()).clips).toEqual([]);
  });
});

describe('compound diagnostics', () => {
  it('does not flag a healthy compound as missing media', () => {
    const nested = planNest(twoClipProject(), ['a', 'b']).project;
    // The inner clips still reference library media, so the only question is
    // whether the compound itself false-positives.
    const codes = diagnoseTimeline(nested).map((issue) => issue.code);
    expect(codes).not.toContain('missing-media');
    expect(codes).not.toContain('compound-invalid');
  });

  it('reports a dangling compound reference as a compound error', () => {
    const project = twoClipProject();
    project.timeline.clips = [videoClip({ id: 'c', type: 'compound', compoundTimelineId: 'gone' })];
    const issues = diagnoseTimeline(project);
    const flagged = issues.filter((issue) => issue.code === 'compound-invalid');
    expect(flagged).toHaveLength(1);
    expect(flagged[0].severity).toBe('error');
    expect(flagged[0].message).toContain('gone');
  });
});

describe('compound trim headroom', () => {
  it('caps right-edge extension at the nested content end', () => {
    const ctrl = new EditorController(planNest(twoClipProject(), ['a', 'b']).project);
    const compoundId = ctrl.getClips()[0].id;
    // Nested content is 100 frames; the compound already spans all of it.
    expect(ctrl.trimClipEdge(compoundId, 'right', 50)).toBeNull();
    expect(ctrl.getClips()[0].durationFrames).toBe(100);
  });
});
