/**
 * The Index browser seam over the remembered transcript session
 * (upstream PR #504 primary source): getTranscriptDocumentForIndex
 * serves grouped phrases only while the session still describes the
 * current sources. No session, drifted clip geometry, a remove_words
 * cut, and a document switch all answer empty with the reason named;
 * a fresh timeline transcribe refreshes the rows.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';
import type { TranscriptionResult } from './transcribe';

const mocks = vi.hoisted(() => ({ transcribeAudio: vi.fn() }));
vi.mock('./transcribe', () => ({
  transcribeAudio: mocks.transcribeAudio,
}));

let tmpDir = '';
let wavA = '';

const WORDS: TranscriptionResult['words'] = [
  { word: 'Welcome', startSec: 0.0, endSec: 0.5 },
  { word: 'back.', startSec: 0.6, endSec: 1.0 },
  { word: 'Again', startSec: 1.2, endSec: 1.5 },
  { word: 'now', startSec: 2.8, endSec: 3.1 },
  { word: 'here', startSec: 3.2, endSec: 3.5 },
];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcript-document-'));
  wavA = path.join(tmpDir, 'a.wav');
  await fs.writeFile(wavA, Buffer.alloc(64));
  mocks.transcribeAudio.mockReset();
  mocks.transcribeAudio.mockImplementation(async () =>
    ({ text: WORDS.map((w) => w.word).join(' '), words: [...WORDS], segments: [], model: 'whisper-1' }));
});

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
  vi.restoreAllMocks();
});

function harness() {
  const editor = new EditorController();
  editor.addMedia({
    id: 'speechA', path: wavA, filename: 'a.wav', type: 'audio',
    duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
  });
  const audioTrack = editor.getTracks().find((t) => t.type === 'audio')!;
  const audioTrackIndex = editor.getTracks().findIndex((t) => t.id === audioTrack.id);
  const executor = new ToolExecutor(editor, {
    getTranscriptionRuntime: vi.fn(async () => ({ baseUrl: 'https://x/v1', apiKey: 'k' })),
  });
  const place = (startFrame: number) =>
    editor.addClip({ assetId: 'speechA', trackId: audioTrack.id, startFrame, durationFrames: 180 });
  const transcribeTimeline = () => executor.execute('transcribe_audio', {
    timelineTrackIndex: audioTrackIndex,
    transcriptOnly: true,
  });
  return { editor, executor, audioTrack, audioTrackIndex, place, transcribeTimeline };
}

describe('getTranscriptDocumentForIndex (Index primary source seam)', () => {
  it('answers no-session before any timeline transcribe', async () => {
    const h = harness();
    h.place(900);
    expect(await h.executor.getTranscriptDocumentForIndex()).toEqual({
      rows: [], fps: 30, trackId: null, reason: 'no-session', timelineId: null,
      projectUpdatedAt: expect.any(String),
    });
  });

  it('groups the remembered session words into phrase rows after a timeline transcribe', async () => {
    const h = harness();
    const clipId = h.place(900);
    const result = await h.transcribeTimeline();
    expect(result.success).toBe(true);

    const doc = await h.executor.getTranscriptDocumentForIndex();
    expect(doc.reason).toBeNull();
    expect(doc.fps).toBe(30);
    expect(doc.trackId).toBe(h.audioTrack.id);
    expect(doc.rows.map((r) => [r.id, r.clipId, r.text, r.startFrame, r.endFrame])).toEqual([
      [`${clipId}:0:900`, clipId, 'Welcome back.', 900, 930],
      [`${clipId}:1:936`, clipId, 'Again', 936, 945],
      [`${clipId}:2:984`, clipId, 'now here', 984, 1005],
    ]);
  });

  it('answers stale-mapping once a source clip moves, and serves refreshed words after re-transcribing', async () => {
    const h = harness();
    const clipId = h.place(900);
    await h.transcribeTimeline();
    expect((await h.executor.getTranscriptDocumentForIndex()).rows).toHaveLength(3);

    h.editor.moveClip(clipId, 1200);
    expect(await h.executor.getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'stale-mapping', trackId: h.audioTrack.id,
    });

    mocks.transcribeAudio.mockImplementation(async () => ({
      text: 'Fresh text.',
      words: [
        { word: 'Fresh', startSec: 0.0, endSec: 0.4 },
        { word: 'text.', startSec: 0.5, endSec: 0.9 },
      ],
      segments: [],
      model: 'whisper-1',
    }));
    const refreshed = await h.transcribeTimeline();
    expect(refreshed.success).toBe(true);
    const doc = await h.executor.getTranscriptDocumentForIndex();
    expect(doc.reason).toBeNull();
    expect(doc.rows).toEqual([
      { id: `${clipId}:0:1200`, clipId, text: 'Fresh text.', startFrame: 1200, endFrame: 1227 },
    ]);
  });

  it('answers stale-mapping after a remove_words cut moved the sources', async () => {
    const h = harness();
    h.place(900);
    await h.transcribeTimeline();

    const removed = await h.executor.execute('remove_words', { words: [0] });
    expect(removed.success).toBe(true);
    expect(await h.executor.getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'stale-mapping',
    });
  });

  it('answers no-session after a document switch clears the session', async () => {
    const h = harness();
    h.place(900);
    await h.transcribeTimeline();
    expect((await h.executor.getTranscriptDocumentForIndex()).rows.length).toBeGreaterThan(0);

    const switched = await h.executor.execute('new_project', { name: 'Other Doc' });
    expect(switched.success).toBe(true);
    expect(await h.executor.getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'no-session',
    });
  });
});
