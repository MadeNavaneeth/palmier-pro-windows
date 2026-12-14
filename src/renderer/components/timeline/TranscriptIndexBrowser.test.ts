/**
 * Coverage for the Index Transcript browser (upstream #504).
 *
 * The pure helpers carry the behavior a static render cannot click
 * through: grouping title clips by track, search filtering, the
 * half-open current-row lookup with its overlap fallback, select-and-seek,
 * clamped arrow-key row movement, and the in-Index Transcribe choice
 * (#557): which track index it picks, the busy/no-track refusals, and
 * the exact executor call it makes. The static markup pins the row
 * shape (number, start timecode, duration label, text), the playhead
 * highlight, the sr-only count, and the empty state (Transcribe plus
 * the Captions route, disabled while a transcription runs anywhere).
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip, MediaAsset, Timeline, Track } from '../../../shared/types/project';

const mockState = vi.hoisted(() => ({
  timeline: { tracks: [], clips: [], playheadFrame: 0 } as unknown as Timeline,
  activeTimelineId: null as string | null,
  media: [] as Array<Record<string, unknown>>,
  selectedClipIds: new Set<string>(),
  selected: [] as string[],
  seeks: [] as number[],
  clearedMarkers: 0,
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({
      project: { updatedAt: 1, media: mockState.media },
      activeTimelineId: mockState.activeTimelineId,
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
  loadDominantForRevision,
  flushAndResolveIndexTranscribeTrack,
  pickTranscriptSourceDocument,
  transcriptDocumentSourceKey,
  legacyTrackSourceKey,
  captionGroupSourceKey,
  transcriptDurationLabel,
  transcriptIndexDocumentFromResult,
  pickIndexTranscribeTrackIndex,
  runIndexTranscribe,
  executeIndexTranscribe,
  DOMINANT_TRANSCRIPT_SOURCE_KEY,
} = await import('./TranscriptIndexBrowser');
const { beginTranscription, endTranscription } = await import('../../lib/transcription-busy');

function track(id: string, name: string, visible = true): Track {
  return { id, name, type: 'video', locked: false, visible, order: 0 };
}

function audioTrack(id: string, name: string): Track {
  return { id, name, type: 'audio', locked: false, visible: true, order: 0 };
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

  // Upstream #557/#504 caption-group sources: one document per
  // (track, captionGroupId) in first-seen clip order, with the legacy
  // ungrouped per-track document as a fallback segment on the same track.
  it('splits one track into caption-group documents plus the legacy ungrouped segment', () => {
    const timeline = {
      tracks: [track('t-1', 'Video 1')],
      clips: [
        clip({ id: 'late', trackId: 't-1', startFrame: 90, text: 'Translated late', captionGroupId: 'translated' }),
        clip({ id: 'manual', trackId: 't-1', startFrame: 0, text: 'Manual title' }),
        clip({ id: 'one-b', trackId: 't-1', startFrame: 60, text: 'Batch cue two', captionGroupId: 'batch-1' }),
        clip({ id: 'one-a', trackId: 't-1', startFrame: 30, text: 'Batch cue one', captionGroupId: 'batch-1' }),
        clip({ id: 'early', trackId: 't-1', startFrame: 10, text: 'Translated early', captionGroupId: 'translated' }),
      ],
    } as Pick<Timeline, 'tracks' | 'clips'>;
    const documents = buildTranscriptDocuments(timeline);
    expect(documents.map((entry) => entry.captionGroupId)).toEqual(['translated', undefined, 'batch-1']);
    expect(documents.map((entry) => transcriptDocumentSourceKey(entry)))
      .toEqual(['caption:3:t-110:translated', 'track:3:t-1', 'caption:3:t-17:batch-1']);
    // One track, three segments: labels are numbered so the switcher
    // options are distinguishable, while trackName stays the track name.
    expect(documents.map((entry) => entry.sourceLabel))
      .toEqual(['Video 1 captions 1', 'Video 1 captions 2', 'Video 1 captions 3']);
    expect(documents[0].rows.map((entry) => entry.text)).toEqual(['Translated early', 'Translated late']);
    expect(documents[1].rows.map((entry) => entry.text)).toEqual(['Manual title']);
    expect(documents[2].rows.map((entry) => entry.text)).toEqual(['Batch cue one', 'Batch cue two']);
    expect(documents.every((entry) => entry.trackId === 't-1' && entry.trackName === 'Video 1')).toBe(true);
  });

  it('reads a hostile caption group id as ungrouped', () => {
    const timeline = {
      tracks: [track('t-1', 'Video 1')],
      clips: [
        clip({ id: 'bad', trackId: 't-1', startFrame: 0, text: 'Bad group', captionGroupId: 42 as unknown as string }),
        clip({ id: 'good', trackId: 't-1', startFrame: 30, text: 'Good group', captionGroupId: 'batch-1' }),
      ],
    } as Pick<Timeline, 'tracks' | 'clips'>;
    const documents = buildTranscriptDocuments(timeline);
    expect(documents.map((entry) => entry.captionGroupId)).toEqual([undefined, 'batch-1']);
    expect(documents[0].rows.map((entry) => entry.text)).toEqual(['Bad group']);
  });

  it('picks a group document by composite key, bare group id, and legacy track id', () => {
    const captions = buildTranscriptDocuments({
      tracks: [track('t-1', 'Video 1')],
      clips: [
        clip({ id: 'manual', trackId: 't-1', startFrame: 0, text: 'Manual title' }),
        clip({ id: 'one-a', trackId: 't-1', startFrame: 30, text: 'Batch cue', captionGroupId: 'batch-1' }),
      ],
    } as Pick<Timeline, 'tracks' | 'clips'>);
    expect(pickTranscriptSourceDocument(null, captions, 'caption:3:t-17:batch-1')?.rows[0].text).toBe('Batch cue');
    expect(pickTranscriptSourceDocument(null, captions, 'batch-1')?.rows[0].text).toBe('Batch cue');
    expect(pickTranscriptSourceDocument(null, captions, 't-1')?.rows[0].text).toBe('Manual title');
    // A stale key degrades to the automatic first caption document.
    expect(pickTranscriptSourceDocument(null, captions, 'caption:3:t-14:gone')?.rows[0].text).toBe('Manual title');
    // Each component length-prefixed: (track, group) pairs cannot collide
    // whatever punctuation the ids carry.
    expect(captionGroupSourceKey('t:1', '2')).toBe('caption:3:t:11:2');
    expect(captionGroupSourceKey('t', '1:2')).toBe('caption:1:t3:1:2');
    const colliding = buildTranscriptDocuments({
      tracks: [track('t:1', 'Video 1'), track('t', 'Video 2')],
      clips: [
        clip({ id: 'a', trackId: 't:1', startFrame: 0, text: 'First pair', captionGroupId: '2' }),
        clip({ id: 'b', trackId: 't', startFrame: 0, text: 'Second pair', captionGroupId: '1:2' }),
      ],
    } as Pick<Timeline, 'tracks' | 'clips'>);
    expect(colliding.map((entry) => transcriptDocumentSourceKey(entry)))
      .toEqual(['caption:3:t:11:2', 'caption:1:t3:1:2']);
    expect(pickTranscriptSourceDocument(null, colliding, 'caption:3:t:11:2')?.rows[0].text).toBe('First pair');
    expect(pickTranscriptSourceDocument(null, colliding, 'caption:1:t3:1:2')?.rows[0].text).toBe('Second pair');
    // Legacy keys live in their own namespace: a track whose stored id
    // literally spells a grouped key stays a distinct document.
    expect(legacyTrackSourceKey('caption:1:t:2')).toBe('track:13:caption:1:t:2');
    const hostile = buildTranscriptDocuments({
      tracks: [track('caption:1:t:2', 'Video 9'), track('t', 'Video 1')],
      clips: [
        clip({ id: 'legacy', trackId: 'caption:1:t:2', startFrame: 0, text: 'Legacy row' }),
        clip({ id: 'grouped', trackId: 't', startFrame: 0, text: 'Grouped row', captionGroupId: '2' }),
      ],
    } as Pick<Timeline, 'tracks' | 'clips'>);
    expect(hostile.map((entry) => transcriptDocumentSourceKey(entry)))
      .toEqual(['track:13:caption:1:t:2', 'caption:1:t1:2']);
    expect(pickTranscriptSourceDocument(null, hostile, 'track:13:caption:1:t:2')?.rows[0].text).toBe('Legacy row');
    expect(pickTranscriptSourceDocument(null, hostile, 'caption:1:t1:2')?.rows[0].text).toBe('Grouped row');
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

describe('loadDominantForRevision (remounted Index refresh, PR #185)', () => {
  const rows = [{ id: 's:0:0', clipId: 's', text: 'Phrase.', startFrame: 0, endFrame: 10 }];
  const stamped = (withRows: boolean) => ({
    rows: withRows ? rows : [], fps: 30, trackId: 'a-1', reason: null,
    timelineId: null, projectUpdatedAt: 't2',
  });
  const expected = { projectUpdatedAt: 't2', timelineId: null };

  it('reloads when the completion revision advances during the first load', async () => {
    let revision = 5;
    let calls = 0;
    const doc = await loadDominantForRevision({
      load: async () => {
        calls += 1;
        if (calls === 1) revision = 6;
        return stamped(calls > 1);
      },
      expected,
      isStale: () => false,
      revisionAtLoad: 5,
      currentRevision: () => revision,
    });
    expect(calls).toBe(2);
    expect(doc?.rows).toEqual(rows);
  });

  it('settles on the empty document when no run settled during the load', async () => {
    let calls = 0;
    const doc = await loadDominantForRevision({
      load: async () => { calls += 1; return stamped(false); },
      expected,
      isStale: () => false,
      revisionAtLoad: 5,
      currentRevision: () => 5,
    });
    expect(calls).toBe(1);
    expect(doc).toBeNull();
  });

  it('does not reload after a document arrives, even if a run settled', async () => {
    let revision = 5;
    let calls = 0;
    const doc = await loadDominantForRevision({
      load: async () => { calls += 1; revision = 6; return stamped(true); },
      expected,
      isStale: () => false,
      revisionAtLoad: 5,
      currentRevision: () => revision,
    });
    expect(calls).toBe(1);
    expect(doc?.rows).toEqual(rows);
  });

  it('does not reload for a newer revision once the snapshot moved on', async () => {
    let revision = 5;
    let stale = false;
    let calls = 0;
    const doc = await loadDominantForRevision({
      load: async () => { calls += 1; revision = 6; stale = true; return stamped(true); },
      expected,
      isStale: () => stale,
      revisionAtLoad: 5,
      currentRevision: () => revision,
    });
    expect(calls).toBe(1);
    expect(doc).toBeNull();
  });
});

describe('flushAndResolveIndexTranscribeTrack (pending mirror flush, PR #185)', () => {
  it('resolves the track index only after the flush settles', async () => {
    const order: string[] = [];
    let resolvedIndex: number | null = 0;
    const index = await flushAndResolveIndexTranscribeTrack({
      flush: async () => {
        order.push('flush');
        await Promise.resolve();
        resolvedIndex = 1;
      },
      resolveTrackIndex: () => {
        order.push('resolve');
        return resolvedIndex;
      },
    });
    expect(order).toEqual(['flush', 'resolve']);
    expect(index).toBe(1);
  });

  it('propagates a flush failure without resolving', async () => {
    let resolved = false;
    await expect(flushAndResolveIndexTranscribeTrack({
      flush: async () => { throw new Error('mirror down'); },
      resolveTrackIndex: () => { resolved = true; return 0; },
    })).rejects.toThrow('mirror down');
    expect(resolved).toBe(false);
  });

  it('aborts before resolving when the document changed during the flush', async () => {
    let resolved = false;
    let changed = false;
    await expect(flushAndResolveIndexTranscribeTrack({
      flush: async () => { changed = true; },
      isDocumentChanged: () => changed,
      resolveTrackIndex: () => { resolved = true; return 0; },
    })).rejects.toThrow(/project changed while syncing/i);
    expect(resolved).toBe(false);
  });

  it('resolves the post-flush index when the document is unchanged', async () => {
    const index = await flushAndResolveIndexTranscribeTrack({
      flush: async () => undefined,
      isDocumentChanged: () => false,
      resolveTrackIndex: () => 2,
    });
    expect(index).toBe(2);
  });
});
describe('pickIndexTranscribeTrackIndex (in-Index Transcribe, #557)', () => {
  const speech = (id: string) => ({ id, type: 'audio', path: id + '.wav' }) as unknown as MediaAsset;
  const talkie = (id: string) => ({
    id, type: 'video', path: id + '.mov', audioCodec: 'aac',
  }) as unknown as MediaAsset;

  it('picks the audio track carrying automatic speech', () => {
    const timeline = {
      tracks: [track('t-1', 'Video 1'), audioTrack('a-1', 'Audio 1')],
      clips: [clip({ id: 's', assetId: 'speechA', trackId: 'a-1', type: 'audio', text: '' })],
    };
    expect(pickIndexTranscribeTrackIndex(timeline, [speech('speechA')])).toBe(1);
  });

  it('picks the linked audio side over its video partner', () => {
    const timeline = {
      tracks: [track('t-1', 'Video 1'), audioTrack('a-1', 'Audio 1')],
      clips: [
        clip({ id: 'v', assetId: 'talkieA', trackId: 't-1', type: 'video', linkGroupId: 'g-1' }),
        clip({ id: 's', assetId: 'speechA', trackId: 'a-1', type: 'audio', text: '', linkGroupId: 'g-1' }),
      ],
    };
    expect(pickIndexTranscribeTrackIndex(timeline, [talkie('talkieA'), speech('speechA')])).toBe(1);
  });

  it('picks the track of the earliest automatic speech', () => {
    const timeline = {
      tracks: [audioTrack('a-1', 'Audio 1'), audioTrack('a-2', 'Audio 2')],
      clips: [
        clip({ id: 'late', assetId: 'speechA', trackId: 'a-1', type: 'audio', startFrame: 900, text: '' }),
        clip({ id: 'early', assetId: 'speechA', trackId: 'a-2', type: 'audio', startFrame: 0, text: '' }),
      ],
    };
    expect(pickIndexTranscribeTrackIndex(timeline, [speech('speechA')])).toBe(1);
  });

  it('returns null when speech lives only on a video track or nowhere', () => {
    const videoOnly = {
      tracks: [track('t-1', 'Video 1'), audioTrack('a-1', 'Audio 1')],
      clips: [clip({ id: 'v', assetId: 'talkieA', trackId: 't-1', type: 'video', linkGroupId: undefined })],
    };
    expect(pickIndexTranscribeTrackIndex(videoOnly, [talkie('talkieA')])).toBeNull();
    expect(pickIndexTranscribeTrackIndex({ tracks: [audioTrack('a-1', 'Audio 1')], clips: [] }, [])).toBeNull();
    const missing = {
      tracks: [audioTrack('a-1', 'Audio 1')],
      clips: [clip({ id: 's', assetId: 'gone', trackId: 'a-1', type: 'audio', text: '' })],
    };
    expect(pickIndexTranscribeTrackIndex(missing, [])).toBeNull();
  });
});

describe('runIndexTranscribe / executeIndexTranscribe (#557 contract)', () => {
  it('refuses while a transcription is running, without starting another', async () => {
    const transcribe = vi.fn(async () => ({ success: true, data: { words: 3 } }));
    await expect(runIndexTranscribe({ trackIndex: 1, running: true, transcribe }))
      .resolves.toEqual({ ok: false, reason: 'busy', message: 'A transcription is already running.' });
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('refuses when no automatic audio track exists', async () => {
    const transcribe = vi.fn(async () => ({ success: true, data: { words: 3 } }));
    const outcome = await runIndexTranscribe({ trackIndex: null, running: false, transcribe });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe('no-track');
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('runs the transcript-only timeline transcribe and reports the word count', async () => {
    const transcribe = vi.fn(async () => ({ success: true, data: { words: 12 } }));
    await expect(runIndexTranscribe({ trackIndex: 2, running: false, transcribe }))
      .resolves.toEqual({ ok: true, words: 12 });
    expect(transcribe).toHaveBeenCalledWith(2);
  });

  it('reports mapped words, not whole-source words, when both are present', async () => {
    // A clip trimmed past its only speech: the source asset has words,
    // the timeline mapping has none, so the panel must say no speech.
    await expect(runIndexTranscribe({
      trackIndex: 0,
      running: false,
      transcribe: async () => ({ success: true, data: { words: 7, transcriptWords: [] } }),
    })).resolves.toEqual({ ok: true, words: 0 });
    await expect(runIndexTranscribe({
      trackIndex: 0,
      running: false,
      transcribe: async () => ({
        success: true,
        data: { words: 7, transcriptWords: [{ index: 0 }, { index: 1 }] },
      }),
    })).resolves.toEqual({ ok: true, words: 2 });
  });

  it('surfaces executor refusals and throws as failures', async () => {
    await expect(runIndexTranscribe({
      trackIndex: 0,
      running: false,
      transcribe: async () => ({ success: false, error: 'The timeline changed while transcribing.' }),
    })).resolves.toEqual({
      ok: false, reason: 'failed', message: 'The timeline changed while transcribing.',
    });
    await expect(runIndexTranscribe({
      trackIndex: 0,
      running: false,
      transcribe: async () => { throw new Error('ipc down'); },
    })).resolves.toEqual({ ok: false, reason: 'failed', message: 'ipc down' });
  });

  it('sends the exact editor:execute contract by default', async () => {
    const execute = vi.fn(async () => ({ success: true, data: { words: 1 } }));
    vi.stubGlobal('window', { palmier: { editor: { execute } } });
    try {
      await executeIndexTranscribe(2);
      expect(execute).toHaveBeenCalledWith('transcribe_audio', {
        timelineTrackIndex: 2,
        transcriptOnly: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects when the editor seam is unavailable', async () => {
    await expect(executeIndexTranscribe(0)).rejects.toThrow('Transcription is not available here.');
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

  it('shows the empty state with Transcribe disabled when no audio track carries speech', () => {
    mockState.media = [];
    mockState.timeline = {
      tracks: [track('t-1', 'Video 1')],
      playheadFrame: 0,
      clips: [clip({ id: 'v', trackId: 't-1', type: 'video', text: 'Footage' })],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(
      React.createElement(TranscriptIndexBrowser, { onOpenCaptions: () => {} }),
    );
    expect(html).toContain('No transcript to browse yet');
    expect(html).toContain('no speech on an audio track to transcribe here');
    expect(html).toContain('data-index-transcribe');
    expect(html).toContain('disabled=""');
    expect(html).toContain('Open Captions');
    expect(html).not.toContain('Search transcript');
  });

  it('offers Transcribe in the empty state when an audio track carries speech', () => {
    mockState.media = [{ id: 'speechA', type: 'audio', path: 'a.wav' }];
    mockState.timeline = {
      tracks: [track('t-1', 'Video 1'), audioTrack('a-1', 'Audio 1')],
      playheadFrame: 0,
      clips: [clip({ id: 's', assetId: 'speechA', trackId: 'a-1', type: 'audio', text: '' })],
    } as unknown as Timeline;
    const html = renderToStaticMarkup(
      React.createElement(TranscriptIndexBrowser, { onOpenCaptions: () => {} }),
    );
    expect(html).toContain('No transcript to browse yet');
    expect(html).toContain('Transcribe the speech on this timeline to browse it here. No captions will be added.');
    expect(html).toContain('data-index-transcribe');
    expect(html).toContain('>Transcribe<');
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('Open Captions');
    expect(html).not.toContain('Search transcript');
  });

  it('disables Transcribe while a transcription runs in the Captions tab', () => {
    mockState.media = [{ id: 'speechA', type: 'audio', path: 'a.wav' }];
    mockState.timeline = {
      tracks: [audioTrack('a-1', 'Audio 1')],
      playheadFrame: 0,
      clips: [clip({ id: 's', assetId: 'speechA', trackId: 'a-1', type: 'audio', text: '' })],
    } as unknown as Timeline;
    beginTranscription();
    try {
      const html = renderToStaticMarkup(
        React.createElement(TranscriptIndexBrowser, { onOpenCaptions: () => {} }),
      );
      expect(html).toContain('data-index-transcribe');
      expect(html).toContain('disabled=""');
    } finally {
      endTranscription();
    }
  });

  it('disables Transcribe inside a nested timeline and points at the main timeline', () => {
    mockState.media = [{ id: 'speechA', type: 'audio', path: 'a.wav' }];
    mockState.activeTimelineId = 'seq-1';
    mockState.timeline = {
      tracks: [audioTrack('a-1', 'Audio 1')],
      playheadFrame: 0,
      clips: [clip({ id: 's', assetId: 'speechA', trackId: 'a-1', type: 'audio', text: '' })],
    } as unknown as Timeline;
    try {
      const html = renderToStaticMarkup(
        React.createElement(TranscriptIndexBrowser, { onOpenCaptions: () => {} }),
      );
      expect(html).toContain('Open the main timeline to transcribe its speech here.');
      expect(html).toContain('data-index-transcribe');
      expect(html).toContain('disabled=""');
    } finally {
      mockState.activeTimelineId = null;
    }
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