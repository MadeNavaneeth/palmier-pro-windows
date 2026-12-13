/**
 * Nested title/shape raster coverage (upstream issue #155, slice 2).
 *
 * Preview always composites the whole project from the root, so the
 * renderer must hand the compositor box-content bitmaps for title/shape
 * clips living inside nested timelines too — keyed by clip id, exactly like
 * main-timeline ones. Stubs OffscreenCanvas like the title/shape cache
 * tests do.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Clip, Project } from '../../shared/types/project';
import { createEmptyProject } from '../../shared/types/project';
import { visibleTitleRasters, rasterizeTitle, clearTitleRasterCache } from './title-raster-cache';
import { visibleShapeRasters, clearShapeRasterCache } from './shape-raster-cache';
import { resolveRenderTimeline } from '../../shared/editor/compound';
import { titleTextScaleAt, titleFontSizeExpression } from '../../shared/editor/title';

class FakeContext {
  font = '';
  fillStyle = '';
  strokeStyle = '';
  textAlign = 'center';
  textBaseline = 'middle';
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  lineWidth = 0;
  lineJoin = 'miter';
  lineCap = 'butt';
  filter = 'none';
  save(): void {}
  restore(): void {}
  clearRect(): void {}
  fillRect(): void {}
  fillText(): void {}
  strokeText(): void {}
  drawImage(): void {}
  transform(): void {}
  beginPath(): void {}
  rect(): void {}
  ellipse(): void {}
  moveTo(): void {}
  lineTo(): void {}
  fill(): void {}
  stroke(): void {}
  measureText() {
    return { width: 40 };
  }
  getImageData(x: number, y: number, w: number, h: number) {
    return { data: new Uint8ClampedArray(Math.max(0, w) * Math.max(0, h) * 4) };
  }
}

class FakeOffscreenCanvas {
  width: number;
  height: number;
  readonly ctx = new FakeContext();
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return this.ctx;
  }
}

beforeEach(() => {
  clearTitleRasterCache();
  clearShapeRasterCache();
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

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

function projectWithNest(): Project {
  const project = createEmptyProject();
  project.timeline.clips = [
    clip({ id: 'main-title', assetId: '__title__', type: 'title', text: 'Main', startFrame: 0, durationFrames: 90 }),
    clip({
      id: 'nest', assetId: '__compound__', type: 'compound', compoundTimelineId: 'n1',
      startFrame: 0, durationFrames: 90, inPoint: 0, outPoint: 90, label: 'Nest',
    }),
  ];
  project.timelines = {
    n1: {
      tracks: project.timeline.tracks,
      playheadFrame: 0,
      name: 'Nest',
      clips: [
        clip({
          id: 'nested-title', assetId: '__title__', type: 'title', text: 'Nested',
          startFrame: 0, durationFrames: 90,
        }),
        clip({
          id: 'nested-shape', assetId: '__shape__', type: 'shape', shapeKind: 'rect',
          shapeStrokeColor: '#ffffff', shapeStrokeWidth: 4,
          startFrame: 0, durationFrames: 90,
        }),
      ],
    },
  };
  return project;
}

describe('nested raster coverage', () => {
  it('rasterizes nested titles alongside main-timeline ones', () => {
    const rasters = visibleTitleRasters(projectWithNest(), 10);
    expect(rasters.map((raster) => raster.clipId).sort()).toEqual(['main-title', 'nested-title']);
  });

  it('rasterizes nested shapes alongside main-timeline ones', () => {
    const project = projectWithNest();
    project.timeline.clips.push(
      clip({
        id: 'main-shape', assetId: '__shape__', type: 'shape', shapeKind: 'rect',
        shapeStrokeColor: '#ffffff', shapeStrokeWidth: 4,
        startFrame: 0, durationFrames: 90,
      }),
    );
    const rasters = visibleShapeRasters(project, 10);
    expect(rasters.map((raster) => raster.clipId).sort()).toEqual(['main-shape', 'nested-shape']);
  });

  it('skips nested clips on hidden tracks', () => {
    const project = projectWithNest();
    project.timelines!.n1.tracks = project.timelines!.n1.tracks.map((track) =>
      (track.id === 'v1' ? { ...track, visible: false } : track));
    expect(visibleTitleRasters(project, 10).map((raster) => raster.clipId)).toEqual(['main-title']);
    expect(visibleShapeRasters(project, 10)).toEqual([]);
  });

  it('keeps the main-timeline frame filter exact', () => {
    const project = projectWithNest();
    // Frame 200: the main title's window [0, 90) excludes it; the static
    // nested title rasterizes frame-less regardless of position, so it still
    // hands over for the compositor's resolved lookup.
    expect(visibleTitleRasters(project, 200).map((raster) => raster.clipId)).toEqual(['nested-title']);
  });

  // Animated text size (#539) is sampled INSIDE the raster, so a nested
  // title's raster is a function of the nested-LOCAL frame, not the root
  // frame and not "no frame" (which froze the factor at 1 in GPU preview
  // while export animated). The compound below sits at root [50, 140) with
  // inPoint 0, so local frame === root frame - 50 throughout.
  function projectWithAnimatedNest(): { project: Project; nestedTitle: Clip } {
    const project = createEmptyProject();
    const nestedTitle = clip({
      id: 'nested-title', assetId: '__title__', type: 'title', text: 'Nested',
      startFrame: 0, durationFrames: 90, titleSizeRatio: 0.1,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 90, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 90, value: 2 }],
    });
    project.timeline.clips = [
      clip({
        id: 'nest', assetId: '__compound__', type: 'compound', compoundTimelineId: 'n1',
        startFrame: 50, durationFrames: 90, inPoint: 0, outPoint: 90, label: 'Nest',
      }),
    ];
    project.timelines = {
      n1: { tracks: project.timeline.tracks, playheadFrame: 0, name: 'Nest', clips: [nestedTitle] },
    };
    return { project, nestedTitle };
  }

  it('samples an animated nested title at its nested-local frame, not the root frame', () => {
    const { project, nestedTitle } = projectWithAnimatedNest();
    const { width, height } = project.settings;

    // Root 50 == local 0: factor 1, the plain box crop.
    const atStart = visibleTitleRasters(project, 50).find((raster) => raster.clipId === 'nested-title');
    expect(atStart?.width).toBe(100);
    expect(atStart?.height).toBe(60);

    // Root 95 == local 45: factor 1.5, so the grown glyphs keep the
    // full-canvas raster; and the handed-over buffer IS the cache entry for
    // sampling the stored clip at local frame 45 (identity), which a
    // root-frame sample (95, factor 2) or a frame-less sample (factor 1)
    // would not produce. Identity is compared through booleans, never
    // directly on the rasters: a failed toBe diff would serialize MBs of
    // RGBA (the title-raster-cache byte-budget test's rule).
    const grown = visibleTitleRasters(project, 95).find((raster) => raster.clipId === 'nested-title');
    expect(grown?.width).toBe(width);
    expect(grown?.height).toBe(height);
    expect(grown?.rgba === rasterizeTitle(nestedTitle, width, height, 45)?.data).toBe(true);
    expect(grown?.rgba === rasterizeTitle(nestedTitle, width, height, 95)?.data).toBe(false);
    expect(grown?.rgba === rasterizeTitle(nestedTitle, width, height)?.data).toBe(false);
  });

  it('matches the resolved (export) animated factor at nested times', () => {
    const { project, nestedTitle } = projectWithAnimatedNest();
    const { width, height } = project.settings;
    const resolved = resolveRenderTimeline(project).clips.find(
      (candidate) => candidate.id === 'nested-title',
    );
    expect(resolved).toBeDefined();

    // Export evaluates the REBASED scale track at the root frame; the GPU
    // raster samples the STORED track at the local frame. Parity means the
    // factors agree at every nested time, and the raster handed over is the
    // stored clip sampled at exactly that local frame.
    for (const rootFrame of [50, 72, 95, 139]) {
      const localFrame = rootFrame - 50;
      expect(titleTextScaleAt(nestedTitle, localFrame))
        .toBeCloseTo(titleTextScaleAt(resolved!, rootFrame));
      const raster = visibleTitleRasters(project, rootFrame)
        .find((candidate) => candidate.clipId === 'nested-title');
      expect(raster).toBeDefined();
      // Boolean identity, per the rule in the sampling test above.
      expect(raster!.rgba === rasterizeTitle(nestedTitle, width, height, localFrame)?.data).toBe(true);
    }
  });

  it('rasterizes a nested title under a reflected compound at the static size, matching export', () => {
    const { project, nestedTitle } = projectWithAnimatedNest();
    const { width, height } = project.settings;
    // A reflected compound (scaleX -1, reachable via FCPXML import) negates
    // the resolved title's static scale; export's size guard rejects the
    // negative base, so export is static at every frame. Preview must
    // sample the same static size instead of animating from the stored
    // clip's positive scales.
    project.timeline.clips[0] = { ...project.timeline.clips[0]!, scaleX: -1 };
    const resolved = resolveRenderTimeline(project).clips.find(
      (candidate) => candidate.id === 'nested-title',
    )!;
    expect(titleTextScaleAt(resolved, 95)).toBe(1);
    expect(titleFontSizeExpression(resolved, 100, 1 / project.settings.fps)).toBeUndefined();

    const raster = visibleTitleRasters(project, 95).find(
      (candidate) => candidate.clipId === 'nested-title',
    );
    expect(raster).toBeDefined();
    // Static box crop (width 100), not the grown full-canvas raster the
    // stored clip's local-frame factor 1.5 would produce; identity with the
    // frame-less sample pins it.
    expect(raster!.width).toBe(100);
    expect(raster!.rgba === rasterizeTitle(nestedTitle, width, height)?.data).toBe(true);
  });

  it('uses the visible occurrence frame when a hidden compound shares the nested title', () => {
    const { project, nestedTitle } = projectWithAnimatedNest();
    const { width, height } = project.settings;
    const nestedTracks = project.timelines!.n1.tracks;
    const v1 = nestedTracks.find((track) => track.id === 'v1')!;
    project.timeline.tracks = [
      ...nestedTracks.map((track) => (track.id === 'v1' ? { ...track, visible: false } : track)),
      { ...v1, id: 'v2', visible: true, order: 99 },
    ];
    project.timeline.clips = [
      clip({
        id: 'nest-hidden', assetId: '__compound__', type: 'compound', compoundTimelineId: 'n1',
        trackId: 'v1', startFrame: 0, durationFrames: 90, inPoint: 0, outPoint: 90, label: 'Hidden',
      }),
      clip({
        id: 'nest-visible', assetId: '__compound__', type: 'compound', compoundTimelineId: 'n1',
        trackId: 'v2', startFrame: 40, durationFrames: 90, inPoint: 0, outPoint: 90, label: 'Visible',
      }),
    ];

    // Root 50 is in both windows; the visible occurrence (local 10) must
    // supply the sampling frame, not the hidden one (local 50).
    const raster = visibleTitleRasters(project, 50).find(
      (candidate) => candidate.clipId === 'nested-title',
    );
    expect(raster).toBeDefined();
    expect(raster!.rgba === rasterizeTitle(nestedTitle, width, height, 10)?.data).toBe(true);
    expect(raster!.rgba === rasterizeTitle(nestedTitle, width, height, 50)?.data).toBe(false);
  });

  it('skips an animated nested title outside its compound window', () => {
    const { project } = projectWithAnimatedNest();
    // The compound spans root [50, 140): before and after it, the resolved
    // timeline does not contain the nested title, so no raster is handed
    // over (the static over-scan above does not apply — this raster would
    // be sampled at a frame that is not being shown).
    expect(visibleTitleRasters(project, 49).map((raster) => raster.clipId)).toEqual([]);
    expect(visibleTitleRasters(project, 140).map((raster) => raster.clipId)).toEqual([]);
    expect(visibleTitleRasters(project, 139).map((raster) => raster.clipId)).toEqual(['nested-title']);
  });
});
