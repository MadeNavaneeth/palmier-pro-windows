/**
 * applyCaptionCues: one fresh video track, frame-snapped cues from seconds,
 * count returned, and the placement contract every caption surface shares --
 * anchor on the source asset, clamp into representable frames, sanitize the
 * text, ONE undo step. The planner supplies the cues; this pins
 * materialization, and the SRT/VTT importer places through the same math.
 */
import { describe, it, expect } from 'vitest';
import { EditorController } from '../editor/controller';
import { MAX_FRAME } from '../utils/safe-number';
import { TITLE_TEXT_MAX_LENGTH, sanitizeTitleText } from '../editor/title';
import { adjustCaptionPlacements, applyCaptionCues, resolveImportedCaptionPlacements } from './apply';

/** A 30-minute podcast asset on track A1, the reported failure case. */
function podcastAt(startFrame: number): { editor: EditorController; audioTrackId: string } {
  const editor = new EditorController();
  editor.addMedia({
    id: 'podcast', path: 'C:/media/ep1.wav', filename: 'ep1.wav', type: 'audio',
    duration: 1800, fileSize: 1024, addedAt: new Date().toISOString(),
  });
  const audioTrackId = editor.getTracks().find((t) => t.type === 'audio')!.id;
  editor.addClip({ assetId: 'podcast', trackId: audioTrackId, startFrame, durationFrames: 30 * 1800 });
  return { editor, audioTrackId };
}

function captionClips(editor: EditorController, trackId: string) {
  return editor.getClips().filter((c) => c.trackId === trackId);
}

