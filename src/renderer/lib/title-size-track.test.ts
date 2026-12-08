/**
 * Unit coverage for the Inspector's paired title Size keyframe rules.
 *
 * Upstream animates text size as one scalar; this model has per-axis scale
 * tracks, so the Inspector pairs them behind one Size control. The
 * load-bearing properties pinned here: the control shows the factor the
 * renderer actually applies, a write stores that factor on BOTH axes, the
 * first keyframe never changes the rendered size (even when the static axes
 * differ), only title clips are served, and one user edit lands as exactly one
 * undo step.
 */

import { describe, expect, it } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { titleTextScaleAt } from '../../shared/editor/title';
import type { Clip } from '../../shared/types/project';
import {
  titleSizeAt,
  titleSizeEasing,
  titleSizeFrames,
  titleSizeTracksOf,
  withTitleSizeEasing,
  withTitleSizeKeyframe,
  withoutTitleSizeKeyframe,
  writeTitleSizeEdit,
} from './title-size-track';

/** The fields the title-size helpers read; the rest of Clip is irrelevant. */
function titleClip(overrides: Partial<Clip>): Clip {
  return {
    id: 'title-1',
    type: 'title',
    startFrame: 0,
    durationFrames: 90,
    scaleX: 1,
    scaleY: 1,
    ...overrides,
  } as Clip;
}

describe('titleSizeTracksOf', () => {
  it('serves title clips with their paired tracks', () => {
    const motionScaleX = [{ frame: 0, value: 1 }, { frame: 30, value: 2 }];
    expect(titleSizeTracksOf({ type: 'title', motionScaleX })).toEqual({
      motionScaleX,
      motionScaleY: undefined,
    });
  });

  it('refuses every other clip type', () => {
    // Non-title clips keep the independent per-axis chips in MotionControls;
    // the paired Size control must not appear for them.
    for (const type of ['video', 'image', 'shape', 'audio', 'generated'] as const) {
      expect(titleSizeTracksOf({ type })).toBeNull();
    }
  });
});

describe('titleSizeFrames', () => {
  it('is the ascending union of both axes, without duplicates', () => {
    expect(titleSizeFrames({
      motionScaleX: [{ frame: 30, value: 1 }, { frame: 0, value: 1 }],
      motionScaleY: [{ frame: 60, value: 2 }, { frame: 30, value: 1.5 }],
    })).toEqual([0, 30, 60]);
  });

  it('is empty with no tracks', () => {
    expect(titleSizeFrames({})).toEqual([]);
  });
});

describe('titleSizeAt', () => {
  it('is 1 when nothing is animated', () => {
    expect(titleSizeAt({}, 2, 0.5, 10)).toBe(1);
  });

  it('samples the animated axes and takes the minimum ratio', () => {
    // The title renderer applies min(width ratio, height ratio), so the
    // control must show the smaller axis, not whichever one is first.
    expect(titleSizeAt({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 6 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 60, value: 4 }],
    }, 1, 1, 60)).toBe(4);
  });

  it('ignores an absent axis instead of capping growth at the static scale', () => {
    expect(titleSizeAt({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 4 }],
    }, 1, 1, 60)).toBe(4);
  });

  it('agrees with the renderer factor titleTextScaleAt', () => {
    const clip = titleClip({
      scaleX: 1,
      scaleY: 2,
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 3 }],
      motionScaleY: [{ frame: 0, value: 2 }, { frame: 30, value: 3 }],
    });
    for (const frame of [0, 15, 30, 45]) {
      expect(titleSizeAt(
        { motionScaleX: clip.motionScaleX, motionScaleY: clip.motionScaleY },
        clip.scaleX,
        clip.scaleY,
        frame,
      )).toBe(titleTextScaleAt(clip, frame));
    }
  });

  it('degrades a non-positive ratio to 1 like the renderer', () => {
    expect(titleSizeAt({
      motionScaleX: [{ frame: 0, value: -1 }, { frame: 30, value: -2 }],
    }, 1, 1, 30)).toBe(1);
  });

  it('is 1 when an animated axis has an invalid static base', () => {
    // titleTextScaleAt returns 1 there; a ratio against a substituted base
    // would show a size the renderer never applies.
    const tracks = { motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }] };
    for (const base of [0, -1, Number.NaN]) {
      expect(titleSizeAt(tracks, base, 1, 30)).toBe(1);
      expect(titleSizeAt(tracks, base, 1, 30)).toBe(
        titleTextScaleAt(titleClip({ scaleX: base, motionScaleX: tracks.motionScaleX }), 30),
      );
    }
  });
});

