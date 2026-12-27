/**
 * Regression coverage for compositing renderer-rasterized title layers into
 * the live preview (title-preview GPU-parity fix).
 *
 * Title clips have no decodable media asset, so PreviewCompositor cannot
 * resolve them through the normal decode path -- the renderer rasterizes
 * them (title-raster-cache.ts) and hands the RGBA buffers in via `titles`.
 * A fake native addon captures the exact layer descriptor PreviewCompositor
 * builds, which is what pins the bug this fix corrects: a title's GPU layer
 * must be positioned using the *raster's own* x/y (its clip box for a plain
 * title, the canvas origin for an advanced one) and must never carry the
 * clip's rotation/scale/anchor, since export's title paths never apply
 * those to a title either -- forwarding them would make preview show a
 * transform export can't reproduce.
 */
import { describe, it, expect } from 'vitest';
import { createEmptyProject } from '../../shared/types/project';
import { samplePreviewHistogram } from '../../shared/preview/histogram';
import type { Clip, Project } from '../../shared/types/project';
import { PreviewCompositor, type TitleRasterInput } from './preview-compositor';
import { addWindow, createSession, removeSession, type SessionWindow } from '../sessions';
import type { PreviewFrameStamp, PreviewHistogramEvent } from '../../shared/preview/histogram-wire';

interface CapturedLayerDesc {
  width: number;
  height: number;
  x: number;
  y: number;
  opacity: number;
  rotation_deg: number;
  scale_x: number;
  scale_y: number;
  anchor_x: number;
  anchor_y: number;
  blend_mode: number;
  wipe_mode: number;
  wipe_progress: number;
  wipe_softness: number;
}

function titleClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'title-1',
    assetId: '__title__',
    type: 'title',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 90,
    inPoint: 0,
    outPoint: 90,
    text: 'Hello',
    x: 100,
    y: 50,
    width: 400,
    height: 120,
    // Deliberately non-identity so the assertions can prove these are NOT
    // forwarded to the GPU layer -- export never applies them to a title.
    rotation: 30,
    scaleX: 2,
    scaleY: 2,
    anchorX: 200,
    anchorY: 60,
    opacity: 1,
    volume: 1,
    muted: false,
    ...overrides,
  } as Clip;
}

function projectWithTitle(clip: Clip): Project {
  const project = createEmptyProject();
  project.timeline.clips = [clip];
  return project;
}

/** Fake native addon: records the parsed layer descriptors and returns a stub buffer. */
function fakeNativeAddon() {
  const captured: CapturedLayerDesc[][] = [];
  const addon = {
    compositeFrameGpu: async (layersJson: string, _buffers: Buffer, width: number, height: number): Promise<Buffer> => {
      captured.push(JSON.parse(layersJson));
      return Buffer.alloc(width * height * 4);
    },
  };
  return { addon, captured };
}

async function compositeWithFakeAddon(
  clip: Clip,
  titles: TitleRasterInput[],
  frameIndex = 10,
  projectOverride?: (project: Project) => void,
): Promise<CapturedLayerDesc[]> {
  const compositor = new PreviewCompositor();
  const { addon, captured } = fakeNativeAddon();
  compositor.setNativeAddon(addon);

  const project = projectWithTitle(clip);
  projectOverride?.(project);
  compositor.setProject(project);

  const fakeWin = {
    webContents: { id: 1, send: () => {} },
    isDestroyed: () => false,
  } as unknown as Parameters<PreviewCompositor['compositeFrame']>[1];
  await compositor.compositeFrame(frameIndex, fakeWin, titles);

  return captured[0] ?? [];
}

