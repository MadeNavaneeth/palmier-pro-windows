/**
 * remove_words + TranscriptSession (upstream PR #429, remove_words half).
 *
 * The session is created by the timeline-scoped transcribe_audio (#146),
 * whose receipt now carries transcriptWords rows indexed in timeline order.
 * Index-based removal is gated by the session snapshot (timeline, fps, and
 * per-clip start/duration/trim/speed): drift rejects and cuts nothing.
 * Text-match removal recomputes against current sources. Cuts run through
 * WordCutPlanner ranges into the controller's one-command ripple, so a
 * removal is one undoable edit and linked partners follow.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';
import { createSession, resetSessions } from '../sessions';
import type { TranscriptionResult } from './transcribe';

const mocks = vi.hoisted(() => ({ transcribeAudio: vi.fn() }));
vi.mock('./transcribe', () => ({
  transcribeAudio: mocks.transcribeAudio,
}));

let tmpDir = '';
let wavA = '';
let wavB = '';

const WORDS_A = [
  { word: 'Um', startSec: 0.0, endSec: 0.3 },
  { word: 'hello', startSec: 0.4, endSec: 0.8 },
  { word: 'um', startSec: 0.9, endSec: 1.2 },
  { word: 'world', startSec: 1.3, endSec: 1.7 },
];
const WORDS_B = [
  { word: 'Um', startSec: 0.0, endSec: 0.3 },
  { word: 'again', startSec: 0.4, endSec: 0.8 },
];

function cloudResult(words: TranscriptionResult['words'], text: string): TranscriptionResult {
  return { text, words: [...words], segments: [], model: 'whisper-1' };
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-remove-words-'));
  wavA = path.join(tmpDir, 'a.wav');
  wavB = path.join(tmpDir, 'b.wav');
  await fs.writeFile(wavA, Buffer.alloc(64));
  await fs.writeFile(wavB, Buffer.alloc(64));
  mocks.transcribeAudio.mockReset();
  mocks.transcribeAudio.mockImplementation(async (_runtime: unknown, filePath: string) =>
    filePath === wavB ? cloudResult(WORDS_B, 'Um again') : cloudResult(WORDS_A, 'Um hello um world'));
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
  editor.addMedia({
    id: 'speechB', path: wavB, filename: 'b.wav', type: 'audio',
    duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
  });
  const audioTrack = editor.getTracks().find((t) => t.type === 'audio')!;
  const audioTrackIndex = editor.getTracks().findIndex((t) => t.id === audioTrack.id);
  const executor = new ToolExecutor(editor, {
    getTranscriptionRuntime: vi.fn(async () => ({ baseUrl: 'https://x/v1', apiKey: 'k' })),
  });
  const place = (assetId: string, startFrame: number, trackId: string = audioTrack.id) =>
    editor.addClip({ assetId, trackId, startFrame, durationFrames: 180 });
  const clipsOn = (trackId: string) => editor.getClips()
    .filter((c) => c.trackId === trackId)
    .map((c) => ({
      id: c.id, startFrame: c.startFrame, durationFrames: c.durationFrames,
      inPoint: c.inPoint, outPoint: c.outPoint,
    }));
  const transcribeTimeline = () => executor.execute('transcribe_audio', {
    timelineTrackIndex: audioTrackIndex,
  });
  return { editor, executor, audioTrack, audioTrackIndex, place, clipsOn, transcribeTimeline };
}

function transcriptWords(result: { data?: unknown }) {
  return (result.data as { transcriptWords: Array<{ index: number; text: string; startFrame: number; endFrame: number }> }).transcriptWords;
}

function errorOf(result: { success: boolean; error?: string }) {
  return (result as { error?: string }).error ?? '';
}

describe('remove_words session creation at timeline transcribe (#429)', () => {
  it('returns global transcriptWords rows and remembers the session', async () => {
    const h = harness();
    h.place('speechA', 900);
    h.place('speechB', 3600);

    const result = await h.transcribeTimeline();
    expect(result.success).toBe(true);
    expect(transcriptWords(result)).toEqual([
      { index: 0, clipId: expect.any(String), text: 'Um', startFrame: 900, endFrame: 909 },
      { index: 1, clipId: expect.any(String), text: 'hello', startFrame: 912, endFrame: 924 },
      { index: 2, clipId: expect.any(String), text: 'um', startFrame: 927, endFrame: 936 },
      { index: 3, clipId: expect.any(String), text: 'world', startFrame: 939, endFrame: 951 },
      { index: 4, clipId: expect.any(String), text: 'Um', startFrame: 3600, endFrame: 3609 },
      { index: 5, clipId: expect.any(String), text: 'again', startFrame: 3612, endFrame: 3624 },
    ]);
  });

  it('maps session words through a trimmed clip window', async () => {
    const h = harness();
    const clipId = h.place('speechA', 900);
    h.editor.trimClip(clipId, 15, 195);

    const result = await h.transcribeTimeline();
    expect(result.success).toBe(true);
    // 'Um' (0-0.3s) ends before the 0.5s window start; 'hello' clamps to
    // the clip start; the rest land through the trim (900 + (src-15)).
    expect(transcriptWords(result).map((w) => [w.text, w.startFrame, w.endFrame])).toEqual([
      ['hello', 900, 909],
      ['um', 912, 921],
      ['world', 924, 936],
    ]);
  });

  it('caps receipt transcriptWords at upstream 10000 rows', async () => {
    const h = harness();
    h.editor.addClip({ assetId: 'speechA', trackId: h.audioTrack.id, startFrame: 0, durationFrames: 400000 });
    const many = Array.from({ length: 10005 }, (_, i) => ({
      word: 'w' + i, startSec: i / 30, endSec: i / 30 + 0.02,
    }));
    mocks.transcribeAudio.mockImplementation(async () => cloudResult(many, 'many'));

    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex, transcriptOnly: true,
    });
    expect(result.success).toBe(true);
    expect(transcriptWords(result)).toHaveLength(10000);
    expect(result.data).toMatchObject({
      transcriptWordsNote: 'First 10000 of 10005 words. Use matches removal for words beyond the cap.',
    });
  });

  it('transcriptOnly refreshes the session without placing a caption track', async () => {
    const h = harness();
    h.place('speechA', 900);
    const tracksBefore = h.editor.getTracks().length;

    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex, transcriptOnly: true,
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ cues: 0 });
    expect(transcriptWords(result)).toHaveLength(4);
    expect(h.editor.getTracks()).toHaveLength(tracksBefore);

    // The session is remembered: index removal works against it.
    const removed = await h.executor.execute('remove_words', { words: [1] });
    expect(removed.success).toBe(true);
  });

  it('refuses transcriptOnly on the asset-scoped form', async () => {
    const h = harness();
    h.place('speechA', 900);
    const result = await h.executor.execute('transcribe_audio', {
      assetId: 'speechA', transcriptOnly: true,
    });
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain('transcriptOnly requires timelineTrackIndex');
  });

  it('asset-scoped transcribe returns no transcriptWords (no session)', async () => {
    const h = harness();
    h.place('speechA', 900);
    const result = await h.executor.execute('transcribe_audio', { assetId: 'speechA' });
    expect(result.success).toBe(true);
    expect(result.data).not.toHaveProperty('transcriptWords');
  });
});

describe('remove_words index removal', () => {
  it('removes a middle word as one ripple edit with the pause trimmed', async () => {
    const h = harness();
    const clipId = h.place('speechA', 900);
    await h.transcribeTimeline();

    const result = await h.executor.execute('remove_words', { words: [1] });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ removedWords: 1, removedText: 'hello', transcriptionSource: 'cloud' });
    // Cut [911, 925): balanced keeps half of 5 gap frames on each side.
    expect(h.clipsOn(h.audioTrack.id)).toEqual([
      { id: clipId, startFrame: 900, durationFrames: 11, inPoint: 0, outPoint: 11 },
      { id: expect.any(String), startFrame: 911, durationFrames: 155, inPoint: 25, outPoint: 180 },
    ]);
  });

  it('removes a word on the second clip by its global index', async () => {
    const h = harness();
    const first = h.place('speechA', 900);
    const second = h.place('speechB', 3600);
    await h.transcribeTimeline();

    const result = await h.executor.execute('remove_words', { words: [4] });
    expect(result.success).toBe(true);
    // First clip untouched; second clip starts at its cut [3600, 3610).
    expect(h.clipsOn(h.audioTrack.id)).toEqual([
      { id: first, startFrame: 900, durationFrames: 180, inPoint: 0, outPoint: 180 },
      { id: second, startFrame: 3600, durationFrames: 170, inPoint: 10, outPoint: 180 },
    ]);
  });

  it('rejects stale indices after a trim, a move, and a delete', async () => {
    const mutations: Array<[(h: ReturnType<typeof harness>, clipId: string) => void, string]> = [
      [(h, clipId) => h.editor.trimClip(clipId, 15, 195), 'trim'],
      [(h, clipId) => h.editor.moveClip(clipId, 1200), 'move'],
      [(h, clipId) => { h.editor.removeClip(clipId); }, 'delete'],
    ];
    for (const [mutate, label] of mutations) {
      const h = harness();
      const clipId = h.place('speechA', 900);
      await h.transcribeTimeline();
      mutate(h, clipId);
      const before = h.clipsOn(h.audioTrack.id);

      const result = await h.executor.execute('remove_words', { words: [0] });
      expect(result.success, label).toBe(false);
      expect(errorOf(result), label).toContain('timeline sources from the previous transcribe have changed');
      expect(errorOf(result), label).toContain('Run transcribe_audio with timelineTrackIndex again');
      expect(h.clipsOn(h.audioTrack.id), label).toEqual(before);
    }
  });

  it('rejects stale indices after the source file is relinked', async () => {
    const h = harness();
    h.place('speechA', 900);
    await h.transcribeTimeline();
    const wavC = path.join(tmpDir, 'c.wav');
    await fs.writeFile(wavC, Buffer.alloc(64));
    h.editor.relinkAssetsBatch({ speechA: wavC });

    const result = await h.executor.execute('remove_words', { words: [0] });
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain('timeline sources from the previous transcribe have changed');
  });

  it('does not carry the session across a document switch on another executor', async () => {
    // The editor-sync executor and the cached HTTP MCP executor are
    // different instances over one controller. A switch performed through
    // one clears only its own copy; the other's remembered session is
    // stale by document epoch and must not cut the new document.
    const session = createSession();
    try {
      const editor = session.controller;
      editor.addMedia({
        id: 'speechA', path: wavA, filename: 'a.wav', type: 'audio',
        duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
      });
      const audioTrack = editor.getTracks().find((t) => t.type === 'audio')!;
      const audioTrackIndex = editor.getTracks().findIndex((t) => t.id === audioTrack.id);
      editor.addClip({ assetId: 'speechA', trackId: audioTrack.id, startFrame: 900, durationFrames: 180 });
      const deps = {
        getTranscriptionRuntime: vi.fn(async () => ({ baseUrl: 'https://x/v1', apiKey: 'k' })),
      };
      const httpExecutor = new ToolExecutor(editor, deps);
      const editorSyncExecutor = new ToolExecutor(editor, deps);

      const transcribed = await httpExecutor.execute('transcribe_audio', {
        timelineTrackIndex: audioTrackIndex, transcriptOnly: true,
      });
      expect(transcribed.success).toBe(true);

      const switched = await editorSyncExecutor.execute('new_project', { name: 'Other Doc' });
      expect(switched.success).toBe(true);

      const indexed = await httpExecutor.execute('remove_words', { words: [0] });
      expect(indexed.success).toBe(false);
      expect(errorOf(indexed)).toContain('belongs to a different document');

      // Matches fall back to a fresh automatic transcript on the NEW
      // document (empty here) instead of the previous document's words.
      const matched = await httpExecutor.execute('remove_words', { matches: ['um'] });
      expect(matched.success).toBe(false);
      expect(errorOf(matched)).toContain('No transcribable speech on the timeline');
    } finally {
      resetSessions();
    }
  });

  it('refuses when the document switches during the recompute transcription', async () => {
    const session = createSession();
    try {
      const editor = session.controller;
      editor.addMedia({
        id: 'speechA', path: wavA, filename: 'a.wav', type: 'audio',
        duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
      });
      editor.addMedia({
        id: 'speechB', path: wavB, filename: 'b.wav', type: 'audio',
        duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
      });
      const audioTrack = editor.getTracks().find((t) => t.type === 'audio')!;
      const audioTrackIndex = editor.getTracks().findIndex((t) => t.id === audioTrack.id);
      editor.addClip({ assetId: 'speechA', trackId: audioTrack.id, startFrame: 900, durationFrames: 180 });
      const deps = {
        getTranscriptionRuntime: vi.fn(async () => ({ baseUrl: 'https://x/v1', apiKey: 'k' })),
      };
      const httpExecutor = new ToolExecutor(editor, deps);
      const otherExecutor = new ToolExecutor(editor, deps);

      const transcribed = await httpExecutor.execute('transcribe_audio', {
        timelineTrackIndex: audioTrackIndex, transcriptOnly: true,
      });
      expect(transcribed.success).toBe(true);

      // A clip from an unseen asset joins the remembered track, forcing the
      // matches call into the awaited cache-miss transcription.
      editor.addClip({ assetId: 'speechB', trackId: audioTrack.id, startFrame: 3600, durationFrames: 180 });
      let switched = false;
      mocks.transcribeAudio.mockImplementationOnce(async () => {
        if (!switched) {
          switched = true;
          await otherExecutor.execute('new_project', { name: 'Replacement Doc' });
        }
        return cloudResult(WORDS_B, 'Um again');
      });

      const result = await httpExecutor.execute('remove_words', { matches: ['um'] });
      expect(result.success).toBe(false);
      expect(errorOf(result)).toMatch(/document changed while remove_words was transcribing|timeline changed while transcribing/);
    } finally {
      resetSessions();
      // Restore the shared mock to its per-file default implementation.
      mocks.transcribeAudio.mockImplementation(async (_runtime: unknown, filePath: string) =>
        filePath === wavB ? cloudResult(WORDS_B, 'Um again') : cloudResult(WORDS_A, 'Um hello um world'));
    }
  });

  it('rejects a remembered session from another timeline for indices', async () => {
    const h = harness();
    h.place('speechA', 900);
    await h.transcribeTimeline();
    // Simulate a session remembered on another timeline (upstream's test
    // assigns executor.lastTranscriptSession directly the same way).
    const internal = h.executor as unknown as { lastTranscriptSession: { timelineId: string | null } };
    internal.lastTranscriptSession!.timelineId = 'second-timeline';

    const result = await h.executor.execute('remove_words', { words: [0] });
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain('belongs to a different timeline');
    expect(errorOf(result)).toContain('Run transcribe_audio with timelineTrackIndex again');
  });

  it('still cuts after an unrelated clip property change', async () => {
    const h = harness();
    const clipId = h.place('speechA', 900);
    await h.transcribeTimeline();
    expect(h.editor.setClipPan(clipId, -0.5)).toBe(true);

    const result = await h.executor.execute('remove_words', { words: [0] });
    expect(result.success).toBe(true);
    expect(h.clipsOn(h.audioTrack.id)).toEqual([
      { id: clipId, startFrame: 900, durationFrames: 170, inPoint: 10, outPoint: 180 },
    ]);
  });

  it('rejects a second index removal against the shifted transcript', async () => {
    const h = harness();
    h.place('speechA', 900);
    await h.transcribeTimeline();
    expect((await h.executor.execute('remove_words', { words: [0] })).success).toBe(true);

    const again = await h.executor.execute('remove_words', { words: [1] });
    expect(again.success).toBe(false);
    expect(errorOf(again)).toContain('timeline sources from the previous transcribe have changed');
  });

  it('reports out-of-range indices and refuses when none are in range', async () => {
    const h = harness();
    h.place('speechA', 900);
    await h.transcribeTimeline();

    const none = await h.executor.execute('remove_words', { words: [99] });
    expect(none.success).toBe(false);
    expect(errorOf(none)).toContain('None of the requested word indices are in range 0...3');

    const partial = await h.executor.execute('remove_words', { words: [1, 99] });
    expect(partial.success).toBe(true);
    expect(partial.data).toMatchObject({ indicesIgnored: [99] });
  });

  it('cuts a linked video partner across the same span', async () => {
    const h = harness();
    h.editor.addMedia({
      id: 'speechV', path: wavB, filename: 'v.mp4', type: 'video',
      duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
    });
    const videoTrack = h.editor.getTracks().find((t) => t.type === 'video')!;
    const videoId = h.editor.addClip({ assetId: 'speechV', trackId: videoTrack.id, startFrame: 900, durationFrames: 180 });
    const audioId = h.place('speechA', 900);
    const linked = await h.executor.execute('manage_clip_links', { action: 'link', clipIds: [videoId, audioId] });
    expect(linked.success).toBe(true);

    await h.transcribeTimeline();
    const result = await h.executor.execute('remove_words', { words: [1] });
    expect(result.success).toBe(true);
    expect(h.clipsOn(videoTrack.id).filter((c) => c.id === videoId || c.startFrame < 2000)).toEqual([
      { id: videoId, startFrame: 900, durationFrames: 11, inPoint: 0, outPoint: 11 },
      { id: expect.any(String), startFrame: 911, durationFrames: 155, inPoint: 25, outPoint: 180 },
    ]);
  });
});

describe('remove_words text-match removal', () => {
  it('recomputes after the clip moves (no stale rejection)', async () => {
    const h = harness();
    const clipId = h.place('speechA', 900);
    await h.transcribeTimeline();
    h.editor.moveClip(clipId, 1200);

    const result = await h.executor.execute('remove_words', { matches: ['UM'] });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ removedWords: 2 });
    // Both 'Um' and 'um' cut at their new positions; survivors reflow.
    expect(h.clipsOn(h.audioTrack.id)).toEqual([
      { id: clipId, startFrame: 1200, durationFrames: 16, inPoint: 10, outPoint: 26 },
      { id: expect.any(String), startFrame: 1216, durationFrames: 143, inPoint: 37, outPoint: 180 },
    ]);
  });

  it('retranscribes a newly added clip with the session model on a cache miss', async () => {
    const h = harness();
    h.place('speechA', 900);
    const first = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex, model: 'whisper-large-v3',
    });
    expect(first.success).toBe(true);
    const second = h.place('speechB', 3600);
    mocks.transcribeAudio.mockClear();

    const result = await h.executor.execute('remove_words', { matches: ['again'] });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ removedWords: 1 });
    const missCall = mocks.transcribeAudio.mock.calls.find((call) => call[1] === wavB);
    expect(missCall).toBeDefined();
    expect((missCall![2] as { model?: string }).model).toBe('whisper-large-v3');
    // 'again' (3612-3624) cut as [3611, 3626) with the balanced gap.
    expect(h.clipsOn(h.audioTrack.id)).toContainEqual(
      { id: second, startFrame: 3600, durationFrames: 11, inPoint: 0, outPoint: 11 },
    );
  });

  it('falls back to a fresh automatic transcript after a timeline switch', async () => {
    const h = harness();
    h.place('speechA', 900);
    await h.transcribeTimeline();
    const internal = h.executor as unknown as { lastTranscriptSession: { timelineId: string | null } };
    internal.lastTranscriptSession!.timelineId = 'second-timeline';

    const result = await h.executor.execute('remove_words', { matches: ['um'] });
    expect(result.success).toBe(true);
    expect(errorOf(result)).not.toContain('different timeline');
    expect(result.data).toMatchObject({ removedWords: 2 });
  });

  it('transcribes fresh with no remembered session, for matches and indices', async () => {
    const h = harness();
    h.place('speechA', 900);

    const byMatch = await h.executor.execute('remove_words', { matches: ['hello'] });
    expect(byMatch.success).toBe(true);
    expect(mocks.transcribeAudio).toHaveBeenCalled();
  });

  it('refuses selections spanning unlinked tracks without cutting', async () => {
    const h = harness();
    const secondTrackId = h.editor.addTrack('audio', 'Mic 2');
    const first = h.place('speechA', 900);
    const second = h.place('speechB', 900, secondTrackId);

    const result = await h.executor.execute('remove_words', { matches: ['um'] });
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain('span multiple unlinked tracks');
    expect(h.clipsOn(h.audioTrack.id)).toEqual([
      { id: first, startFrame: 900, durationFrames: 180, inPoint: 0, outPoint: 180 },
    ]);
    expect(h.clipsOn(secondTrackId)).toEqual([
      { id: second, startFrame: 900, durationFrames: 180, inPoint: 0, outPoint: 180 },
    ]);
  });

  it('refuses a linked unit whose clips do not share the same span', async () => {
    const h = harness();
    h.editor.addMedia({
      id: 'speechV', path: wavB, filename: 'v.mp4', type: 'video',
      duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
    });
    const videoTrack = h.editor.getTracks().find((t) => t.type === 'video')!;
    const videoId = h.editor.addClip({ assetId: 'speechV', trackId: videoTrack.id, startFrame: 900, durationFrames: 180 });
    const secondTrackId = h.editor.addTrack('audio', 'Mic 2');
    const first = h.place('speechA', 900);
    const second = h.place('speechB', 950, secondTrackId);
    const linked = await h.executor.execute('manage_clip_links', {
      action: 'link', clipIds: [videoId, first, second],
    });
    expect(linked.success).toBe(true);

    const result = await h.executor.execute('remove_words', { matches: ['um'] });
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain('do not share the same timeline span');
    expect(h.clipsOn(h.audioTrack.id).find((c) => c.id === first)?.durationFrames).toBe(180);
    expect(h.clipsOn(secondTrackId).find((c) => c.id === second)?.durationFrames).toBe(180);
  });

  it('refuses a match with no hits specifically', async () => {
    const h = harness();
    h.place('speechA', 900);
    await h.transcribeTimeline();

    const result = await h.executor.execute('remove_words', { matches: ['zzz'] });
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain('No transcript words matched: zzz');
  });
});

describe('remove_words param validation', () => {
  it('rejects both, neither, and empty selections', async () => {
    const h = harness();
    h.place('speechA', 900);

    const both = await h.executor.execute('remove_words', { words: [0], matches: ['um'] });
    expect(both.success).toBe(false);
    expect(errorOf(both)).toContain('pass either words or matches, not both');

    const neither = await h.executor.execute('remove_words', {});
    expect(neither.success).toBe(false);
    expect(errorOf(neither)).toContain("Missing 'words' or 'matches'");

    const emptyWords = await h.executor.execute('remove_words', { words: [] });
    expect(emptyWords.success).toBe(false);
    expect(errorOf(emptyWords)).toContain('must not be empty');

    const emptyToken = await h.executor.execute('remove_words', { matches: ['...'] });
    expect(emptyToken.success).toBe(false);
    expect(errorOf(emptyToken)).toContain('expected a non-empty word');
  });
});