describe('applyCaptionCues (#91/#39 wiring)', () => {
  it('places each cue on one new video track at fps-scaled frames', () => {
    const editor = new EditorController();
    const before = editor.getTracks().filter((t) => t.type === 'video').length;

    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'Hello world' },
      { startSec: 5.5, endSec: 6.25, text: 'Second cue' },
    ]);

    expect(result.count).toBe(2);
    const videoTracks = editor.getTracks().filter((t) => t.type === 'video');
    expect(videoTracks.length).toBe(before + 1);

    const trackId = result.trackId;
    const clips = editor.getClips().filter((c) => c.trackId === trackId);
    expect(clips).toHaveLength(2);
    // 30fps project: 0s→0, 1s→30; 5.5s→165, 6.25s→187 (duration 22).
    expect(clips[0]).toMatchObject({ startFrame: 0, durationFrames: 30, type: 'title' });
    expect(clips[1]).toMatchObject({ startFrame: 165, durationFrames: 23 });
  });

  it('clamps negative starts to zero', () => {
    const editor = new EditorController();
    const result = applyCaptionCues(editor, [
      { startSec: -0.4, endSec: 0.8, text: 'early' },
    ]);
    expect(result.count).toBe(1);
    const clip = editor.getClips().at(-1)!;
    expect(clip.startFrame).toBe(0);
  });

  // ─── Anchoring: the settled question ───────────────────────────────────
  //
  // A cue's seconds are relative to the source it came from. Placing them at
  // `startSec * fps` silently assumed the source begins at frame 0, so every
  // cue of a clip placed later landed exactly as many frames early as the
  // clip sits late -- 900 frames / 30.000s for a podcast starting at 30s.

  it('anchors cues to the source asset, not to frame 0', () => {
    const { editor } = podcastAt(900);

    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 2, text: 'Welcome to episode one.' },
      { startSec: 600, endSec: 602, text: 'Ten minutes in.' },
    ], { assetId: 'podcast' });

    // 30fps: 900 + [0s,2s) -> [900, 960); 900 + [600s,602s) -> [18900, 18960).
    // The final cue then takes the upstream #510 trailing hold: +15 frames
    // (0.5s at 30fps), with room to the 54900-frame timeline end.
    const clips = captionClips(editor, result.trackId);
    expect(clips.map((c) => c.startFrame)).toEqual([900, 18900]);
    expect(clips.map((c) => c.durationFrames)).toEqual([60, 75]);
  });

  it('places the same cues through the SRT importer (exact timing, no #510 hold)', () => {
    const { editor } = podcastAt(900);
    const videoTrackId = editor.getTracks().find((t) => t.type === 'video')!.id;
    const srt = [
      '1', '00:00:00,000 --> 00:00:02,000', 'Welcome to episode one.', '',
      '2', '00:10:00,000 --> 00:10:02,000', 'Ten minutes in.', '',
    ].join('\n');

    const transcriber = applyCaptionCues(editor, [
      { startSec: 0, endSec: 2, text: 'Welcome to episode one.' },
      { startSec: 600, endSec: 602, text: 'Ten minutes in.' },
    ], { assetId: 'podcast' });

    const imported = editor.importSrt(videoTrackId, srt, 900);
    const frames = (ids: string[]) => ids
      .map((id) => editor.getClips().find((c) => c.id === id)!)
      .map((c) => [c.startFrame, c.durationFrames]);
    // Generation timing (#510) is the one deliberate divergence: the final
    // generated cue is held +15 frames while the importer keeps exact cue
    // timing for non-overlapping cues (its #518 pass resolves overlaps
    // only). Starts and every non-final range stay identical here.
    expect(frames(captionClips(editor, transcriber.trackId).map((c) => c.id)))
      .toEqual([[900, 60], [18900, 75]]);
    expect(frames(imported)).toEqual([[900, 60], [18900, 60]]);
  });

  it('keeps a source at frame 0 (and the playhead fallback) exactly as before', () => {
    const { editor } = podcastAt(0);
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 2, text: 'At the head.' },
      { startSec: 600, endSec: 602, text: 'Ten minutes in.' },
    ], { assetId: 'podcast' });

    expect(captionClips(editor, result.trackId).map((c) => c.startFrame)).toEqual([0, 18000]);

    // No asset on the timeline: the playhead is the base, as the importer's.
    const off = new EditorController();
    off.setPlayhead(450);
    const anchored = applyCaptionCues(off, [{ startSec: 1, endSec: 2, text: 'From the playhead.' }]);
    expect(captionClips(off, anchored.trackId)[0]!.startFrame).toBe(480);
  });

  it('anchors to the earliest clip when the source is used more than once', () => {
    const { editor, audioTrackId } = podcastAt(900);
    editor.addClip({ assetId: 'podcast', trackId: audioTrackId, startFrame: 5400, durationFrames: 300 });

    const result = applyCaptionCues(editor, [{ startSec: 1, endSec: 2, text: 'Reused.' }], { assetId: 'podcast' });
    expect(captionClips(editor, result.trackId)[0]!.startFrame).toBe(930);
  });

  // ─── Clamping: a cue may never write an unrepresentable frame ───────────

  it('keeps placement inside the representable frame range at the timeline end', () => {
    const editor = new EditorController();
    editor.setPlayhead(MAX_FRAME - 2);

    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 2, text: 'last frames' },
      { startSec: 10, endSec: 12, text: 'past the end' },
    ]);

    for (const clip of captionClips(editor, result.trackId)) {
      expect(clip.startFrame).toBeGreaterThanOrEqual(0);
      expect(clip.startFrame).toBeLessThanOrEqual(MAX_FRAME);
      expect(clip.durationFrames).toBeGreaterThanOrEqual(1);
      expect(clip.startFrame + clip.durationFrames).toBeLessThanOrEqual(MAX_FRAME);
    }
  });

  it('clamps absurd provider timings instead of refusing the call', () => {
    const editor = new EditorController();
    const result = applyCaptionCues(editor, [
      { startSec: 1e12, endSec: 1e12 + 5, text: 'absurd start' },
      { startSec: Number.NaN, endSec: 3, text: 'absurd timing' },
    ]);

    expect(result.count).toBe(2);
    for (const clip of captionClips(editor, result.trackId)) {
      expect(clip.startFrame + clip.durationFrames).toBeLessThanOrEqual(MAX_FRAME);
      expect(Number.isFinite(clip.startFrame)).toBe(true);
    }
  });

  // ─── Sanitizing: the same rules the importer applies ───────────────────

  it('sanitizes cue text and does not count a cue it refused', () => {
    const editor = new EditorController();
    const raw = 'clean\u0000\u0007 text\rhere';
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: raw },
      { startSec: 1, endSec: 2, text: '   ' },
      { startSec: 2, endSec: 3, text: 'x'.repeat(TITLE_TEXT_MAX_LENGTH + 1) },
      { startSec: 3, endSec: 4, text: 'kept' },
    ]);

    const clips = captionClips(editor, result.trackId);
    // Identical to what the SRT importer writes for the same raw string.
    expect(clips.map((c) => c.text)).toEqual([sanitizeTitleText(raw), 'kept']);
    expect(clips[0]!.text).toBe('clean texthere'); // NUL/BEL/CR stripped
    // The reported count is what landed, so a UI or agent "placed N" claim
    // can never overstate the timeline.
    expect(result.count).toBe(clips.length);
  });

  // ─── Undo granularity ──────────────────────────────────────────────────

  it('stamps the chosen animation on every placed caption and stores nothing when omitted', () => {
    const editor = new EditorController();
    const animated = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'First' },
      { startSec: 1, endSec: 2, text: 'Second' },
    ], { animation: { preset: 'wordReveal', highlightColor: '#FF000080' } });
    const clips = captionClips(editor, animated.trackId);
    expect(clips.map((c) => c.textAnimationPreset)).toEqual(['wordReveal', 'wordReveal']);
    // Canonicalized like every stored animation field.
    expect(clips.map((c) => c.textAnimationHighlightColor)).toEqual(['#ff000080', '#ff000080']);

    const plain = new EditorController();
    const plainResult = applyCaptionCues(plain, [{ startSec: 0, endSec: 1, text: 'Plain' }]);
    const plainClip = captionClips(plain, plainResult.trackId)[0]!;
    expect(plainClip.textAnimationPreset).toBeUndefined();
    expect(plainClip.textAnimationHighlightColor).toBeUndefined();
  });

  it('is one undoable step: the track and every cue come back together', () => {
    const editor = new EditorController();
    const tracksBefore = editor.getTracks().length;
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'a' },
      { startSec: 1, endSec: 2, text: 'b' },
      { startSec: 2, endSec: 3, text: 'c' },
    ]);

    expect(editor.getClips().filter((c) => c.trackId === result.trackId)).toHaveLength(3);
    expect(editor.undo()).toBe(true);
    expect(editor.getClips()).toHaveLength(0);
    expect(editor.getTracks()).toHaveLength(tracksBefore);
    expect(editor.canUndo()).toBe(false);

    expect(editor.redo()).toBe(true);
    expect(editor.getClips().filter((c) => c.trackId === result.trackId)).toHaveLength(3);
  });

  it('commits a large placement as ONE project mutation, not one per clip', () => {
    const editor = new EditorController();
    let notifications = 0;
    editor.subscribe(() => { notifications += 1; });

    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'a' },
      { startSec: 1, endSec: 2, text: 'b' },
      { startSec: 2, endSec: 3, text: 'c' },
      { startSec: 3, endSec: 4, text: 'd' },
    ]);

    expect(result.count).toBe(4);
    // The track and all four clips publish together exactly once. Undo was
    // already one entry before (the transaction grouped it), but every cue was
    // still a separate full clips-array replacement and notification.
    expect(notifications).toBe(1);
  });

  it('keeps a single cue identical to the per-clip path', () => {
    const editor = new EditorController();
    let notifications = 0;
    editor.subscribe(() => { notifications += 1; });

    const result = applyCaptionCues(editor, [{ startSec: 1, endSec: 2, text: 'Only cue' }]);

    expect(result.count).toBe(1);
    const clips = captionClips(editor, result.trackId);
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({
      type: 'title',
      text: 'Only cue',
      label: 'Only cue',
      startFrame: 30,
      durationFrames: 30,
    });
    expect(notifications).toBe(1);
  });

  it('places nothing when no cue survives validation', () => {
    const editor = new EditorController();
    const tracksBefore = editor.getTracks().length;
    let notifications = 0;
    editor.subscribe(() => { notifications += 1; });

    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: '   ' },
      { startSec: 1, endSec: 2, text: '\u0000\u0007' },
    ]);

    // No stray empty track, no history entry, no partial assignment.
    expect(result).toEqual({ trackId: '', count: 0 });
    expect(editor.getTracks()).toHaveLength(tracksBefore);
    expect(editor.getClips()).toHaveLength(0);
    expect(editor.canUndo()).toBe(false);
    expect(notifications).toBe(0);
  });
});

