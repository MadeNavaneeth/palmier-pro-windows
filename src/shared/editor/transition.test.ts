import { describe, it, expect } from 'vitest';
import {
  transitionInProgress,
  wipeParamsFor,
  wipeParamsForRaster,
  slideOffsetFor,
  WIPE_MODE,
  type TransitionDirection,
} from './transition';
import { EditorController } from './controller';
import type { Clip } from '../types/project';

function clip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c', assetId: 'a', type: 'video', trackId: 'v1',
    startFrame: 0, durationFrames: 100, inPoint: 0, outPoint: 100,
    x: 100, y: 50, width: 200, height: 100, rotation: 0, scaleX: 1, scaleY: 1,
    opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false,
    ...overrides,
  };
}

describe('transition progress', () => {
  it('returns null with no transition', () => {
    expect(transitionInProgress(clip(), 10)).toBeNull();
  });

  it('ramps 0→1 across the window then null after', () => {
    const c = clip({ transitionIn: { type: 'wipe', direction: 'left', frames: 20 } });
    expect(transitionInProgress(c, 0)).toBe(0);
    expect(transitionInProgress(c, 10)).toBeCloseTo(0.5, 5);
    expect(transitionInProgress(c, 20)).toBeNull(); // completed → no effect
    expect(transitionInProgress(c, 50)).toBeNull();
  });
});

describe('wipeParamsFor', () => {
  it('reports mode/progress while wiping', () => {
    const c = clip({ transitionIn: { type: 'wipe', direction: 'right', frames: 10, softness: 0.1 } });
    const p = wipeParamsFor(c, 5);
    expect(p.mode).toBe(WIPE_MODE.right);
    expect(p.progress).toBeCloseTo(0.5, 5);
    expect(p.softness).toBe(0.1);
  });

  it('returns mode 0 (no mask) for slide or when complete', () => {
    expect(wipeParamsFor(clip({ transitionIn: { type: 'slide', direction: 'left', frames: 10 } }), 5).mode).toBe(0);
    expect(wipeParamsFor(clip({ transitionIn: { type: 'wipe', direction: 'left', frames: 10 } }), 99).mode).toBe(0);
  });
});

describe('wipeParamsForRaster (expanded raster bounds)', () => {
  // Box at x=480 (0.25 of 1920), width 800; y=270 (0.25 of 1080), height 540.
  const box = { x: 480, y: 270, width: 800, height: 540 };
  const fullCanvas = { x: 0, y: 0, width: 1920, height: 1080 };

  it('is the identity when the raster is exactly the clip box', () => {
    const wipe = { mode: WIPE_MODE.left, progress: 0.5, softness: 0.05 };
    expect(wipeParamsForRaster(wipe, box, box)).toEqual(wipe);
  });

  it('remaps a left wipe edge into raster-local coordinates', () => {
    const out = wipeParamsForRaster({ mode: WIPE_MODE.left, progress: 0.5, softness: 0.05 }, box, fullCanvas);
    // Edge at canvas x = 480 + 0.5*800 = 880 -> u = 880/1920.
    expect(out.progress).toBeCloseTo(880 / 1920, 10);
    expect(out.softness).toBeCloseTo(0.05 * (800 / 1920), 10);
  });

  it('remaps a right wipe edge (shader edge = 1 - progress)', () => {
    const out = wipeParamsForRaster({ mode: WIPE_MODE.right, progress: 0.5, softness: 0.05 }, box, fullCanvas);
    // Edge at canvas x = 1280 - 0.5*800 = 880 -> 1 - progress' = 880/1920.
    expect(out.progress).toBeCloseTo(1 - 880 / 1920, 10);
    expect(out.softness).toBeCloseTo(0.05 * (800 / 1920), 10);
  });

  it('remaps vertical wipes on the y axis', () => {
    const up = wipeParamsForRaster({ mode: WIPE_MODE.up, progress: 0.25, softness: 0.1 }, box, fullCanvas);
    // Edge at canvas y = 270 + 0.25*540 = 405 -> v = 405/1080.
    expect(up.progress).toBeCloseTo(405 / 1080, 10);
    expect(up.softness).toBeCloseTo(0.1 * (540 / 1080), 10);
    const down = wipeParamsForRaster({ mode: WIPE_MODE.down, progress: 0.25, softness: 0.1 }, box, fullCanvas);
    // Edge at canvas y = 810 - 0.25*540 = 675 -> 1 - progress' = 675/1080.
    expect(down.progress).toBeCloseTo(1 - 675 / 1080, 10);
  });

  it('does not squeeze a box that extends past the raster edges', () => {
    // A centered full-width box on a 1920 canvas starts at x=-480. At 50%
    // the left-wipe edge is still canvas x=480 (u=0.25), not the cropped
    // visible-fraction 0.375 that clamping the box origin would give.
    const centeredFullWidth = { x: -480, y: 0, width: 1920, height: 1080 };
    const full = { x: 0, y: 0, width: 1920, height: 1080 };
    const out = wipeParamsForRaster({ mode: WIPE_MODE.left, progress: 0.5, softness: 0.05 }, centeredFullWidth, full);
    expect(out.progress).toBeCloseTo(0.25, 10);
    expect(out.softness).toBeCloseTo(0.05, 10);
  });

  it('passes mode 0 through untouched', () => {
    const wipe = { mode: 0, progress: 1, softness: 0 };
    expect(wipeParamsForRaster(wipe, box, fullCanvas)).toBe(wipe);
  });
});

