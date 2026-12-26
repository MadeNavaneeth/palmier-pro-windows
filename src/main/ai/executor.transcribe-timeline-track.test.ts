/**
 * transcribe_audio timeline-track scope (upstream PR #429, timeline half):
 * `timelineTrackIndex` selects one timeline audio track; every
 * transcribable clip on it is transcribed (a repeated asset once) and cues
 * anchor per clip with the same placement math as the asset-scoped
 * embedded-stream path. Refusals are specific and place nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import fsSync from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';
import { resolveLocalSttPaths } from '../media/whisper-local';
import type { TranscriptionResult } from './transcribe';

const mocks = vi.hoisted(() => ({ transcribeAudio: vi.fn() }));
vi.mock('./transcribe', () => ({
  transcribeAudio: mocks.transcribeAudio,
}));

let tmpDir = '';
let wavA = '';
let wavB = '';
let sttDir = '';

const WORDS_A = [
  { word: 'Welcome', startSec: 0.0, endSec: 0.5 },
  { word: 'back.', startSec: 0.6, endSec: 1.0 },
];
const WORDS_B = [
  { word: 'Second', startSec: 0.0, endSec: 0.4 },
  { word: 'clip.', startSec: 0.5, endSec: 0.9 },
];

function cloudResult(words: TranscriptionResult['words'], text: string): TranscriptionResult {
  return { text, words: [...words], segments: [], model: 'whisper-1' };
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcribe-timeline-'));
  wavA = path.join(tmpDir, 'a.wav');
  wavB = path.join(tmpDir, 'b.wav');
  await fs.writeFile(wavA, Buffer.alloc(64));
  await fs.writeFile(wavB, Buffer.alloc(64));
  sttDir = path.join(tmpDir, 'userData');
  const paths = resolveLocalSttPaths(sttDir);
  await fs.mkdir(paths.binDir, { recursive: true });
  await fs.mkdir(paths.modelsDir, { recursive: true });
  await fs.writeFile(paths.binaryPath, 'fake-exe');
  await fs.writeFile(paths.modelPath('base')!, 'fake-model');
  mocks.transcribeAudio.mockReset();
  mocks.transcribeAudio.mockImplementation(async (_runtime: unknown, filePath: string) =>
    filePath === wavB
      ? cloudResult(WORDS_B, 'Second clip.')
      : cloudResult(WORDS_A, 'Welcome back.'));
});

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
  vi.restoreAllMocks();
});

function harness(opts: { local?: boolean; onSetup?: () => void } = {}) {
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
  const videoTrackIndex = editor.getTracks().findIndex((t) => t.type === 'video');
  const probeAudioTracks = vi.fn(async () => []);
  const extractAudioTrack = vi.fn(async () => wavA);
  const runLocalTranscription = vi.fn(async (_input: {
    audioPath: string; audioStreamIndex?: number; audioTrackId?: string;
  }): Promise<TranscriptionResult> => cloudResult(WORDS_A, 'Welcome back.'));
  const executor = new ToolExecutor(editor, {
    getTranscriptionRuntime: vi.fn().mockImplementation(async () => {
      opts.onSetup?.();
      return opts.local ? null : { baseUrl: 'https://x/v1', apiKey: 'k' };
    }),
    getLocalSttDir: () => (opts.local ? sttDir : null),
    runLocalTranscription,
    probeAudioTracks,
    extractAudioTrack,
  });
  const place = (assetId: string, startFrame: number) =>
    editor.addClip({ assetId, trackId: audioTrack.id, startFrame, durationFrames: 180 });
  return {
    editor, executor, audioTrack, audioTrackIndex, videoTrackIndex, place,
    probeAudioTracks, extractAudioTrack, runLocalTranscription,
  };
}

function captionFrames(editor: EditorController, trackId: string) {
  return editor.getClips()
    .filter((c) => c.trackId === trackId)
    .map((c) => ({ text: c.text, startFrame: c.startFrame, durationFrames: c.durationFrames }));
}

describe('transcribe_audio timeline-track scope (#429)', () => {
  it('anchors cues identically to the asset-scoped embedded-stream path', async () => {
    const byTimeline = harness();
    const clipId = byTimeline.place('speechA', 900);
    const timelineResult = await byTimeline.executor.execute('transcribe_audio', {
      timelineTrackIndex: byTimeline.audioTrackIndex,
    });
    expect(timelineResult.success).toBe(true);

    const byAsset = harness();
    byAsset.place('speechA', 900);
    const assetResult = await byAsset.executor.execute('transcribe_audio', {
      assetId: 'speechA',
    });
    expect(assetResult.success).toBe(true);

    const timelineData = timelineResult.data as { cues: number; trackId: string };
    const assetData = assetResult.data as { cues: number; trackId: string };
    expect(timelineData.cues).toBe(assetData.cues);
    expect(captionFrames(byTimeline.editor, timelineData.trackId))
      .toEqual(captionFrames(byAsset.editor, assetData.trackId));
    // 900 + word offsets at 30fps (the shared placeCaptionCue math).
    expect(captionFrames(byTimeline.editor, timelineData.trackId)[0]!.startFrame).toBe(900);

    expect(timelineResult.data).toMatchObject({
      timelineTrackIndex: byTimeline.audioTrackIndex,
      timelineTrackId: byTimeline.audioTrack.id,
      sourceClipIds: [clipId],
      sourceAssetIds: ['speechA'],
    });
    // The timeline scope never touches embedded-stream enumeration.
    expect(byTimeline.probeAudioTracks).not.toHaveBeenCalled();
    expect(byTimeline.extractAudioTrack).not.toHaveBeenCalled();
  });

  it('rejects malformed source timings in both asset and timeline scope', async () => {
    const malformedWords = [
      { word: 'negative', startSec: -0.5, endSec: 0.1 },
      { word: 'reversed', startSec: 0.502, endSec: 0.501 },
      { word: 'valid', startSec: 0.6, endSec: 0.8 },
    ];
    mocks.transcribeAudio.mockResolvedValue(cloudResult(malformedWords, 'negative reversed valid'));
    const byTimeline = harness();
    byTimeline.place('speechA', 900);
    const timeline = await byTimeline.executor.execute('transcribe_audio', {
      timelineTrackIndex: byTimeline.audioTrackIndex,
    });
    const byAsset = harness();
    byAsset.place('speechA', 900);
    const asset = await byAsset.executor.execute('transcribe_audio', { assetId: 'speechA' });
    expect(timeline.success).toBe(true);
    expect(asset.success).toBe(true);
    const timelineCues = captionFrames(byTimeline.editor, (timeline.data as { trackId: string }).trackId);
    const assetCues = captionFrames(byAsset.editor, (asset.data as { trackId: string }).trackId);
    expect(timelineCues).toEqual(assetCues);
    expect(timelineCues.map(({ text, startFrame }) => ({ text, startFrame })))
      .toEqual([{ text: 'valid', startFrame: 918 }]);
    expect(timeline.data).toMatchObject({ words: 1, transcriptWords: [{ text: 'valid' }] });
    expect(asset.data).toMatchObject({ words: 1 });
  });

  it('keeps valid words straddling a trimmed source boundary', async () => {
    const h = harness();
    const clipId = h.place('speechA', 900);
    h.editor.trimClip(clipId, 15, 195);
    mocks.transcribeAudio.mockResolvedValue(cloudResult([
      { word: 'negative', startSec: -0.5, endSec: 0.6 },
      { word: 'crossing', startSec: 0.4, endSec: 0.7 },
      { word: 'reversed', startSec: 0.502, endSec: 0.501 },
    ], 'negative crossing reversed'));
    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex,
    });
    expect(result.success).toBe(true);
    expect(captionFrames(h.editor, (result.data as { trackId: string }).trackId)
      .map(({ text, startFrame }) => ({ text, startFrame })))
      .toEqual([{ text: 'crossing', startFrame: 900 }]);
    expect(result.data).toMatchObject({ words: 1, transcriptWords: [{ text: 'crossing' }] });
  });

  it('explains when malformed timestamps leave no placeable captions', async () => {
    const bad = cloudResult([
      { word: 'negative', startSec: -0.5, endSec: 0.1 },
      { word: 'reversed', startSec: 0.502, endSec: 0.501 },
    ], 'negative reversed');
    mocks.transcribeAudio.mockResolvedValue(bad);
    for (const scope of ['asset', 'timeline'] as const) {
      const h = harness();
      h.place('speechA', 900);
      const tracksBefore = h.editor.getTracks().length;
      const result = await h.executor.execute('transcribe_audio', scope === 'asset'
        ? { assetId: 'speechA' }
        : { timelineTrackIndex: h.audioTrackIndex });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ words: 0, cues: 0, trackId: '', note: expect.stringContaining('nothing was placed') });
      expect(h.editor.getTracks()).toHaveLength(tracksBefore);
    }
    const h = harness();
    h.place('speechA', 900);
    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex, transcriptOnly: true,
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      words: 0, cues: 0, transcriptWords: [], note: expect.stringContaining('no valid timed words'),
    });
  });

  it('reports the indexed timeline word count for transcript-only repeated clips', async () => {
    const h = harness();
    const first = h.place('speechA', 900);
    h.place('speechA', 3600);
    h.editor.trimClip(first, 15, 195);
    mocks.transcribeAudio.mockResolvedValue(cloudResult([
      { word: 'negative', startSec: -0.5, endSec: 0.6 },
      { word: 'before', startSec: 0.1, endSec: 0.4 },
      { word: 'crossing', startSec: 0.4, endSec: 0.7 },
      { word: 'after', startSec: 0.8, endSec: 1.0 },
      { word: 'reversed', startSec: 1.2, endSec: 1.1 },
      { word: 'extra', startSec: 1.3, endSec: 1.5 },
    ], 'negative before crossing after reversed extra'));
    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex, transcriptOnly: true,
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      cues: 0, words: 7,
      transcriptWords: [
        { text: 'crossing' }, { text: 'after' }, { text: 'extra' },
        { text: 'before' }, { text: 'crossing' }, { text: 'after' }, { text: 'extra' },
      ],
    });
    expect(mocks.transcribeAudio).toHaveBeenCalledTimes(1);
  });

  it('transcribes every clip on the track, anchored per clip, on one new track', async () => {
    const h = harness();
    const first = h.place('speechA', 900);
    const second = h.place('speechB', 3600);
    const tracksBefore = h.editor.getTracks().length;

    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex,
    });
    expect(result.success).toBe(true);
    const data = result.data as { cues: number; trackId: string; words: number };
    expect(data.words).toBe(WORDS_A.length + WORDS_B.length);
    expect(data.cues).toBe(2);
    expect(h.editor.getTracks()).toHaveLength(tracksBefore + 1);
    expect(captionFrames(h.editor, data.trackId)).toEqual([
      { text: 'Welcome back.', startFrame: 900, durationFrames: 30 },
      // Final caption takes the upstream #510 trailing hold (+15 frames).
      { text: 'Second clip.', startFrame: 3600, durationFrames: 42 },
    ]);
    expect(result.data).toMatchObject({
      sourceClipIds: [first, second],
      sourceAssetIds: ['speechA', 'speechB'],
    });
    expect(mocks.transcribeAudio).toHaveBeenCalledTimes(2);
  });

  it('transcribes a repeated asset once but places its cues for both clips', async () => {
    const h = harness();
    h.place('speechA', 900);
    h.place('speechA', 3600);

    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex,
    });
    expect(result.success).toBe(true);
    expect(mocks.transcribeAudio).toHaveBeenCalledTimes(1);
    const data = result.data as { cues: number; trackId: string; words: number };
    expect(data.cues).toBe(2);
    expect(data.words).toBe(WORDS_A.length * 2);
    expect(captionFrames(h.editor, data.trackId).map((c) => c.startFrame)).toEqual([900, 3600]);
    expect(result.data).toMatchObject({ sourceAssetIds: ['speechA'] });
  });

  it('local engine: timeline scope uses the backend default stream (no embedded selection)', async () => {
    const h = harness({ local: true });
    h.place('speechA', 900);

    const result = await h.executor.execute('transcribe_audio', {
      engine: 'local', timelineTrackIndex: h.audioTrackIndex,
    });
    expect(result.success).toBe(true);
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    const input = h.runLocalTranscription.mock.calls[0]![0];
    expect(input.audioPath).toBe(wavA);
    expect(input.audioStreamIndex).toBeUndefined();
    expect(input.audioTrackId).toBeUndefined();
    expect(result.data).toMatchObject({ timelineTrackIndex: h.audioTrackIndex });
    expect(fsSync.existsSync(wavA)).toBe(true);
  });

  it('refuses a video track index, naming the linked-audio direction', async () => {
    const h = harness();
    h.place('speechA', 900);
    const clipsBefore = h.editor.getClips().length;

    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.videoTrackIndex,
    });
    expect(result.success).toBe(false);
    const error = (result as { error?: string }).error ?? '';
    expect(error).toContain('is a video track, not an audio track');
    expect(error).toContain('linked audio track');
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    expect(h.editor.getClips()).toHaveLength(clipsBefore);
  });

  it('refuses an out-of-range timelineTrackIndex with the valid range', async () => {
    const h = harness();
    h.place('speechA', 900);

    const result = await h.executor.execute('transcribe_audio', { timelineTrackIndex: 99 });
    expect(result.success).toBe(false);
    const error = (result as { error?: string }).error ?? '';
    expect(error).toContain('Timeline track 99 does not exist');
    expect(error).toContain('Valid range:');
    expect(error).toContain('Audio tracks are at indices: ' + h.audioTrackIndex);
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it('refuses an empty audio track', async () => {
    const h = harness();
    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex,
    });
    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('has no clips to transcribe');
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it('refuses ambiguous scope combinations specifically', async () => {
    const h = harness();
    h.place('speechA', 900);

    const both = await h.executor.execute('transcribe_audio', {
      assetId: 'speechA', timelineTrackIndex: h.audioTrackIndex,
    });
    expect(both.success).toBe(false);
    expect((both as { error?: string }).error)
      .toContain('Pass either assetId or timelineTrackIndex, not both.');

    const embedded = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex, trackIndex: 0,
    });
    expect(embedded.success).toBe(false);
    expect((embedded as { error?: string }).error)
      .toContain('cannot be combined with trackIndex');

    const neither = await h.executor.execute('transcribe_audio', {});
    expect(neither.success).toBe(false);
    expect((neither as { error?: string }).error)
      .toContain('assetId is required unless timelineTrackIndex is passed.');

    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    expect(h.probeAudioTracks).not.toHaveBeenCalled();
  });

  it('maps words through a trimmed clip source window (no whole-asset replay)', async () => {
    const h = harness();
    const clipId = h.place('speechA', 900);
    // Play source [0.5s, 6.5s): \'Welcome\' (0-0.5s) ends at the window
    // start and is excluded; \'back.\' (0.6-1.0s) lands (0.6-0.5)s into the
    // clip — frame 903, not the asset-relative frame 918.
    h.editor.trimClip(clipId, 15, 195);

    const result = await h.executor.execute('transcribe_audio', {
      timelineTrackIndex: h.audioTrackIndex,
    });
    expect(result.success).toBe(true);
    const data = result.data as { cues: number; trackId: string };
    expect(data.cues).toBe(1);
    expect(captionFrames(h.editor, data.trackId)).toEqual([
      // Single (final) caption: upstream #510 trailing hold adds 15 frames.
      { text: 'back.', startFrame: 903, durationFrames: 27 },
    ]);
  });

  it('discards placements when the timeline moved during engine setup (#372)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const h = harness({
        onSetup: () => {
          // A concurrent edit during runtime setup, after the scope (and
          // its retained clip positions) were resolved.
          vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
          h.editor.addMedia({
            id: 'other', path: wavA, filename: 'other.wav', type: 'audio',
            duration: 1, fileSize: 1, addedAt: new Date().toISOString(),
          });
        },
      });
      h.place('speechA', 900);
      const clipsBefore = h.editor.getClips().length;

      const result = await h.executor.execute('transcribe_audio', {
        timelineTrackIndex: h.audioTrackIndex,
      });
      expect(result.success).toBe(false);
      expect((result as { error?: string }).error).toMatch(/timeline changed/i);
      expect(h.editor.getClips()).toHaveLength(clipsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a negative timelineTrackIndex at schema validation, before any engine', async () => {
    const h = harness();
    h.place('speechA', 900);
    const result = await h.executor.execute('transcribe_audio', { timelineTrackIndex: -1 });
    expect(result.success).toBe(false);
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });
});