describe('withTitleSizeKeyframe', () => {
  it('stores the same factor on both axes times each static scale', () => {
    // Equal FACTORS, not equal absolute values: on scaleY=2 the y track must
    // hold 3 for a 1.5x size, or the renderer would show it at 0.75x.
    const clip = titleClip({ scaleX: 1, scaleY: 2 });
    const next = withTitleSizeKeyframe({}, 30, 1.5, clip.scaleX, clip.scaleY);
    expect(next.motionScaleX).toEqual([{ frame: 30, value: 1.5 }]);
    expect(next.motionScaleY).toEqual([{ frame: 30, value: 3 }]);
    expect(titleTextScaleAt({
      ...clip,
      motionScaleX: next.motionScaleX,
      motionScaleY: next.motionScaleY,
    }, 30)).toBe(1.5);
  });

  it('does not change the rendered size on the first add, even on unequal bases', () => {
    const clip = titleClip({ scaleX: 1, scaleY: 2 });
    // The field shows 1 (the static factor), so the write it triggers must
    // render 1 too - the old equal-absolute-values pair rendered 0.5x here.
    const factor = titleSizeAt({}, clip.scaleX, clip.scaleY, 10);
    expect(factor).toBe(1);
    const next = withTitleSizeKeyframe({}, 10, factor, clip.scaleX, clip.scaleY);
    expect(titleTextScaleAt({
      ...clip,
      motionScaleX: next.motionScaleX,
      motionScaleY: next.motionScaleY,
    }, 10)).toBe(1);
  });

  it('inserts sorted and keeps the other frames of each axis', () => {
    const next = withTitleSizeKeyframe({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
      motionScaleY: [{ frame: 0, value: 1 }],
    }, 30, 1.5, 1, 1);
    expect(next.motionScaleX).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 1.5 },
      { frame: 60, value: 2 },
    ]);
    expect(next.motionScaleY).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 1.5 },
    ]);
  });

  it('updates an occupied frame on both axes and keeps its easing', () => {
    const next = withTitleSizeKeyframe({
      motionScaleX: [{ frame: 30, value: 1, easing: 'easeIn' }],
      motionScaleY: [{ frame: 30, value: 2 }],
    }, 30, 1.25, 1, 1);
    // Replacing the value must not silently linearize the segment.
    expect(next.motionScaleX).toEqual([{ frame: 30, value: 1.25, easing: 'easeIn' }]);
    expect(next.motionScaleY).toEqual([{ frame: 30, value: 1.25 }]);
  });
});

describe('withoutTitleSizeKeyframe', () => {
  it('removes the frame from both axes', () => {
    expect(withoutTitleSizeKeyframe({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      motionScaleY: [{ frame: 30, value: 2 }, { frame: 60, value: 3 }],
    }, 30)).toEqual({
      motionScaleX: [{ frame: 0, value: 1 }],
      motionScaleY: [{ frame: 60, value: 3 }],
    });
  });

  it('clears an axis entirely when its last point is removed', () => {
    expect(withoutTitleSizeKeyframe({
      motionScaleX: [{ frame: 30, value: 2 }],
      motionScaleY: [{ frame: 30, value: 2 }],
    }, 30)).toEqual({ motionScaleX: undefined, motionScaleY: undefined });
  });
});

describe('withTitleSizeEasing', () => {
  it('sets the easing of every segment start on both axes and leaves the last point alone', () => {
    const next = withTitleSizeEasing({
      motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }, { frame: 60, value: 3 }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 60, value: 3 }],
    }, 'easeInOut');
    expect(next.motionScaleX).toEqual([
      { frame: 0, value: 1, easing: 'easeInOut' },
      { frame: 30, value: 2, easing: 'easeInOut' },
      { frame: 60, value: 3 },
    ]);
    expect(next.motionScaleY).toEqual([
      { frame: 0, value: 1, easing: 'easeInOut' },
      { frame: 60, value: 3 },
    ]);
  });

  it('reads the easing from an axis that has a real segment', () => {
    // X's lone point eases no segment, so the selector must show Y's easing -
    // the one the applied choice actually affects.
    expect(titleSizeEasing({
      motionScaleX: [{ frame: 0, value: 1, easing: 'easeOut' }],
      motionScaleY: [{ frame: 0, value: 1, easing: 'easeIn' }, { frame: 30, value: 2 }],
    })).toBe('easeIn');
    // A segment-bearing axis with linear easing still owns the answer: the
    // lone point's easing applies to no segment.
    expect(titleSizeEasing({
      motionScaleX: [{ frame: 0, value: 1, easing: 'easeOut' }],
      motionScaleY: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
    })).toBe('linear');
    expect(titleSizeEasing({ motionScaleX: [{ frame: 0, value: 1, easing: 'easeOut' }] })).toBe('easeOut');
    expect(titleSizeEasing({})).toBe('linear');
  });
});