// ─── Generation timing (upstream PR #510) ─────────────────────────────────
//
// Upstream defaults the close-gaps budget to 0.5s (was 0.25s) and reuses it
// as a trailing hold on the final generated caption, capped at the
// pre-caption timeline end; 0 disables both. Budget frames floor like
// upstream's maximumGapFrames. Windows generated title clips carry no
// per-word timings, so upstream's word-cycle extension has no analogue.
// Overlaps resolve first (upstream #476 pass refined by #506), even at a
// zero budget; see the overlap tables below.

describe('generation timing (#510)', () => {
  const at = (startFrame: number, durationFrames: number) => ({ startFrame, durationFrames });
  const durations = (rows: Array<{ durationFrames: number }>) => rows.map((r) => r.durationFrames);

  it.each([
    // [gapFrames, closeGapSec, firstDuration, finalDuration] — upstream's
    // closesOnlyGapsWithinTheFrameRoundedThreshold table at 30fps, with a
    // timeline end far past the final cue so the hold is never capped.
    [6, 0.25, 27, 28],
    [7, 0.25, 28, 28],
    [8, 0.25, 21, 28],
    [6, 0, 21, 21],
  ])('closes only gaps within the floored threshold (gap %i, %iss)', (gap, sec, first, last) => {
    const rows = adjustCaptionPlacements(
      [at(0, 21), at(21 + gap, 21)],
      { closeGapSec: sec, fps: 30, timelineEndFrame: 1000 },
    );
    expect(durations(rows)).toEqual([first, last]);
  });

  it.each([
    // [timelineEndFrame, closeGapSec, expectedDuration] — upstream's
    // holdsTheFinalCaptionWithinTheTimeline table: full budget, capped at
    // the timeline end, and disabled at zero.
    [100, 0.5, 16],
    [10, 0.5, 10],
    [100, 0, 1],
  ])('holds the final caption within the timeline (%i, %is)', (timelineEnd, sec, expected) => {
    const rows = adjustCaptionPlacements(
      [at(0, 1)],
      { closeGapSec: sec, fps: 30, timelineEndFrame: timelineEnd },
    );
    expect(durations(rows)).toEqual([expected]);
  });

  it('is byte-identical when the rules do not trigger', () => {
    const rows = [at(0, 21), at(100, 21)];
    // Gap of 79 frames exceeds the 15-frame budget, and the final cue
    // already ends at the timeline end, so nothing may move.
    const adjusted = adjustCaptionPlacements(rows, {
      closeGapSec: 0.5, fps: 30, timelineEndFrame: 121,
    });
    expect(adjusted).toEqual(rows);
    expect(adjusted).not.toBe(rows);
  });

  it('falls back to the 0.5s upstream default for an unusable budget', () => {
    const rows = adjustCaptionPlacements([at(0, 1)], {
      closeGapSec: Number.NaN, fps: 30, timelineEndFrame: 100,
    });
    expect(durations(rows)).toEqual([16]);
  });

  // Overlap resolution (upstream adjustedCaptionTiming, #476 refined by
  // #506): overlaps resolve BEFORE gap closing, even at a zero budget, and
  // no caption is dropped. Tables mirror upstream's CaptionSpecBuilderTests
  // overlap cases, with placement durations standing in for spec durations.
  it.each([
    // [placements, closeGapSec, timelineEndFrame, expected] with starts, durations
    // trimsOverlapsWhenGapClosingIsDisabled: wider overlap truncates previous.
    [[[0, 21], [20, 21]], 0, 1000, [[0, 20], [20, 21]]],
    // shorterPreviousCaptionOwnsOverlappingFrames: 1-frame collision, the
    // shorter original owns it, so the next caption shifts preserving its end.
    [[[0, 5], [4, 21]], 0, 1000, [[0, 5], [5, 20]]],
    // shorterNextCaptionOwnsOverlappingFrames: 1-frame overlap but the
    // previous is longer, so the previous truncates at the next start.
    [[[0, 21], [20, 5]], 0, 1000, [[0, 20], [20, 5]]],
    // laterCaptionWinsEqualDurationTie: equal originals truncate previous.
    [[[0, 5], [4, 5]], 0, 1000, [[0, 4], [4, 5]]],
    // sameFrameCaptionsRemainSeparateAndCapped: previous capped to 1 frame,
    // next shifted to the previous end preserving its own end.
    [[[0, 21], [0, 5]], 0, 1000, [[0, 1], [1, 4]]],
    // sameFrameCollisionChainPreservesEveryCaption.
    [[[0, 3], [0, 2], [0, 1]], 0, 1000, [[0, 1], [1, 1], [2, 1]]],
    // trimsNestedOverlapsWithoutExtendingAcrossALongGap (default 0.5s budget,
    // timeline end 61): outer truncates at the nested start, the 16-frame gap
    // exceeds the 15-frame budget, and the final caption holds 9 frames.
    [[[0, 21], [10, 5], [31, 21]], 0.5, 61, [[0, 10], [10, 5], [31, 30]]],
  ])('resolves overlaps per upstream (%j)', (placements, sec, timelineEndFrame, expected) => {
    const rows = adjustCaptionPlacements(
      (placements as Array<[number, number]>).map(([s, d]) => at(s, d)),
      { closeGapSec: sec as number, fps: 30, timelineEndFrame: timelineEndFrame as number },
    );
    expect(rows).toEqual(
      (expected as Array<[number, number]>).map(([s, d]) => at(s, d)),
    );
  });

  it('resolves overlaps before the final hold (no earlier overlap suppresses it)', () => {
    // Wider overlap truncates the first caption at the second start, then
    // the final caption holds the full 15-frame budget into the room left.
    const rows = adjustCaptionPlacements(
      [at(0, 30), at(20, 10)],
      { closeGapSec: 0.5, fps: 30, timelineEndFrame: 100 },
    );
    expect(rows).toEqual([at(0, 20), at(20, 25)]);
  });

  it('places overlapping generated cues without overlap on the timeline', () => {
    const editor = new EditorController();
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'one' },
      { startSec: 0.9, endSec: 1.6, text: 'two' },
    ]);
    // Placements [0,30] and [27,21]: the overlap truncates 'one' at 27;
    // the empty timeline gives the final hold no room.
    expect(captionClips(editor, result.trackId).map((c) => [c.startFrame, c.durationFrames]))
      .toEqual([[0, 27], [27, 21]]);
  });

  it('applies gap closing on the generation path, capped by the timeline end', () => {
    const editor = new EditorController();
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 0.7, text: 'one' },
      { startSec: 0.9, endSec: 1.6, text: 'two' },
    ]);
    // Empty timeline: timeline end is 0, so only the 6-frame gap closes
    // (21 -> 27 frames); the final hold is capped away entirely.
    expect(captionClips(editor, result.trackId).map((c) => c.durationFrames)).toEqual([27, 21]);
  });

  it('never lets a sanitizer-rejected cue steer surviving timing', () => {
    const editor = new EditorController();
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'one' },
      // 301 chars: sanitizeTitleText refuses it (null), so it must not
      // attract a gap-close extension from 'one' nor count as placed.
      { startSec: 1.2, endSec: 2, text: 'x'.repeat(TITLE_TEXT_MAX_LENGTH + 1) },
      { startSec: 3, endSec: 4, text: 'three' },
    ]);
    const clips = captionClips(editor, result.trackId);
    expect(clips.map((c) => c.text)).toEqual(['one', 'three']);
    // 'one' stays 30 frames: the rejected cue at frame 36 never closes it,
    // and the real 60-frame gap to 'three' exceeds the 15-frame budget.
    expect(clips.map((c) => c.durationFrames)).toEqual([30, 30]);
    expect(result.count).toBe(2);
  });

  it('holds the surviving final caption when the last cue is rejected', () => {
    const { editor } = podcastAt(900);
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 1, text: 'one' },
      { startSec: 1.2, endSec: 1.4, text: 'x'.repeat(TITLE_TEXT_MAX_LENGTH + 1) },
    ], { assetId: 'podcast' });
    // The rejected cue is not the final caption: 'one' is, and its hold
    // (+15 frames) must not be swallowed by the dropped cue after it.
    expect(captionClips(editor, result.trackId).map((c) => c.durationFrames)).toEqual([45]);
  });

  it('keeps exact cue timing when closeGapSec is 0', () => {
    const { editor } = podcastAt(900);
    const result = applyCaptionCues(editor, [
      { startSec: 0, endSec: 2, text: 'Welcome to episode one.' },
      { startSec: 600, endSec: 602, text: 'Ten minutes in.' },
    ], { assetId: 'podcast', closeGapSec: 0 });
    expect(captionClips(editor, result.trackId).map((c) => c.durationFrames)).toEqual([60, 60]);
  });
});

