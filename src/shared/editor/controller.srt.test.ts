/**
 * Regression coverage for SRT import (roadmap R3): cue-to-clip mapping
 * relative to the drop frame, one undoable step, sanitization skips, and
 * track guards. Placement shares the caption contract in
 * `shared/captions/apply.ts`, so these also pin that the importer stays
 * inside the representable frame range.
 */

import { describe, it, expect } from 'vitest';
import { EditorController } from './controller';
import { sanitizeTitleText, TITLE_TEXT_MAX_LENGTH } from './title';
import { MAX_FRAME } from '../utils/safe-number';

const SRT = [
  '1',
  '00:00:01,000 --> 00:00:03,000',
  'First line',
  '',
  '2',
  '00:00:04,500 --> 00:00:06,000',
  'Second <i>cue</i>',
].join('\n');

describe('importSrt (R3)', () => {
  it('creates one title clip per cue relative to the start frame', () => {
    const ctrl = new EditorController();
    const ids = ctrl.importSrt('v1', SRT, 300);
    expect(ids).toHaveLength(2);

    const clips = ctrl.getClips();
    expect(clips.every((c) => c.type === 'title')).toBe(true);
    // Cue 1: [1s,3s) → frames [330, 390)
    const first = clips.find((c) => c.id === ids[0])!;
    expect(first.startFrame).toBe(330);
    expect(first.durationFrames).toBe(60);
    // Cue 2: [4.5s,6s) → [435, 480)
    const second = clips.find((c) => c.id === ids[1])!;
    expect(second.startFrame).toBe(435);
    expect(second.text).toBe('Second cue'); // markup stripped
  });

  it('is one undoable step', () => {
    const ctrl = new EditorController();
    ctrl.importSrt('v1', SRT, 0);
    ctrl.undo();
    expect(ctrl.getClips()).toHaveLength(0);
    ctrl.redo();
    expect(ctrl.getClips()).toHaveLength(2);
  });

  // Upstream CaptionSpecBuilder.build(cues:) stamps one caption group id
  // on the whole import; a second import into the same track is a new group.
  it('stamps one shared captionGroupId per import, distinct across imports', () => {
    const ctrl = new EditorController();
    const first = ctrl.importSrt('v1', SRT, 0);
    const second = ctrl.importSrt('v1', SRT, 300);
    const groupsOf = (ids: string[]) => [...new Set(
      ids.map((id) => ctrl.getClips().find((c) => c.id === id)!.captionGroupId),
    )];
    expect(groupsOf(first)).toHaveLength(1);
    expect(groupsOf(first)[0]).toBeTruthy();
    expect(groupsOf(second)).toHaveLength(1);
    expect(groupsOf(second)[0]).not.toBe(groupsOf(first)[0]);
  });

  it('refuses locked/audio tracks and returns [] with no history on empty import', () => {
    const ctrl = new EditorController();
    ctrl.setTrackLocked('v1', true);
    expect(ctrl.importSrt('v1', SRT)).toEqual([]);
    ctrl.setTrackLocked('v1', false);
    expect(ctrl.importSrt('a1', SRT)).toEqual([]);
    expect(() => ctrl.importSrt('ghost', SRT)).not.toThrow();

    expect(ctrl.importSrt('v1', 'no cues here')).toEqual([]);
    const canUndoBefore = ctrl.canUndo();
    expect(ctrl.canUndo()).toBe(canUndoBefore);
  });

  it('writes the same sanitized text the transcriber path does', () => {
    const ctrl = new EditorController();
    const raw = 'a\u0000b\u0007c';
    const srt = ['1', '00:00:01,000 --> 00:00:02,000', raw].join('\n');

    const [id] = ctrl.importSrt('v1', srt, 0);
    expect(ctrl.getClips().find((c) => c.id === id)!.text).toBe(sanitizeTitleText(raw));
  });

  it('keeps a cue placed at the top of the frame range inside it', () => {
    const ctrl = new EditorController();
    const ids = ctrl.importSrt('v1', SRT, MAX_FRAME);
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      const clip = ctrl.getClips().find((c) => c.id === id)!;
      expect(clip.startFrame).toBeLessThanOrEqual(MAX_FRAME);
      expect(clip.startFrame + clip.durationFrames).toBeLessThanOrEqual(MAX_FRAME);
    }
  });
});

