/**
 * Caption preview placement (upstream PR #511). These are upstream's own
 * CaptionPreviewPlacementTests cases translated: drag translation uses
 * normalized canvas coordinates and snaps to the center, off-canvas
 * placement is allowed, an invalid canvas leaves the center unchanged,
 * and the view offset moves a centered raster to the preview position.
 * The snap distance is upstream's 0.02 threshold around 0.5, strict.
 */
import { describe, expect, it } from 'vitest';
import {
  CAPTION_PREVIEW_CENTER_SNAP,
  CAPTION_PREVIEW_CENTER_SNAP_THRESHOLD,
  CAPTION_PREVIEW_DEFAULT_CENTER,
  CAPTION_PREVIEW_KEYBOARD_STEP,
  CAPTION_PREVIEW_LOOP_FRAMES,
  captionPreviewFrameState,
  CAPTION_PREVIEW_SAMPLE_TEXT,
  captionPreviewViewOffset,
  movedCaptionPreviewCenter,
  nudgedCaptionPreviewCenter,
  snappedCaptionPreviewCoordinate,
} from './preview';

describe('caption preview placement (#511)', () => {
  it('uses upstream constants: center 0.5, threshold 0.02, sample text', () => {
    expect(CAPTION_PREVIEW_CENTER_SNAP).toBe(0.5);
    expect(CAPTION_PREVIEW_CENTER_SNAP_THRESHOLD).toBe(0.02);
    expect(CAPTION_PREVIEW_DEFAULT_CENTER).toEqual({ x: 0.5, y: 0.9 });
    expect(CAPTION_PREVIEW_SAMPLE_TEXT).toBe('Captions will look like this');
    expect(CAPTION_PREVIEW_KEYBOARD_STEP).toBeGreaterThan(CAPTION_PREVIEW_CENTER_SNAP_THRESHOLD);
  });

  it('snaps only strictly within the threshold', () => {
    expect(snappedCaptionPreviewCoordinate(0.5)).toBe(0.5);
    expect(snappedCaptionPreviewCoordinate(0.481)).toBe(0.5);
    expect(snappedCaptionPreviewCoordinate(0.519)).toBe(0.5);
    // Exactly at the threshold is not within it (upstream uses <).
    expect(snappedCaptionPreviewCoordinate(0.52)).toBe(0.52);
    expect(snappedCaptionPreviewCoordinate(0.48)).toBe(0.48);
    expect(snappedCaptionPreviewCoordinate(0.9)).toBe(0.9);
  });

  it('reads a non-finite coordinate as the center', () => {
    expect(snappedCaptionPreviewCoordinate(Number.NaN)).toBe(0.5);
    expect(snappedCaptionPreviewCoordinate(Number.POSITIVE_INFINITY)).toBe(0.5);
  });

  it('drag translation uses normalized coordinates and snaps to center', () => {
    // Upstream test: (0.4, 0.6) by (20, -20) in 200x200 -> (0.5, 0.5).
    expect(movedCaptionPreviewCenter(
      { x: 0.4, y: 0.6 },
      { width: 20, height: -20 },
      { width: 200, height: 200 },
    )).toEqual({ x: 0.5, y: 0.5 });
  });

  it('allows off-canvas placement', () => {
    // Upstream test: (0.9, 0.1) by (50, -50) in 100x100 -> (1.4, -0.4).
    const center = movedCaptionPreviewCenter(
      { x: 0.9, y: 0.1 },
      { width: 50, height: -50 },
      { width: 100, height: 100 },
    );
    expect(center.x).toBeCloseTo(1.4);
    expect(center.y).toBeCloseTo(-0.4);
  });

  it('leaves the center unchanged for an unusable size or translation', () => {
    const start = { x: 0.3, y: 0.7 };
    expect(movedCaptionPreviewCenter(start, { width: 20, height: 20 }, { width: 0, height: 0 })).toBe(start);
    expect(movedCaptionPreviewCenter(start, { width: 20, height: 20 }, { width: -5, height: 100 })).toBe(start);
    expect(movedCaptionPreviewCenter(start, { width: Number.NaN, height: 20 }, { width: 100, height: 100 })).toBe(start);
  });

  it('view offset moves the centered raster to the preview position', () => {
    // Upstream test: (1.4, -0.4) in 200x200 -> (180, -180).
    const offset = captionPreviewViewOffset({ x: 1.4, y: -0.4 }, { width: 200, height: 200 });
    expect(offset.width).toBeCloseTo(180);
    expect(offset.height).toBeCloseTo(-180);
    expect(captionPreviewViewOffset({ x: 0.5, y: 0.5 }, { width: 200, height: 200 }))
      .toEqual({ width: 0, height: 0 });
    expect(captionPreviewViewOffset(
      { x: Number.NaN, y: 0.5 },
      { width: 200, height: 200 },
    )).toEqual({ width: 0, height: 0 });
  });

  it('one keyboard step escapes the snapped center, approaching snaps back', () => {
    // From the snapped center, a single step must leave the snap region or
    // repeated presses would accumulate onto the same snapped value.
    const escaped = nudgedCaptionPreviewCenter({ x: 0.5, y: 0.9 }, { x: -CAPTION_PREVIEW_KEYBOARD_STEP, y: 0 });
    expect(escaped.x).toBeCloseTo(0.5 - CAPTION_PREVIEW_KEYBOARD_STEP);
    // Approaching from just outside the threshold lands inside it and snaps.
    const approached = nudgedCaptionPreviewCenter(
      { x: 0.5 + CAPTION_PREVIEW_CENTER_SNAP_THRESHOLD + 0.005, y: 0.9 },
      { x: -CAPTION_PREVIEW_KEYBOARD_STEP, y: 0 },
    );
    expect(approached.x).toBe(0.5);
  });

  it('nudges by keyboard deltas and snaps onto the center', () => {
    expect(nudgedCaptionPreviewCenter({ x: 0.485, y: 0.9 }, { x: 0.01, y: 0 }))
      .toEqual({ x: 0.5, y: 0.9 });
    expect(nudgedCaptionPreviewCenter({ x: 0.5, y: 0.9 }, { x: 0, y: -0.01 }))
      .toEqual({ x: 0.5, y: 0.89 });
  });
});
describe('caption preview animation (#524)', () => {
  it('off is the identity frame', () => {
    const state = captionPreviewFrameState(null, undefined, 17);
    expect(state).toEqual({ opacity: 1, scale: 1, dy: 0, typewriterText: null, words: null });
  });

  it('entrance presets ramp the whole sample and settle at identity', () => {
    expect(captionPreviewFrameState('popIn', undefined, 0)).toMatchObject({ opacity: 0, scale: 0.6 });
    const mid = captionPreviewFrameState('popIn', undefined, 3);
    expect(mid.opacity).toBeCloseTo(0.5, 10);
    expect(mid.scale).toBeCloseTo(0.8, 10);
    expect(captionPreviewFrameState('popIn', undefined, CAPTION_PREVIEW_LOOP_FRAMES - 1))
      .toMatchObject({ opacity: 1, scale: 1 });
    expect(captionPreviewFrameState('slideUp', undefined, 0).dy).toBeGreaterThan(0);
  });

  it('typewriter reveals a growing prefix of the sample', () => {
    const early = captionPreviewFrameState('typewriter', undefined, 2).typewriterText ?? '';
    const later = captionPreviewFrameState('typewriter', undefined, 20).typewriterText ?? '';
    expect(later.length).toBeGreaterThan(early.length);
    expect(later.replaceAll('|', '')).toMatch(/^Captions /);
  });

  it('per-word presets expose one state per token with even timings', () => {
    const words = captionPreviewFrameState('wordReveal', undefined, 0).words!;
    expect(words.map((word) => word.text)).toEqual(['Captions', 'will', 'look', 'like', 'this']);
    expect(words[0]!.opacity).toBe(0);
    const later = captionPreviewFrameState('wordReveal', undefined, 12).words!;
    expect(later[0]!.opacity).toBe(1);
    expect(later[4]!.opacity).toBe(0);
  });

  it('a stored highlight tints the active word for highlight presets', () => {
    // Upstream TextAnimation.defaultHighlight is the fallback tint.
    const plain = captionPreviewFrameState('highlightPop', undefined, 4).words!;
    expect(plain[0]!.color).toBe('rgba(255,217,0,1)');
    const tinted = captionPreviewFrameState('highlightPop', '#ff0000', 4).words!;
    expect(tinted[0]!.color).not.toBe(plain[0]!.color);
  });
});
