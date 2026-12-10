/**
 * Coverage for the Index Transcript browser (upstream #504).
 *
 * The pure helpers carry the behavior a static render cannot click
 * through: grouping title clips by track, search filtering, the
 * half-open current-row lookup with its overlap fallback, select-and-seek,
 * and clamped arrow-key row movement. The static markup pins the row
 * shape (number, start timecode, duration label, text), the playhead
 * highlight, the sr-only count, and the no-captions empty state that
 * routes to the Captions tab.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip, Timeline, Track } from '../../../shared/types/project';

const mockState = vi.hoisted(() => ({
  timeline: { tracks: [], clips: [], playheadFrame: 0 } as unknown as Timeline,
  selectedClipIds: new Set<string>(),
  selected: [] as string[],
  seeks: [] as number[],
  clearedMarkers: 0,
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({
      project: { updatedAt: 1 },
      activeTimelineId: null,
      getScopeTimeline: () => mockState.timeline,
      getProjectFps: () => 30,
      selectClip: (clipId: string) => { mockState.selected.push(clipId); },
      clearMarkerSelection: () => { mockState.clearedMarkers += 1; },
      deselectAll: () => {},
      setPlayhead: (frame: number) => { mockState.seeks.push(frame); },
      selectedClipIds: mockState.selectedClipIds,
    }),
    { getState: () => ({ project: { updatedAt: 1 } }) },
  ),
}));

const {
  TranscriptIndexBrowser,
  buildTranscriptDocuments,
  currentTranscriptRow,
  filterTranscriptRows,
  jumpToTranscriptRow,
  nextTranscriptRowIndex,
  loadDominantTranscriptDocument,
  pickTranscriptSourceDocument,
  transcriptDurationLabel,
  transcriptIndexDocumentFromResult,
  DOMINANT_TRANSCRIPT_SOURCE_KEY,
} = await import('./TranscriptIndexBrowser');

function track(id: string, name: string, visible = true): Track {
  return { id, name, type: 'video', locked: false, visible, order: 0 };
}

function clip(overrides: Partial<Clip>): Clip {
  return {
    id: 'c-1',
    assetId: '__title__',
    type: 'title',
    trackId: 't-1',
    startFrame: 0,
    durationFrames: 30,
    inPoint: 0,
    outPoint: 30,
    x: 0,
    y: 0,
    width: 100,
    height: 40,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
    text: 'Hello',
    ...overrides,
  } as Clip;
}

function row(id: string, text: string, startFrame: number, endFrame: number) {
  return { id, clipId: id, text, startFrame, endFrame };
}

describe('buildTranscriptDocuments (#504 grouping)', () => {
  it('groups title clips by track, visible tracks first, rows in timeline order', () => {
    const timeline = {
      tracks: [track('hidden-1', 'Video 2', false), track('t-1', 'Video 1'), track('t-2', 'Video 3')],
      clips: [
        clip({ id: 'b', trackId: 't-1', startFrame: 60, text: 'Second cue' }),
        clip({ id: 'a', trackId: 't-1', startFrame: 0, text: 'First\ncue' }),
        clip({ id: 'h', trackId: 'hidden-1', startFrame: 0, text: 'Hidden cue' }),
        clip({ id: 'v', trackId: 't-2', startFrame: 0, type: 'video', text: 'Not a caption' }),
        clip({ id: 'blank', trackId: 't-2', startFrame: 30, text: '  ' }),
      ],
    } as Pick<Timeline, 'tracks' | 'clips'>;
    const documents = buildTranscriptDocuments(timeline);
    expect(documents.map((entry) => entry.trackId)).toEqual(['t-1', 'hidden-1']);
    expect(documents[0].trackName).toBe('Video 1');
    // Planner line breaks collapse into one flowing row line.
    expect(documents[0].rows.map((entry) => entry.text)).toEqual(['First cue', 'Second cue']);
    expect(documents[0].rows[0]).toMatchObject({ id: 'a', clipId: 'a', startFrame: 0, endFrame: 30 });
  });

  it('returns no documents when the timeline has no caption clips', () => {
    expect(buildTranscriptDocuments({ tracks: [track('t-1', 'Video 1')], clips: [] })).toEqual([]);
  });
});

describe('filterTranscriptRows (#504 search)', () => {
  const rows = [
    row('a', 'Opening line', 0, 10),
    row('b', 'A HIDDEN feature', 10, 20),
    row('c', 'Another hidden detail', 20, 30),
  ];

  it('matches case-insensitively with the query trimmed', () => {
    expect(filterTranscriptRows(rows, ' hidden ').map((entry) => entry.id)).toEqual(['b', 'c']);
  });

  it('returns every row for an empty query', () => {
    expect(filterTranscriptRows(rows, '  ')).toHaveLength(3);
  });
});

describe('currentTranscriptRow (#504 playhead row)', () => {
  it('uses half-open ranges', () => {
    const rows = [row('first', 'First', 0, 10), row('second', 'Second', 10, 20)];
    expect(currentTranscriptRow(rows, -1)).toBeNull();
    expect(currentTranscriptRow(rows, 0)?.id).toBe('first');
    expect(currentTranscriptRow(rows, 9)?.id).toBe('first');
    expect(currentTranscriptRow(rows, 10)?.id).toBe('second');
    expect(currentTranscriptRow(rows, 19)?.id).toBe('second');
    expect(currentTranscriptRow(rows, 20)).toBeNull();
  });

  it('falls back to an earlier overlapping row', () => {
    const rows = [row('long', 'Long', 0, 100), row('short', 'Short', 10, 15)];
    expect(currentTranscriptRow(rows, 14)?.id).toBe('short');
    expect(currentTranscriptRow(rows, 15)?.id).toBe('long');
    expect(currentTranscriptRow(rows, 99)?.id).toBe('long');
    expect(currentTranscriptRow(rows, 100)).toBeNull();
  });
});

describe('transcriptDurationLabel (#504)', () => {
  it('formats one decimal second', () => {
    expect(transcriptDurationLabel(30, 30)).toBe('1.0s');
    expect(transcriptDurationLabel(45, 30)).toBe('1.5s');
    expect(transcriptDurationLabel(10, 30)).toBe('0.3s');
  });

  it('rejects invalid durations', () => {
    expect(transcriptDurationLabel(0, 30)).toBeNull();
    expect(transcriptDurationLabel(30, 0)).toBeNull();
  });
});

describe('jumpToTranscriptRow', () => {
  it('selects the caption clip, clears marker selection, and seeks to its start', () => {
    const target = row('c-9', 'Cue', 42, 72);
    jumpToTranscriptRow(
      target,
      (clipId) => mockState.selected.push(clipId),
      () => { mockState.clearedMarkers += 1; },
      (frame) => mockState.seeks.push(frame),
    );
    expect(mockState.selected).toEqual(['c-9']);
    expect(mockState.clearedMarkers).toBe(1);
    expect(mockState.seeks).toEqual([42]);
  });
});

describe('dominant-speech document (#504 primary source)', () => {
  const dominant = {
    trackId: DOMINANT_TRANSCRIPT_SOURCE_KEY,
    trackName: 'Transcript',
    rows: [row('speech-1:0:900', 'Dominant phrase.', 900, 930)],
  };
  const captions = buildTranscriptDocuments({
    tracks: [track('t-1', 'Video 1')],
    clips: [clip({ id: 'cap-1', trackId: 't-1', startFrame: 0, text: 'Caption cue' })],
  });

  it('wins the automatic source, with captions as the explicit fallback', () => {
    expect(pickTranscriptSourceDocument(dominant, captions, null)?.trackId)
      .toBe(DOMINANT_TRANSCRIPT_SOURCE_KEY);
    expect(pickTranscriptSourceDocument(dominant, captions, 't-1')?.rows[0].text)
      .toBe('Caption cue');
    expect(pickTranscriptSourceDocument(dominant, captions, DOMINANT_TRANSCRIPT_SOURCE_KEY)?.trackId)
      .toBe(DOMINANT_TRANSCRIPT_SOURCE_KEY);
  });

  it('falls back to the first caption document when no dominant document exists', () => {
    expect(pickTranscriptSourceDocument(null, captions, null)?.rows[0].text).toBe('Caption cue');
    expect(pickTranscriptSourceDocument(null, captions, DOMINANT_TRANSCRIPT_SOURCE_KEY)?.rows[0].text)
      .toBe('Caption cue');
    expect(pickTranscriptSourceDocument(null, [], null)).toBeUndefined();
  });

  it('narrows IPC results and drops unusable payloads', () => {
    const doc = transcriptIndexDocumentFromResult({
      rows: dominant.rows, fps: 30, trackId: 'audio-1', reason: null,
    });
    expect(doc).toEqual(dominant);
    // Stale/no-session answers carry no rows, so the panel falls back.
    expect(transcriptIndexDocumentFromResult({ rows: [], reason: 'stale-mapping' })).toBeNull();
    expect(transcriptIndexDocumentFromResult(null)).toBeNull();
    expect(transcriptIndexDocumentFromResult('junk')).toBeNull();
    expect(transcriptIndexDocumentFromResult({
      rows: [
        { id: 'x', clipId: 'c', text: 'ok', startFrame: 0, endFrame: 10 },
        { id: 'y', clipId: 'c', text: 'backwards', startFrame: 20, endFrame: 10 },
        { id: 'z', clipId: 'c', text: ' ', startFrame: 0, endFrame: 10 },
      ],
    })?.rows.map((r) => r.id)).toEqual(['x']);
  });

  it('seeks without selecting when the row clip is gone from the timeline', () => {
    mockState.selected = [];
    mockState.seeks = [];
    const target = row('speech-1:0:900', 'Dominant phrase.', 900, 930);
    jumpToTranscriptRow(
      target,
      (clipId) => mockState.selected.push(clipId),
      () => { mockState.clearedMarkers += 1; },
      (frame) => mockState.seeks.push(frame),
      () => false,
    );
    expect(mockState.selected).toEqual([]);
    expect(mockState.seeks).toEqual([900]);
  });
});

describe('loadDominantTranscriptDocument (snapshot-bound adoption)', () => {
  const rows = [{ id: 's:0:0', clipId: 's', text: 'Phrase.', startFrame: 0, endFrame: 10 }];
  const stamped = (projectUpdatedAt: string, timelineId: string | null = null) => ({
    rows, fps: 30, trackId: 'a-1', reason: null, timelineId, projectUpdatedAt,
  });
  const expected = { projectUpdatedAt: 't2', timelineId: null };

  it('adopts a result stamped with the requested snapshot', async () => {
    const doc = await loadDominantTranscriptDocument(
      async () => stamped('t2'), expected, () => false,
    );
    expect(doc?.rows).toEqual(rows);
  });

  it('retries past a lagged main mirror until the stamps match', async () => {
    let calls = 0;
    const doc = await loadDominantTranscriptDocument(
      async () => { calls += 1; return stamped(calls === 1 ? 't1' : 't2'); },
      expected,
      () => false,
      { maxAttempts: 3, retryDelayMs: 1 },
    );
    expect(calls).toBe(2);
    expect(doc?.rows).toEqual(rows);
  });

  it('falls back when the mirror never catches up or the timeline differs', async () => {
    const lagged = await loadDominantTranscriptDocument(
      async () => stamped('t1'), expected, () => false,
      { maxAttempts: 2, retryDelayMs: 1 },
    );
    expect(lagged).toBeNull();
    const otherTimeline = await loadDominantTranscriptDocument(
      async () => stamped('t2', 'seq-1'), expected, () => false,
      { maxAttempts: 2, retryDelayMs: 1 },
    );
    expect(otherTimeline).toBeNull();
  });

  it('abandons the load when the renderer snapshot moved mid-flight', async () => {
    let checks = 0;
    const doc = await loadDominantTranscriptDocument(
      async () => stamped('t2'),
      expected,
      () => { checks += 1; return checks > 1; },
    );
    expect(doc).toBeNull();
  });

  it('falls back when the load rejects', async () => {
    const doc = await loadDominantTranscriptDocument(
      async () => { throw new Error('ipc down'); }, expected, () => false,
    );
    expect(doc).toBeNull();
  });
});

describe('nextTranscriptRowIndex', () => {
  it('moves by arrow keys and clamps at both ends, Home/End jump', () => {
    expect(nextTranscriptRowIndex(0, 'ArrowDown', 3)).toBe(1);
    expect(nextTranscriptRowIndex(2, 'ArrowDown', 3)).toBe(2);
    expect(nextTranscriptRowIndex(0, 'ArrowUp', 3)).toBe(0);
    expect(nextTranscriptRowIndex(0, 'End', 3)).toBe(2);
    expect(nextTranscriptRowIndex(2, 'Home', 3)).toBe(0);
    expect(nextTranscriptRowIndex(1, 'Enter', 3)).toBe(1);
  });
});

describe('TranscriptIndexBrowser static markup', () => {
  it('renders numbered rows with timecode, duration, text, and the playhead row current', () => {
    mockState.selectedClipIds = new Set(['b']);
    mockState.timeline = {
      tracks: [track('t-1', 'Video 1')],
      playheadFrame: 5,
      clips: [
        clip({ id: 'b', trackId: 't-1', startFrame: 60, durationFrames: 45, text: 'Second cue' }),
        clip({ id: 'a', trackId: 't-1', startFrame: 0, durationFrames: 30, text: 'First cue' }),
      ],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(React.createElement(TranscriptIndexBrowser));
    expect(html.indexOf('First cue')).toBeLessThan(html.indexOf('Second cue'));
    expect(html).toContain('data-transcript-jump="a"');
    expect(html).toContain('data-transcript-jump="b"');
    // Row numbers, start timecodes, and duration labels.
    expect(html).toContain('>1<');
    expect(html).toContain('>2<');
    expect(html).toContain('00:00:00:00');
    expect(html).toContain('00:00:02:00');
    expect(html).toContain('1.0s');
    expect(html).toContain('1.5s');
    // The playhead sits in the first cue: that row is current and accented.
    expect(html).toContain('data-transcript-row="a" data-current="true"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-transcript-row="b" data-current="false" data-selected="true"');
    // List semantics, search, jump-to-playhead, and the polite count.
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain('aria-label="Search transcript"');
    expect(html).toContain('aria-label="Jump to Playhead"');
    expect(html).toContain('2 transcript rows shown');
  });

  it('offers a source switcher when captions live on more than one track', () => {
    mockState.timeline = {
      tracks: [track('t-1', 'Video 1'), track('t-2', 'Video 2')],
      playheadFrame: 0,
      clips: [
        clip({ id: 'a', trackId: 't-1', startFrame: 0, text: 'One' }),
        clip({ id: 'b', trackId: 't-2', startFrame: 0, text: 'Two' }),
      ],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(React.createElement(TranscriptIndexBrowser));
    expect(html).toContain('aria-label="Transcript source"');
    expect(html).toContain('>Video 1<');
    expect(html).toContain('>Video 2<');
    // Only the first source's rows render by default.
    expect(html).toContain('>One<');
  });

  it('shows the Captions routing empty state when no captions exist', () => {
    mockState.timeline = {
      tracks: [track('t-1', 'Video 1')],
      playheadFrame: 0,
      clips: [clip({ id: 'v', trackId: 't-1', type: 'video', text: 'Footage' })],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(
      React.createElement(TranscriptIndexBrowser, { onOpenCaptions: () => {} }),
    );
    expect(html).toContain('No transcript to browse yet');
    expect(html).toContain('Generate captions in the Captions tab');
    expect(html).toContain('Open Captions');
    expect(html).not.toContain('Search transcript');
  });

  it('browses dominant-speech rows when the timeline has no caption clips', () => {
    mockState.selectedClipIds = new Set(['speech-1']);
    mockState.timeline = {
      tracks: [track('a-1', 'Audio 1')],
      playheadFrame: 905,
      clips: [clip({ id: 'speech-1', trackId: 'a-1', type: 'audio', text: '' })],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(
      React.createElement(TranscriptIndexBrowser, {
        dominantDocument: {
          trackId: DOMINANT_TRANSCRIPT_SOURCE_KEY,
          trackName: 'Transcript',
          rows: [
            { id: 'speech-1:0:900', clipId: 'speech-1', text: 'Dominant phrase.', startFrame: 900, endFrame: 930 },
            { id: 'speech-1:1:936', clipId: 'speech-1', text: 'Second phrase', startFrame: 936, endFrame: 960 },
          ],
        },
      }),
    );
    expect(html).toContain('Dominant phrase.');
    expect(html).toContain('Second phrase');
    expect(html).not.toContain('No transcript to browse yet');
    // Two phrases from one speech clip keep distinct row identities,
    // the playhead row is current, and the source clip reads selected.
    expect(html).toContain('data-transcript-jump="speech-1:0:900"');
    expect(html).toContain('data-transcript-jump="speech-1:1:936"');
    expect(html).toContain('data-transcript-row="speech-1:0:900" data-current="true" data-selected="true"');
    expect(html).toContain('2 transcript rows shown');
  });

  it('shows the dominant document first and keeps caption sources in the switcher', () => {
    mockState.selectedClipIds = new Set();
    mockState.timeline = {
      tracks: [track('t-1', 'Video 1')],
      playheadFrame: 0,
      clips: [clip({ id: 'cap-1', trackId: 't-1', startFrame: 0, text: 'Caption cue' })],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(
      React.createElement(TranscriptIndexBrowser, {
        dominantDocument: {
          trackId: DOMINANT_TRANSCRIPT_SOURCE_KEY,
          trackName: 'Transcript',
          rows: [
            { id: 'speech-1:0:900', clipId: 'speech-1', text: 'Dominant phrase.', startFrame: 900, endFrame: 930 },
          ],
        },
      }),
    );
    expect(html).toContain('Dominant phrase.');
    expect(html).not.toContain('Caption cue');
    expect(html).toContain('aria-label="Transcript source"');
    expect(html).toContain('>Transcript<');
    expect(html).toContain('>Video 1<');
  });
});