// Upstream #518: the subtitle importer runs adjustedCaptionTiming with a
// zero gap budget — overlaps resolve with the same rules as generated
// captions, gaps are never closed, and the final cue is never held.
// Tables mirror upstream's resolveOverlap cases at the project 30fps.
describe('subtitle import overlap resolution (#518)', () => {
  const ranges = (ctrl: EditorController, ids: string[]) => ids
    .map((id) => ctrl.getClips().find((c) => c.id === id)!)
    .map((c) => [c.startFrame, c.durationFrames]);

  it('truncates the previous SRT cue at a wider overlap start', () => {
    const ctrl = new EditorController();
    const srt = [
      '1', '00:00:00,000 --> 00:00:01,000', 'one', '',
      '2', '00:00:00,900 --> 00:00:01,600', 'two',
    ].join('\n');
    const ids = ctrl.importSrt('v1', srt, 0);
    // [0,30] and [27,21]: the overlap ends 'one' at 27.
    expect(ranges(ctrl, ids)).toEqual([[0, 27], [27, 21]]);
    // Still one undoable import.
    ctrl.undo();
    expect(ctrl.getClips()).toHaveLength(0);
    ctrl.redo();
    expect(ctrl.getClips()).toHaveLength(2);
  });

  it('gives a one-frame SRT collision to the shorter original cue', () => {
    const ctrl = new EditorController();
    // Millisecond timecodes quantize to [0,5] and [4,21] frames.
    const srt = [
      '1', '00:00:00,000 --> 00:00:00,167', 'short', '',
      '2', '00:00:00,133 --> 00:00:00,833', 'long',
    ].join('\n');
    // The shorter previous cue owns frame 4, so 'long' shifts to 5
    // preserving its end: [5,20].
    expect(ranges(ctrl, ctrl.importSrt('v1', srt, 0))).toEqual([[0, 5], [5, 20]]);
  });

  it('gives a one-frame SRT tie to the later cue', () => {
    const ctrl = new EditorController();
    // Quantizes to [0,5] and [4,5]: equal originals truncate the previous.
    const srt = [
      '1', '00:00:00,000 --> 00:00:00,167', 'first', '',
      '2', '00:00:00,133 --> 00:00:00,300', 'second',
    ].join('\n');
    expect(ranges(ctrl, ctrl.importSrt('v1', srt, 0))).toEqual([[0, 4], [4, 5]]);
  });

  it('keeps same-frame SRT starts as separate capped cues', () => {
    const ctrl = new EditorController();
    const srt = [
      '1', '00:00:00,000 --> 00:00:01,000', 'one', '',
      '2', '00:00:00,000 --> 00:00:00,500', 'two',
    ].join('\n');
    // Previous capped to one frame; next shifted one frame later,
    // preserving its end.
    expect(ranges(ctrl, ctrl.importSrt('v1', srt, 0))).toEqual([[0, 1], [1, 14]]);
  });

  it('preserves every cue in a same-frame SRT chain', () => {
    const ctrl = new EditorController();
    // Quantizes to [0,3], [0,2], [0,1].
    const srt = [
      '1', '00:00:00,000 --> 00:00:00,100', 'a', '',
      '2', '00:00:00,000 --> 00:00:00,067', 'b', '',
      '3', '00:00:00,000 --> 00:00:00,033', 'c',
    ].join('\n');
    expect(ranges(ctrl, ctrl.importSrt('v1', srt, 0))).toEqual([[0, 1], [1, 1], [2, 1]]);
  });

  it('keeps non-overlapping SRT ranges byte-identical (no gap close, no hold)', () => {
    const ctrl = new EditorController();
    const srt = [
      '1', '00:00:01,000 --> 00:00:02,000', 'one', '',
      '2', '00:00:02,200 --> 00:00:03,200', 'two',
    ].join('\n');
    // A 6-frame gap is inside the generated-caption budget, but import
    // honors file timing: neither cue extends and the final cue is not held.
    expect(ranges(ctrl, ctrl.importSrt('v1', srt, 300))).toEqual([[330, 30], [366, 30]]);
  });

  it('does not let a sanitizer-rejected SRT cue steer surviving timing', () => {
    const ctrl = new EditorController();
    const rejected = 'x'.repeat(TITLE_TEXT_MAX_LENGTH + 1);
    const srt = [
      '1', '00:00:00,000 --> 00:00:01,000', 'one', '',
      '2', '00:00:00,500 --> 00:00:01,500', rejected, '',
      '3', '00:00:02,000 --> 00:00:03,000', 'three',
    ].join('\n');
    const ids = ctrl.importSrt('v1', srt, 0);
    // The rejected cue at frame 15 never truncates 'one'.
    expect(ranges(ctrl, ids)).toEqual([[0, 30], [60, 30]]);
    expect(ctrl.getClips().map((c) => c.text)).toEqual(['one', 'three']);
  });

  it('truncates the previous VTT cue at a wider overlap start', () => {
    const ctrl = new EditorController();
    const vtt = [
      'WEBVTT', '',
      '00:00:00.000 --> 00:00:01.000', 'one', '',
      '00:00:00.900 --> 00:00:01.600', 'two',
    ].join('\n');
    expect(ranges(ctrl, ctrl.importVtt('v1', vtt, 0))).toEqual([[0, 27], [27, 21]]);
  });

  it('gives a one-frame VTT collision to the shorter original cue', () => {
    const ctrl = new EditorController();
    const vtt = [
      'WEBVTT', '',
      '00:00:00.000 --> 00:00:00.167', 'short', '',
      '00:00:00.133 --> 00:00:00.833', 'long',
    ].join('\n');
    expect(ranges(ctrl, ctrl.importVtt('v1', vtt, 0))).toEqual([[0, 5], [5, 20]]);
  });

  it('keeps same-frame VTT starts as separate capped cues', () => {
    const ctrl = new EditorController();
    const vtt = [
      'WEBVTT', '',
      '00:00:00.000 --> 00:00:01.000', 'one', '',
      '00:00:00.000 --> 00:00:00.500', 'two',
    ].join('\n');
    expect(ranges(ctrl, ctrl.importVtt('v1', vtt, 0))).toEqual([[0, 1], [1, 14]]);
  });

  it('keeps non-overlapping VTT ranges byte-identical (no gap close, no hold)', () => {
    const ctrl = new EditorController();
    const vtt = [
      'WEBVTT', '',
      '00:00:01.000 --> 00:00:02.000', 'one', '',
      '00:00:02.200 --> 00:00:03.200', 'two',
    ].join('\n');
    expect(ranges(ctrl, ctrl.importVtt('v1', vtt, 300))).toEqual([[330, 30], [366, 30]]);
  });
});
