/**
 * Boundary coverage for narrow-clip detail visibility (#372 remainder).
 *
 * The contract: the clip rectangle and its interactions are never gated, but
 * text and overlays disappear once the clip is too narrow to show them. The
 * 40/80 px gates are the ones TimelineClip already used inline and must keep
 * their exact strict comparison; the 16 px floor is #488's precision width.
 */

import { describe, expect, it } from 'vitest';
import {
  MIN_BADGE_CLIP_WIDTH,
  MIN_FADE_CLIP_WIDTH,
  MIN_LABEL_CLIP_WIDTH,
  MIN_TIMECODE_CLIP_WIDTH,
  visibleClipDetail,
} from './timeline-clip-detail';
import { MIN_PRECISION_CLIP_WIDTH } from './timeline-clip-hit';

describe('visibleClipDetail', () => {
  it('hides every detail layer on a clip too narrow to show any', () => {
    for (const width of [0, 1, 2, 4, 8]) {
      expect(visibleClipDetail(width), `width=${width}`).toEqual({
        label: false,
        timecode: false,
        badges: false,
        fades: false,
      });
    }
  });

  it('keeps the pre-existing strict label gate at 40 px', () => {
    expect(MIN_LABEL_CLIP_WIDTH).toBe(40);
    expect(visibleClipDetail(MIN_LABEL_CLIP_WIDTH).label).toBe(false);
    expect(visibleClipDetail(MIN_LABEL_CLIP_WIDTH + 0.5).label).toBe(true);
  });

  it('keeps the pre-existing strict timecode gate at 80 px', () => {
    expect(MIN_TIMECODE_CLIP_WIDTH).toBe(80);
    expect(visibleClipDetail(MIN_TIMECODE_CLIP_WIDTH).timecode).toBe(false);
    expect(visibleClipDetail(MIN_TIMECODE_CLIP_WIDTH + 0.5).timecode).toBe(true);
  });

  it('turns badges and fades on at the 16 px narrow-clip floor', () => {
    expect(MIN_BADGE_CLIP_WIDTH).toBe(MIN_PRECISION_CLIP_WIDTH);
    expect(MIN_FADE_CLIP_WIDTH).toBe(MIN_PRECISION_CLIP_WIDTH);
    expect(visibleClipDetail(MIN_PRECISION_CLIP_WIDTH - 0.5)).toMatchObject({
      badges: false,
      fades: false,
    });
    expect(visibleClipDetail(MIN_PRECISION_CLIP_WIDTH)).toMatchObject({
      badges: true,
      fades: true,
    });
  });

  it('shows one text line but not two in the 41-80 px band', () => {
    expect(visibleClipDetail(60)).toEqual({
      label: true,
      timecode: false,
      badges: true,
      fades: true,
    });
  });

  it('shows every layer at a normal clip width', () => {
    expect(visibleClipDetail(200)).toEqual({
      label: true,
      timecode: true,
      badges: true,
      fades: true,
    });
  });
});
