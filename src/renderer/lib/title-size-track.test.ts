/**
 * Unit coverage for the Inspector's paired title Size keyframe rules.
 *
 * Upstream animates text size as one scalar; this model has per-axis scale
 * tracks, so the Inspector pairs them behind one Size control. The
 * load-bearing properties pinned here: every paired edit touches BOTH axes,
 * the shown value is the effective (smallest) one, only title clips are
 * served, and one user edit lands as exactly one undo step.
 */

import { describe, expect, it } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import {
  titleSizeAt,
  titleSizeEasing,
  titleSizeFrames,
  titleSizeTracksOf,
  titleSizeValueAtFrame,
  withTitleSizeEasing,
  withTitleSizeKeyframe,
  withoutTitleSizeKeyframe,
  writeTitleSizeEdit,
} from './title-size-track';

describe('titleSizeTracksOf', () => {
  it('serves title clips with their paired tracks', () => {
    const scaleX = [{ frame: 0, value: 1 }, { frame: 30, value: 2 }];
    expect(titleSizeTracksOf({ type: 'title', motionScaleX: scaleX })).toEqual({
      scaleX,
      scaleY: undefined,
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
      scaleX: [{ frame: 30, value: 1 }, { frame: 0, value: 1 }],
      scaleY: [{ frame: 60, value: 2 }, { frame: 30, value: 1.5 }],
    })).toEqual([0, 30, 60]);
  });

  it('is empty with no tracks', () => {
    expect(titleSizeFrames({})).toEqual([]);
  });
});

describe('titleSizeAt', () => {
  it('falls back to the smaller static scale when nothing is animated', () => {
    expect(titleSizeAt({}, 2, 0.5, 10)).toBe(0.5);
  });

  it('samples the animated axes and takes the minimum', () => {
    // The title renderer applies min(width ratio, height ratio), so the
    // control must show the smaller axis, not whichever one is first.
    expect(titleSizeAt({
      scaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 3 }],
      scaleY: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
    }, 1, 1, 60)).toBe(2);
  });

  it('ignores an absent axis instead of capping growth at the static scale', () => {
    expect(titleSizeAt({
      scaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 4 }],
    }, 1, 1, 60)).toBe(4);
  });

  it('clamps beyond the track ends like playback evaluation', () => {
    const tracks = { scaleX: [{ frame: 30, value: 1 }, { frame: 60, value: 2 }] };
    expect(titleSizeAt(tracks, 1, 1, 0)).toBe(1);
    expect(titleSizeAt(tracks, 1, 1, 90)).toBe(2);
  });
});

describe('titleSizeValueAtFrame', () => {
  it('shows the smaller stored axis value at that exact frame', () => {
    expect(titleSizeValueAtFrame({
      scaleX: [{ frame: 30, value: 2 }],
      scaleY: [{ frame: 30, value: 1.5 }],
    }, 30)).toBe(1.5);
  });

  it('is undefined for a frame with no keyframe', () => {
    expect(titleSizeValueAtFrame({ scaleX: [{ frame: 30, value: 2 }] }, 31)).toBeUndefined();
  });
});

describe('withTitleSizeKeyframe', () => {
  it('creates the same point on both axes from nothing', () => {
    expect(withTitleSizeKeyframe({}, 30, 1.5)).toEqual({
      scaleX: [{ frame: 30, value: 1.5 }],
      scaleY: [{ frame: 30, value: 1.5 }],
    });
  });

  it('inserts sorted and keeps the other frames of each axis', () => {
    const next = withTitleSizeKeyframe({
      scaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
      scaleY: [{ frame: 0, value: 1 }],
    }, 30, 1.5);
    expect(next.scaleX).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 1.5 },
      { frame: 60, value: 2 },
    ]);
    expect(next.scaleY).toEqual([
      { frame: 0, value: 1 },
      { frame: 30, value: 1.5 },
    ]);
  });

  it('updates an occupied frame on both axes instead of duplicating it', () => {
    const next = withTitleSizeKeyframe({
      scaleX: [{ frame: 30, value: 1 }],
      scaleY: [{ frame: 30, value: 2 }],
    }, 30, 1.25);
    expect(next.scaleX).toEqual([{ frame: 30, value: 1.25 }]);
    expect(next.scaleY).toEqual([{ frame: 30, value: 1.25 }]);
  });
});

describe('withoutTitleSizeKeyframe', () => {
  it('removes the frame from both axes', () => {
    expect(withoutTitleSizeKeyframe({
      scaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      scaleY: [{ frame: 30, value: 2 }, { frame: 60, value: 3 }],
    }, 30)).toEqual({
      scaleX: [{ frame: 0, value: 1 }],
      scaleY: [{ frame: 60, value: 3 }],
    });
  });

  it('clears an axis entirely when its last point is removed', () => {
    expect(withoutTitleSizeKeyframe({
      scaleX: [{ frame: 30, value: 2 }],
      scaleY: [{ frame: 30, value: 2 }],
    }, 30)).toEqual({ scaleX: undefined, scaleY: undefined });
  });
});

describe('withTitleSizeEasing', () => {
  it('sets the easing of every segment start on both axes and leaves the last point alone', () => {
    const next = withTitleSizeEasing({
      scaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }, { frame: 60, value: 3 }],
      scaleY: [{ frame: 0, value: 1 }, { frame: 60, value: 3 }],
    }, 'easeInOut');
    expect(next.scaleX).toEqual([
      { frame: 0, value: 1, easing: 'easeInOut' },
      { frame: 30, value: 2, easing: 'easeInOut' },
      { frame: 60, value: 3 },
    ]);
    expect(next.scaleY).toEqual([
      { frame: 0, value: 1, easing: 'easeInOut' },
      { frame: 60, value: 3 },
    ]);
  });

  it('reads back the first segment easing for the selector', () => {
    expect(titleSizeEasing({ scaleX: [{ frame: 0, value: 1, easing: 'easeOut' }] })).toBe('easeOut');
    expect(titleSizeEasing({ scaleY: [{ frame: 0, value: 1, easing: 'easeIn' }] })).toBe('easeIn');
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

    writeTitleSizeEdit(controller, titleId, withTitleSizeKeyframe({}, 30, 1.5), 'Set title size keyframe');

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
    writeTitleSizeEdit(controller, titleId, withTitleSizeKeyframe({}, 30, 1.5), 'Set title size keyframe');
    writeTitleSizeEdit(controller, titleId, withoutTitleSizeKeyframe({ scaleX: [{ frame: 30, value: 1.5 }], scaleY: [{ frame: 30, value: 1.5 }] }, 30), 'Remove title size keyframe');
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

    writeTitleSizeEdit(controller, videoId, withTitleSizeKeyframe({}, 30, 1.5), 'Set title size keyframe');

    expect(controller.getHistoryRevision()).toBe(before);
    expect(clipOf(controller, videoId).motionScaleX).toBeUndefined();
    expect(clipOf(controller, videoId).motionScaleY).toBeUndefined();
  });

  it('adds no history for a paired write that changes nothing', () => {
    const { controller, titleId } = titleHarness();
    const tracks = { scaleX: [{ frame: 30, value: 1.5 }], scaleY: [{ frame: 30, value: 1.5 }] };
    writeTitleSizeEdit(controller, titleId, tracks, 'Set title size keyframe');
    const before = controller.getHistoryRevision();
    writeTitleSizeEdit(controller, titleId, tracks, 'Set title size keyframe');
    expect(controller.getHistoryRevision()).toBe(before);
  });
});