describe('PreviewCompositor title layer geometry', () => {
  it('positions a plain title raster at the raster box, ignoring clip.x/y and clip.rotation/scale/anchor', async () => {
    const clip = titleClip({ x: 100, y: 50, width: 400, height: 120 });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rgba: Buffer.alloc(400 * 120 * 4, 255),
    };

    const layers = await compositeWithFakeAddon(clip, [raster]);
    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rotation_deg: 0,
      scale_x: 1,
      scale_y: 1,
      anchor_x: 0,
      anchor_y: 0,
    });
  });

  it('places an advanced (full-canvas) title raster at the canvas origin', async () => {
    const clip = titleClip({ x: 100, y: 50, titleFillMode: 'footage' });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
      rgba: Buffer.alloc(1920 * 1080 * 4, 255),
    };

    const layers = await compositeWithFakeAddon(clip, [raster]);
    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({ width: 1920, height: 1080, x: 0, y: 0 });
  });

  it('keeps a wipe edge in clip-box coordinates on an expanded (full-canvas) raster', async () => {
    // Preset titles rasterize full-canvas; the wipe must still sweep the
    // clip box (x=480, width=800 on a 1920 canvas), not the whole raster.
    // At frame 10 of a 20-frame left wipe the box edge is at canvas
    // x = 480 + 0.5*800 = 880, i.e. raster-local u = 880/1920.
    const clip = titleClip({
      x: 480, y: 270, width: 800, height: 540,
      textAnimationPreset: 'popIn',
      transitionIn: { type: 'wipe', direction: 'left', frames: 20 },
    });
    const full = await compositeWithFakeAddon(clip, [{
      clipId: clip.id, width: 1920, height: 1080, x: 0, y: 0, expanded: true,
      rgba: Buffer.alloc(1920 * 1080 * 4, 255),
    }]);
    expect(full[0]!.wipe_mode).toBe(1);
    expect(full[0]!.wipe_progress).toBeCloseTo(880 / 1920, 6);
    expect(full[0]!.wipe_softness).toBeCloseTo(0.05 * (800 / 1920), 6);

    // A box-cropped raster (the plain-title shape) is the identity remap.
    const cropped = await compositeWithFakeAddon(clip, [{
      clipId: clip.id, width: 800, height: 540, x: 480, y: 270,
      rgba: Buffer.alloc(800 * 540 * 4, 255),
    }]);
    expect(cropped[0]!.wipe_progress).toBeCloseTo(0.5, 6);
    expect(cropped[0]!.wipe_softness).toBeCloseTo(0.05, 6);
  });

  it('keeps a padded legacy box crop unmasked until the wipe reaches the box', async () => {
    // Left-aligned title with an 8px background padding: the legacy crop is
    // x = clip.x - 8, width = clip.width + 8. Raster-relative progress leaves
    // the padded strip hidden at progress 0; the full-canvas remap only
    // applies to expanded rasters.
    const clip = titleClip({
      x: 480, y: 270, width: 800, height: 540,
      titleAlign: 'left',
      titleBackgroundColor: '#000000',
      titleBackgroundPadding: 8,
      transitionIn: { type: 'wipe', direction: 'left', frames: 20 },
    });
    const cropped = await compositeWithFakeAddon(clip, [{
      clipId: clip.id, width: 808, height: 540, x: 472, y: 270,
      rgba: Buffer.alloc(808 * 540 * 4, 255),
    }], 0);
    expect(cropped[0]!.wipe_mode).toBe(1);
    expect(cropped[0]!.wipe_progress).toBe(0);
    expect(cropped[0]!.wipe_softness).toBeCloseTo(0.05, 6);
  });

  it('keeps legacy wipe mapping for a coincident full-canvas box crop', async () => {
    // Regression: a plain left-aligned title at clip.x=8 with 8px
    // background padding crops to 1920x1080 at (0,0) -- geometrically
    // indistinguishable from an expanded full-canvas raster. The wipe
    // must not remap just because the crop covers the canvas: progress
    // stays 0 at frame 0 (an inferred-expanded remap would give 8/1920,
    // revealing the padding strip before the wipe edge reaches the text).
    // Absent flag (older/shape payloads) behaves like the producer's
    // explicit legacy-crop false.
    const clip = titleClip({
      x: 8, y: 0, width: 1912, height: 1080,
      titleAlign: 'left',
      titleBackgroundColor: '#000000',
      titleBackgroundPadding: 8,
      transitionIn: { type: 'wipe', direction: 'left', frames: 20 },
    });
    for (const expanded of [false, undefined] as const) {
      const layers = await compositeWithFakeAddon(clip, [{
        clipId: clip.id, width: 1920, height: 1080, x: 0, y: 0, expanded,
        rgba: Buffer.alloc(1920 * 1080 * 4, 255),
      }], 0);
      expect(layers[0]!.wipe_mode).toBe(1);
      expect(layers[0]!.wipe_progress).toBe(0);
      expect(layers[0]!.wipe_softness).toBeCloseTo(0.05, 6);
    }
  });

  it('applies the clip opacity and blend mode to the title layer', async () => {
    const clip = titleClip({ opacity: 0.5, blendMode: 'multiply' });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rgba: Buffer.alloc(400 * 120 * 4, 255),
    };

    const layers = await compositeWithFakeAddon(clip, [raster]);
    expect(layers[0]!.opacity).toBe(0.5);
    expect(layers[0]!.blend_mode).toBe(1); // multiply index, blend-mode.ts
  });

  it('difference-blends an inverted-fill title layer (#525 preview parity with export)', async () => {
    const clip = titleClip({ titleFillMode: 'inverted' });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
      rgba: Buffer.alloc(1920 * 1080 * 4, 255),
    };

    const layers = await compositeWithFakeAddon(clip, [raster]);
    expect(layers).toHaveLength(1);
    // Difference index (blend-mode.ts) — the mode export's
    // blend=all_mode=difference applies to the same silhouette, so
    // preview inverts the backdrop instead of showing white glyphs.
    expect(layers[0]!.blend_mode).toBe(10);
  });

  it('inverted fill overrides clip blendMode, matching the baked export graph', async () => {
    // Export's baked branch never reads clip.blendMode for an inverted
    // title: the silhouette always difference-blends. Preview must
    // select the same mode or a multiply-tagged inverted title would
    // preview differently from its delivery.
    const clip = titleClip({ titleFillMode: 'inverted', blendMode: 'multiply', opacity: 0.5 });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
      rgba: Buffer.alloc(1920 * 1080 * 4, 255),
    };

    const layers = await compositeWithFakeAddon(clip, [raster]);
    expect(layers[0]!.blend_mode).toBe(10);
    // Full strength regardless of clip opacity: export's blend reads
    // the silhouette RGB, so its aa alpha scaling never weights the
    // inversion. Mirrors the canvas preview rule in title-render.ts.
    expect(layers[0]!.opacity).toBe(1);
  });

  it('keeps the clip blend mode for non-inverted advanced titles', async () => {
    const clip = titleClip({ titleFillMode: 'footage', blendMode: 'multiply' });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
      rgba: Buffer.alloc(1920 * 1080 * 4, 255),
    };

    const layers = await compositeWithFakeAddon(clip, [raster]);
    expect(layers[0]!.blend_mode).toBe(1); // multiply, unchanged by #525
  });

  it('offsets the title layer by a slide-in transition without altering its size', async () => {
    const clip = titleClip({
      x: 100,
      y: 50,
      width: 400,
      height: 120,
      transitionIn: { type: 'slide', direction: 'left', frames: 10 },
    });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rgba: Buffer.alloc(400 * 120 * 4, 255),
    };

    // Frame 0 of a 10-frame slide-in from the left starts fully offscreen.
    const layers = await compositeWithFakeAddon(clip, [raster], 0);
    expect(layers[0]!.x).toBe(100 - 400); // clip.x - clip.width (fully offscreen left)
    expect(layers[0]!.y).toBe(50);
    expect(layers[0]!.width).toBe(400);
  });

  it('drops the title layer silently when the renderer has not rasterized it yet', async () => {
    const clip = titleClip();
    const layers = await compositeWithFakeAddon(clip, [] /* no matching raster */);
    expect(layers).toHaveLength(0);
  });

  it('excludes a title clip outside the requested frame range', async () => {
    const clip = titleClip({ startFrame: 0, durationFrames: 10 });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rgba: Buffer.alloc(400 * 120 * 4, 255),
    };
    const layers = await compositeWithFakeAddon(clip, [raster], 50); // past [0,10)
    expect(layers).toHaveLength(0);
  });

  it('excludes a title on a hidden track', async () => {
    const clip = titleClip();
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rgba: Buffer.alloc(400 * 120 * 4, 255),
    };
    const layers = await compositeWithFakeAddon(clip, [raster], 10, (project) => {
      project.timeline.tracks[0]!.visible = false;
    });
    expect(layers).toHaveLength(0);
  });

  it('excludes a title on a non-soloed track when another track is soloed', async () => {
    const clip = titleClip({ trackId: 'v1' });
    const raster: TitleRasterInput = {
      clipId: clip.id,
      width: 400,
      height: 120,
      x: 100,
      y: 50,
      rgba: Buffer.alloc(400 * 120 * 4, 255),
    };
    const layers = await compositeWithFakeAddon(clip, [raster], 10, (project) => {
      // Solo a different track; v1 (the title's track) is not soloed.
      project.timeline.tracks[0]!.soloed = false;
      project.timeline.tracks[1]!.soloed = true;
    });
    expect(layers).toHaveLength(0);
  });
});

