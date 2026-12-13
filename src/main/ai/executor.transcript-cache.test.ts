/**
 * Cache-backed transcript documents for the Index (upstream PR #504
 * cachedTimelineTranscript, #557 remainder): with no live session in
 * the asking executor, getTranscriptDocumentForIndex serves the
 * dominant-speech document from the per-asset transcript cache
 * (upstream TranscriptCache semantics, see transcript-cache.ts). A
 * live session always wins; cached words re-map through CURRENT clip
 * geometry; an asset file change misses; dominance is the track with
 * the most spoken words.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';
import type { TranscriptionResult } from './transcribe';
import { listTranscriptCacheEntries, storeTranscriptCacheEntry } from './transcript-cache';

const mocks = vi.hoisted(() => ({ transcribeAudio: vi.fn() }));
vi.mock('./transcribe', () => ({
  transcribeAudio: mocks.transcribeAudio,
}));

let tmpDir = '';
let cacheDir = '';
let wavA = '';
let wavB = '';

const WORDS_A: TranscriptionResult['words'] = [
  { word: 'Welcome', startSec: 0.0, endSec: 0.5 },
  { word: 'back.', startSec: 0.6, endSec: 1.0 },
  { word: 'Again', startSec: 1.2, endSec: 1.5 },
  { word: 'now', startSec: 2.8, endSec: 3.1 },
  { word: 'here', startSec: 3.2, endSec: 3.5 },
];

const WORDS_B: TranscriptionResult['words'] = [
  { word: 'Short', startSec: 0.0, endSec: 0.4 },
  { word: 'clip.', startSec: 0.5, endSec: 0.9 },
];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcript-cache-doc-'));
  cacheDir = path.join(tmpDir, 'transcripts');
  wavA = path.join(tmpDir, 'a.wav');
  wavB = path.join(tmpDir, 'b.wav');
  await fs.writeFile(wavA, Buffer.alloc(64));
  await fs.writeFile(wavB, Buffer.alloc(64));
  mocks.transcribeAudio.mockReset();
  mocks.transcribeAudio.mockImplementation(async (_runtime: unknown, filePath: string) => {
    const words = filePath === wavB ? WORDS_B : WORDS_A;
    return {
      text: words.map((w) => w.word).join(' '),
      words: words.map((w) => ({ ...w })),
      segments: [],
      model: 'whisper-1',
    };
  });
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
  const deps = {
    getTranscriptionRuntime: vi.fn(async () => ({ baseUrl: 'https://x/v1', apiKey: 'k' })),
    getTranscriptCacheDir: () => cacheDir,
  };
  const executor = new ToolExecutor(editor, deps);
  const place = (startFrame: number) =>
    editor.addClip({ assetId: 'speechA', trackId: audioTrack.id, startFrame, durationFrames: 180 });
  const transcribeTimeline = (exec: ToolExecutor = executor) => exec.execute('transcribe_audio', {
    timelineTrackIndex: audioTrackIndex,
    transcriptOnly: true,
  });
  // A second executor over the same editor: no live session, same cache.
  const freshExecutor = () => new ToolExecutor(editor, deps);
  return { editor, executor, audioTrack, audioTrackIndex, place, transcribeTimeline, freshExecutor };
}

describe('cache-backed transcript document (no live session)', () => {
  it('answers no-session before anything was ever transcribed', async () => {
    const h = harness();
    h.place(900);
    expect(await h.freshExecutor().getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'no-session', trackId: null,
    });
  });

  it('serves the dominant document from cache in a fresh executor after a timeline transcribe', async () => {
    const h = harness();
    const clipId = h.place(900);
    const result = await h.transcribeTimeline();
    expect(result.success).toBe(true);

    const doc = await h.freshExecutor().getTranscriptDocumentForIndex();
    expect(doc.reason).toBeNull();
    expect(doc.trackId).toBe(h.audioTrack.id);
    expect(doc.timelineId).toBe(h.editor.getActiveTimelineId());
    expect(doc.rows.map((r) => [r.id, r.text, r.startFrame, r.endFrame])).toEqual([
      [`${clipId}:0:900`, 'Welcome back.', 900, 930],
      [`${clipId}:1:936`, 'Again', 936, 945],
      [`${clipId}:2:984`, 'now here', 984, 1005],
    ]);
  });

  it('re-maps cached source words through current clip geometry (clip moved)', async () => {
    const h = harness();
    const clipId = h.place(900);
    await h.transcribeTimeline();
    h.editor.moveClip(clipId, 1200);

    const doc = await h.freshExecutor().getTranscriptDocumentForIndex();
    expect(doc.reason).toBeNull();
    expect(doc.rows[0]).toMatchObject({ id: `${clipId}:0:1200`, startFrame: 1200, endFrame: 1230 });
  });

  it('reflects a remove_words cut: cached source words are not mutated, the mapping is', async () => {
    const h = harness();
    h.place(900);
    await h.transcribeTimeline();
    const removed = await h.executor.execute('remove_words', { words: [0] });
    expect(removed.success).toBe(true);
    // The live session on this executor answers stale-mapping (#147,
    // unchanged); a fresh executor serves the cut-aware cache mapping.
    expect(await h.executor.getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'stale-mapping',
    });
    const doc = await h.freshExecutor().getTranscriptDocumentForIndex();
    const text = doc.rows.map((r) => r.text).join(' ');
    expect(text).not.toContain('Welcome');
    expect(text).toContain('back.');
  });

  it('misses cache entirely once the asset file changes', async () => {
    const h = harness();
    h.place(900);
    await h.transcribeTimeline();
    expect((await h.freshExecutor().getTranscriptDocumentForIndex()).rows.length).toBeGreaterThan(0);

    await fs.appendFile(wavA, Buffer.alloc(32));
    expect(await h.freshExecutor().getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'no-session',
    });
  });

  it('live session wins over a different cached variant; the fresh executor serves the cache', async () => {
    const h = harness();
    h.place(900);
    await h.transcribeTimeline();
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavA,
      provider: 'cloud',
      words: [
        { word: 'Cacheonly', startSec: 0, endSec: 0.5 },
        { word: 'words.', startSec: 0.6, endSec: 1.0 },
      ],
    });

    const live = await h.executor.getTranscriptDocumentForIndex();
    expect(live.rows.map((r) => r.text).join(' ')).toContain('Welcome');

    const cached = await h.freshExecutor().getTranscriptDocumentForIndex();
    expect(cached.rows.map((r) => r.text).join(' ')).toBe('Cacheonly words.');
  });

  it('picks the dominant track by spoken word count across cached tracks', async () => {
    const h = harness();
    const clipA = h.place(900);
    h.editor.addMedia({
      id: 'speechB', path: wavB, filename: 'b.wav', type: 'audio',
      duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
    });
    const secondTrackId = h.editor.addTrack('audio', 'Mic 2');
    const secondIndex = h.editor.getTracks().findIndex((t) => t.id === secondTrackId);
    h.editor.addClip({ assetId: 'speechB', trackId: secondTrackId, startFrame: 900, durationFrames: 180 });

    expect((await h.transcribeTimeline()).success).toBe(true);
    expect((await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: secondIndex,
      transcriptOnly: true,
    })).success).toBe(true);

    const doc = await h.freshExecutor().getTranscriptDocumentForIndex();
    expect(doc.trackId).toBe(h.audioTrack.id);
    expect(doc.rows.length).toBeGreaterThan(0);
    expect(doc.rows.every((r) => r.clipId === clipA)).toBe(true);
    expect(doc.rows.map((r) => r.text).join(' ')).not.toContain('Short');
  });

  it('serves a live session installed while the cache lookup was in flight', async () => {
    const h = harness();
    h.place(900);
    const fresh = h.freshExecutor();
    const target = fresh as unknown as {
      transcriptDocumentFromCache: (fps: number, updatedAt: string) => Promise<null>;
    };
    let lookedUp = false;
    target.transcriptDocumentFromCache = async () => {
      lookedUp = true;
      // A concurrent transcript-only run settles during the disk read.
      const run = await fresh.execute('transcribe_audio', {
        timelineTrackIndex: h.audioTrackIndex,
        transcriptOnly: true,
      });
      expect(run.success).toBe(true);
      return null;
    };

    const doc = await fresh.getTranscriptDocumentForIndex();
    expect(lookedUp).toBe(true);
    expect(doc.reason).toBeNull();
    expect(doc.rows.map((r) => r.text).join(' ')).toContain('Welcome');
  });

  it('skips the cache write when the asset changes while the engine runs', async () => {
    const h = harness();
    h.place(900);
    mocks.transcribeAudio.mockImplementation(async (_runtime: unknown, filePath: string) => {
      if (filePath === wavA) await fs.appendFile(wavA, Buffer.alloc(32));
      const words = filePath === wavB ? WORDS_B : WORDS_A;
      return {
        text: words.map((w) => w.word).join(' '),
        words: words.map((w) => ({ ...w })),
        segments: [],
        model: 'whisper-1',
      };
    });

    expect((await h.transcribeTimeline()).success).toBe(true);
    expect(await listTranscriptCacheEntries(cacheDir)).toEqual([]);
    expect(await h.freshExecutor().getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'no-session',
    });
  });

  it('serves nothing while any automatic target asset is uncached (complete coverage)', async () => {
    const h = harness();
    h.place(900);
    h.editor.addMedia({
      id: 'speechB', path: wavB, filename: 'b.wav', type: 'audio',
      duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
    });
    const secondTrackId = h.editor.addTrack('audio', 'Mic 2');
    h.editor.addClip({ assetId: 'speechB', trackId: secondTrackId, startFrame: 900, durationFrames: 180 });

    // Only track 1 is transcribed, so asset B has no cache entry.
    expect((await h.transcribeTimeline()).success).toBe(true);
    expect(await h.freshExecutor().getTranscriptDocumentForIndex()).toMatchObject({
      rows: [], reason: 'no-session',
    });
  });
});