// Import timing (upstream #518): same overlap pass as generation with the
// budget at zero — no gap closing, no trailing hold — plus the Windows
// ceiling re-clamp so a same-frame shift at MAX_FRAME - 1 cannot write a
// start past the representable range.
describe('resolveImportedCaptionPlacements (#518)', () => {
  const at = (startFrame: number, durationFrames: number) => ({ startFrame, durationFrames });

  it('does not close gaps or hold the final cue', () => {
    // A 6-frame gap and a lone final cue both stay exact at a zero budget.
    expect(resolveImportedCaptionPlacements([at(0, 21), at(27, 21)], 30))
      .toEqual([at(0, 21), at(27, 21)]);
    expect(resolveImportedCaptionPlacements([at(0, 1)], 30)).toEqual([at(0, 1)]);
  });

  it('re-clamps same-frame shifts at the frame ceiling', () => {
    const rows = resolveImportedCaptionPlacements(
      [at(MAX_FRAME - 1, 1), at(MAX_FRAME - 1, 1)],
      30,
    );
    expect(rows).toEqual([at(MAX_FRAME - 1, 1), at(MAX_FRAME - 1, 1)]);
    for (const row of rows) {
      expect(row.startFrame + row.durationFrames).toBeLessThanOrEqual(MAX_FRAME);
    }
  });
});