it('distinguishes no-layer preview from straight-alpha and opaque-black pixels', async () => {
  const compositor = new PreviewCompositor();
  const sent: Buffer[] = [];
  const win = {
    webContents: { id: 1, send: (channel: string, bytes: Buffer) => {
      if (channel === 'preview:frame') sent.push(bytes);
    } },
    isDestroyed: () => false,
  } as unknown as Parameters<PreviewCompositor['compositeFrame']>[1];
  const project = createEmptyProject();
  project.settings.width = 2; project.settings.height = 2;
  compositor.setProject(project);
  await compositor.compositeFrame(0, win);
  expect(sent.at(-1)).toEqual(Buffer.alloc(16));
  expect(samplePreviewHistogram(sent.at(-1)!, 2, 2)).toBeNull();

  const clip = titleClip({ x: 0, y: 0, width: 1, height: 1 });
  const withTitle = projectWithTitle(clip);
  withTitle.settings.width = 2; withTitle.settings.height = 2;
  const raster: TitleRasterInput = { clipId: clip.id, x: 0, y: 0, width: 1, height: 1,
    rgba: Buffer.from([255, 0, 0, 128]) };
  compositor.setProject(withTitle);
  await compositor.compositeFrame(0, win, [raster]);
  expect(sent.at(-1)).toEqual(Buffer.from([255, 0, 0, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const h = samplePreviewHistogram(sent.at(-1)!, 2, 2)!;
  expect(h.r[128]).toBe(.25);
  expect(h.y[27]).toBe(.25);
  expect(h.r[0]).toBe(.75);
  expect(h.b[0]).toBe(1);

  // New project identity prevents same-frame previous render-cache hit.
  compositor.setProject({ ...withTitle });
  await compositor.compositeFrame(0, win, [{ ...raster, rgba: Buffer.from([0, 0, 0, 255]) }]);
  expect(samplePreviewHistogram(sent.at(-1)!, 2, 2)?.y[0]).toBe(1);
  expect(sent).toHaveLength(3);
});

describe('PreviewCompositor renderer raster cache completeness', () => {
  function tinyRasterProject(...clips: Clip[]): Project {
    const project = createEmptyProject();
    project.settings.width = 2; project.settings.height = 2;
    project.timeline.clips = clips;
    if (clips.some(c => c.trackId === 'v2')) {
      project.timeline.tracks.push({ ...project.timeline.tracks.find(t => t.id === 'v1')!, id: 'v2', name: 'Top', order: 2 });
    }
    return project;
  }
  function tile(clipId: string, r: number, g: number): TitleRasterInput {
    return { clipId, width: 2, height: 2, x: 0, y: 0,
      rgba: Buffer.from(Array.from({ length: 4 }, () => [r, g, 0, 255]).flat()) };
  }
  function capturePreview() {
    const sent: Buffer[] = [];
    const win = {
      webContents: { id: 1, send: (channel: string, frame: Buffer) => {
        if (channel === 'preview:frame') sent.push(frame);
      } },
      isDestroyed: () => false,
    } as unknown as Parameters<PreviewCompositor['compositeFrame']>[1];
    return { sent, win };
  }
  it.each(['title', 'shape'] as const)('does not cache a frame missing its visible %s raster', async type => {
    const compositor = new PreviewCompositor(); // actual CPU fallback, no addon
    const clip = titleClip({ id: type, type, assetId: type === 'title' ? '__title__' : '__shape__',
      text: type === 'title' ? 'Probe' : undefined, shapeKind: type === 'shape' ? 'rect' : undefined, shapeFillColor: type === 'shape' ? '#ff0000ff' : undefined,
      x: 0, y: 0, width: 2, height: 2, rotation: 0, scaleX: 1, scaleY: 1, anchorX: 0, anchorY: 0 });
    compositor.setProject(tinyRasterProject(clip));
    const { win, sent } = capturePreview();
    const red = tile(clip.id, 255, 0);
    await compositor.compositeFrame(0, win); // main sync path has no renderer rasters
    expect(sent[0]).toEqual(Buffer.alloc(16));
    await compositor.compositeFrame(0, win, [red]); // same project token/frame/dimensions, actual raster now supplied
    expect(sent[1]).toEqual(red.rgba);
    await compositor.compositeFrame(0, win); // complete cache remains reusable
    expect(sent[2]).toBe(sent[1]);
    expect(sent).toHaveLength(3);
  });
  it('does not cache a partially supplied raster list when a bottom shape is missing', async () => {
    const compositor = new PreviewCompositor();
    const shape = titleClip({id:'shape',type:'shape',assetId:'__shape__',shapeKind:'rect',shapeFillColor:'#ff0000ff',text:undefined,
      trackId:'v1',x:0,y:0,width:2,height:2,rotation:0,scaleX:1,scaleY:1,anchorX:0,anchorY:0});
    const title = titleClip({id:'title',trackId:'v2',x:0,y:0,width:2,height:2});
    compositor.setProject(tinyRasterProject(shape,title));
    const { win, sent } = capturePreview();
    const green = tile(title.id, 0, 255), red = tile(shape.id, 255, 0);
    // CPU fallback deliberately publishes the first/bottom available layer.
    await compositor.compositeFrame(0, win, [green]);
    expect(sent[0]).toEqual(green.rgba);
    await compositor.compositeFrame(0, win, [green, red]);
    expect(sent[1]).toEqual(red.rgba); // now the actual bottom layer is available
    expect(sent).toHaveLength(2);
  });
  it('does not cache a thumbnail missing its title raster', async () => {
    const compositor = new PreviewCompositor();
    const clip = titleClip({ x: 0, y: 0, width: 2, height: 2 });
    compositor.setProject(tinyRasterProject(clip));
    const red = tile(clip.id, 255, 0);
    const first = await compositor.renderThumbnail(0, 2, 2);
    expect(first?.rgba).toEqual(Buffer.alloc(16));
    const next = await compositor.renderThumbnail(0, 2, 2, [red]);
    expect(next?.rgba).toEqual(red.rgba);
    expect(await compositor.renderThumbnail(0, 2, 2)).toBe(next);
  });
  it('intentionally invisible shapes still allow transparent preview and thumbnail cache hits', async () => {
    const compositor = new PreviewCompositor();
    const clip = titleClip({ type: 'shape', assetId: '__shape__', text: undefined,
      shapeKind: 'rect', shapeStrokeWidth: 0, shapeFillColor: undefined,
      x: 0, y: 0, width: 2, height: 2 });
    compositor.setProject(tinyRasterProject(clip));
    const { win, sent } = capturePreview();
    await compositor.compositeFrame(0, win);
    await compositor.compositeFrame(0, win);
    expect(sent[0]).toEqual(Buffer.alloc(16));
    expect(sent[1]).toBe(sent[0]);
    const thumbnail = await compositor.renderThumbnail(0, 2, 2);
    expect(thumbnail?.rgba).toEqual(Buffer.alloc(16));
    expect(await compositor.renderThumbnail(0, 2, 2)).toBe(thumbnail);
  });
  it('intentionally empty titles still permit a transparent cached frame', async () => {
    const compositor = new PreviewCompositor();
    compositor.setProject(tinyRasterProject(titleClip({ text: '', x: 0, y: 0, width: 2, height: 2 })));
    const { win, sent } = capturePreview();
    await compositor.compositeFrame(0, win);
    await compositor.compositeFrame(0, win);
    expect(sent[0]).toEqual(Buffer.alloc(16));
    expect(sent[1]).toBe(sent[0]);
  });
});

function scopeWindow(id: number) {
  const messages: Array<[string, ...unknown[]]> = [];
  const contents: SessionWindow = { id, isDestroyed: () => false, send: (channel, ...args) => { messages.push([channel, ...args]); } };
  const win = { webContents: contents, isDestroyed: () => false } as unknown as Parameters<PreviewCompositor['compositeFrame']>[1];
  return { contents, win, frames: () => messages.filter(([channel]) => channel === 'preview:frame') };
}
it('never samples a replacement cache entry when a detached request reuses the painted frame key', async () => {
  const session = createSession();
  const primary = scopeWindow(1), detached = scopeWindow(2);
  addWindow(session.id, primary.contents, 'primary'); addWindow(session.id, detached.contents);
  const compositor = new PreviewCompositor(session.id, 16); // one 2×2 RGBA entry
  try {
    const clip = titleClip({ x: 0, y: 0, width: 2, height: 2 });
    const p = projectWithTitle(clip); p.settings.width = 2; p.settings.height = 2;
    const tile = (r: number, g: number): TitleRasterInput => ({ clipId: clip.id, x: 0, y: 0, width: 2, height: 2,
      rgba: Buffer.from(Array.from({ length: 4 }, () => [r, g, 0, 255]).flat()) });
    const red = tile(255, 0), green = tile(0, 255);
    const events: PreviewHistogramEvent[] = [];
    compositor.setProject(p);
    expect(compositor.subscribeHistogram(p, { id: 2, isDestroyed: () => false, receive: e => { events.push(e); } })).toBe(true);
    await compositor.compositeFrame(0, primary.win, [red]);
    const original = primary.frames()[0]!;
    const firstStamp = original[2] as PreviewFrameStamp;
    expect(original[1]).toEqual(red.rgba); expect(firstStamp.frameIndex).toBe(0);
    expect(events).toEqual([null]);
    await compositor.compositeFrame(1, detached.win, [green]); // evicts key0
    await compositor.compositeFrame(0, detached.win, [green]); // same key0, distinct insertion id
    const replacement = detached.frames()[1]!;
    expect(replacement[1]).toEqual(green.rgba); expect(replacement).toHaveLength(2);
    expect(compositor.reportHistogramPaint(p, 1, { kind: 'painted', stamp: firstStamp })).toBe(true);
    expect(events.at(-1)).toEqual({ stamp: firstStamp, bins: null });
    await compositor.compositeFrame(0, primary.win, [green]);
    const hit = primary.frames()[1]!;
    const secondStamp = hit[2] as PreviewFrameStamp;
    expect(hit[1]).toBe(replacement[1]);
    expect(secondStamp.generation).toBeGreaterThan(firstStamp.generation);
    expect(secondStamp).not.toHaveProperty('entryId'); expect(secondStamp).not.toHaveProperty('cacheKey');
    expect(compositor.reportHistogramPaint(p, 1, { kind: 'painted', stamp: firstStamp })).toBe(false);
    expect(compositor.reportHistogramPaint(p, 1, { kind: 'painted', stamp: secondStamp })).toBe(true);
    expect(events.at(-1)?.bins?.y[182]).toBe(1);
  } finally { compositor.disposeHistogram(); removeSession(session.id); }
});
it('still delivers normal preview for scope-unsupported project metadata', async () => {
  const session = createSession(); const primary = scopeWindow(1);
  addWindow(session.id, primary.contents, 'primary');
  const compositor = new PreviewCompositor(session.id);
  try {
    const p = createEmptyProject(); p.settings.width = 2; p.settings.height = 2;
    p.updatedAt = 'x'.repeat(65);
    compositor.setProject(p); await compositor.compositeFrame(0, primary.win);
    expect(primary.frames()).toEqual([['preview:frame', Buffer.alloc(16)]]);
  } finally { compositor.disposeHistogram(); removeSession(session.id); }
});