describe('writeTitleSizeEdit', () => {
  const titleHarness = () => {
    const controller = new EditorController();
    const titleId = controller.addTitleClip({ trackId: 'v1', text: 'Hello', startFrame: 0, durationFrames: 90 });
    expect(titleId).not.toBe('');
    return { controller, titleId };
  };
  const clipOf = (controller: EditorController, clipId: string) =>
    controller.getClips().find((clip) => clip.id === clipId)!;

  it('writes both axes as exactly one undo step', () => {
    const { controller, titleId } = titleHarness();
    const before = controller.getHistoryRevision();

    writeTitleSizeEdit(
      controller,
      titleId,
      withTitleSizeKeyframe({}, 30, 1.5, 1, 1),
      'Set title size keyframe',
    );

    // One history transition for the whole paired write: the user action is
    // one undo step, not one per axis.
    expect(controller.getHistoryRevision() - before).toBe(1);
    expect(clipOf(controller, titleId).motionScaleX).toEqual([{ frame: 30, value: 1.5 }]);
    expect(clipOf(controller, titleId).motionScaleY).toEqual([{ frame: 30, value: 1.5 }]);

    expect(controller.undo()).toBe(true);
    expect(clipOf(controller, titleId).motionScaleX).toBeUndefined();
    expect(clipOf(controller, titleId).motionScaleY).toBeUndefined();
  });

  it('clears both axes when the last paired keyframe is removed', () => {
    const { controller, titleId } = titleHarness();
    writeTitleSizeEdit(controller, titleId, withTitleSizeKeyframe({}, 30, 1.5, 1, 1), 'Set title size keyframe');
    writeTitleSizeEdit(
      controller,
      titleId,
      withoutTitleSizeKeyframe({ motionScaleX: [{ frame: 30, value: 1.5 }], motionScaleY: [{ frame: 30, value: 1.5 }] }, 30),
      'Remove title size keyframe',
    );
    expect(clipOf(controller, titleId).motionScaleX).toBeUndefined();
    expect(clipOf(controller, titleId).motionScaleY).toBeUndefined();
  });

  it('refuses a non-title clip and adds no history', () => {
    const controller = new EditorController();
    controller.addMedia({
      id: 'av', path: 'C:/media/av.mp4', filename: 'av.mp4', type: 'video',
      duration: 600, fileSize: 1, addedAt: '2026-01-01T00:00:00.000Z',
    });
    const videoId = controller.addClip({ assetId: 'av', trackId: 'v1', startFrame: 0, durationFrames: 60 });
    const before = controller.getHistoryRevision();

    writeTitleSizeEdit(controller, videoId, withTitleSizeKeyframe({}, 30, 1.5, 1, 1), 'Set title size keyframe');

    expect(controller.getHistoryRevision()).toBe(before);
    expect(clipOf(controller, videoId).motionScaleX).toBeUndefined();
    expect(clipOf(controller, videoId).motionScaleY).toBeUndefined();
  });

  it('adds no history when the paired write repeats the stored contents', () => {
    const { controller, titleId } = titleHarness();
    writeTitleSizeEdit(controller, titleId, withTitleSizeKeyframe({}, 30, 1.5, 1, 1), 'Set title size keyframe');
    const before = controller.getHistoryRevision();
    // A fresh array with identical contents: the shallow clip compare would
    // call it a change, so the content check is what keeps it out of history.
    writeTitleSizeEdit(controller, titleId, withTitleSizeKeyframe({}, 30, 1.5, 1, 1), 'Set title size keyframe');
    expect(controller.getHistoryRevision()).toBe(before);
  });
});