describe('slideOffsetFor', () => {
  it('offsets from the entry edge, easing to zero', () => {
    const c = clip({ width: 200, height: 100, transitionIn: { type: 'slide', direction: 'left', frames: 10 } });
    // At progress 0 the clip is fully offscreen by its width.
    expect(slideOffsetFor(c, 0)).toEqual({ dx: -200, dy: 0 });
    // Halfway.
    expect(slideOffsetFor(c, 5).dx).toBeCloseTo(-100, 5);
    // Completed → no offset.
    expect(slideOffsetFor(c, 10)).toEqual({ dx: 0, dy: 0 });
  });

  it('handles each direction', () => {
    const mk = (direction: TransitionDirection) => clip({ width: 200, height: 100, transitionIn: { type: 'slide', direction, frames: 10 } });
    expect(slideOffsetFor(mk('right'), 0)).toEqual({ dx: 200, dy: 0 });
    expect(slideOffsetFor(mk('up'), 0)).toEqual({ dx: 0, dy: -100 });
    expect(slideOffsetFor(mk('down'), 0)).toEqual({ dx: 0, dy: 100 });
  });

  it('returns zero for wipe (handled by the mask, not offset)', () => {
    expect(slideOffsetFor(clip({ transitionIn: { type: 'wipe', direction: 'left', frames: 10 } }), 5)).toEqual({ dx: 0, dy: 0 });
  });
});

describe('controller.setClipTransition', () => {
  it('sets and clears a transition, undoable', () => {
    const ctrl = new EditorController();
    ctrl.addMedia({ id: 'a1', path: '/v.mp4', filename: 'v.mp4', type: 'video', duration: 300, fileSize: 1, addedAt: new Date().toISOString() });
    const id = ctrl.addClip({ assetId: 'a1', trackId: 'v1', startFrame: 0, durationFrames: 100 });

    ctrl.setClipTransition(id, { type: 'wipe', direction: 'left', frames: 15 });
    expect(ctrl.getClips()[0].transitionIn).toMatchObject({ type: 'wipe', direction: 'left', frames: 15 });

    ctrl.setClipTransition(id, null);
    expect(ctrl.getClips()[0].transitionIn).toBeUndefined();

    ctrl.undo();
    expect(ctrl.getClips()[0].transitionIn).toMatchObject({ type: 'wipe' });
  });
});
