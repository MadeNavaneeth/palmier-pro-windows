/**
 * transcribe_audio track selection (upstream PR #429): a positional
 * trackIndex is validated once against the asset's ffprobe audio streams
 * and resolved to the selected stream's stable identity; local whisper
 * receives that absolute stream index, cloud/custom receive an extracted
 * temp WAV carrying only that stream. Omitted = default stream, no probe.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import fsSync from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';
import { resolveLocalSttPaths } from '../media/whisper-local';
import type { AudioTrackInfo } from '../media/probe';
import type { TranscriptionResult } from './transcribe';

const mocks = vi.hoisted(() => ({ transcribeAudio: vi.fn() }));
vi.mock('./transcribe', () => ({
  transcribeAudio: mocks.transcribeAudio,
}));

let tmpDir = '';
let wavPath = '';
let sttDir = '';

const TRACKS: AudioTrackInfo[] = [
  { trackIndex: 0, streamIndex: 1, streamId: '0x1', codec: 'aac', channels: 2, language: 'en' },
  { trackIndex: 1, streamIndex: 3, streamId: '0x3', codec: 'ac3', channels: 6, language: 'de' },
];

const WORDS = [
  { word: 'Welcome', startSec: 0.0, endSec: 0.5 },
  { word: 'back.', startSec: 0.6, endSec: 1.0 },
];

const localResult: TranscriptionResult = {
  text: 'Welcome back.',
  words: WORDS,
  segments: [],
  model: 'local:base',
};

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcribe-track-'));
  wavPath = path.join(tmpDir, 'speech.wav');
  await fs.writeFile(wavPath, Buffer.alloc(64));
  sttDir = path.join(tmpDir, 'userData');
  const paths = resolveLocalSttPaths(sttDir);
  await fs.mkdir(paths.binDir, { recursive: true });
  await fs.mkdir(paths.modelsDir, { recursive: true });
  await fs.writeFile(paths.binaryPath, 'fake-exe');
  await fs.writeFile(paths.modelPath('base')!, 'fake-model');
  mocks.transcribeAudio.mockReset();
  mocks.transcribeAudio.mockResolvedValue({
    text: 'Welcome back.', words: WORDS, segments: [], model: 'whisper-1',
  });
});

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
  vi.restoreAllMocks();
});

function harness(opts: {
  tracks?: AudioTrackInfo[] | Error;
  cloud?: { baseUrl: string; apiKey: string } | null;
} = {}) {
  const editor = new EditorController();
  editor.addMedia({
    id: 'speech', path: wavPath, filename: 'speech.wav', type: 'audio',
    duration: 6, fileSize: 64, addedAt: new Date().toISOString(),
  });
  const probeAudioTracks = vi.fn(async () => {
    if (opts.tracks instanceof Error) throw opts.tracks;
    return opts.tracks ?? TRACKS;
  });
  const extractedPath = path.join(tmpDir, 'extracted-track.wav');
  const extractAudioTrack = vi.fn(async () => {
    await fs.writeFile(extractedPath, Buffer.alloc(16));
    return extractedPath;
  });
  const runLocalTranscription = vi.fn(async () => localResult);
  const getTranscriptionRuntime = vi.fn().mockResolvedValue(
    opts.cloud === null ? null : (opts.cloud ?? { baseUrl: 'https://x/v1', apiKey: 'k' }),
  );
  const executor = new ToolExecutor(editor, {
    getTranscriptionRuntime,
    // Local engine only "available" for the explicit-local cases
    // (cloud: null); otherwise auto-resolution would prefer it over cloud.
    getLocalSttDir: () => (opts.cloud === null ? sttDir : null),
    runLocalTranscription,
    probeAudioTracks,
    extractAudioTrack,
  });
  return { editor, executor, probeAudioTracks, extractAudioTrack, extractedPath, runLocalTranscription };
}

describe('transcribe_audio track selection (#429)', () => {
  it('omitted trackIndex keeps default behavior and never probes', async () => {
    const { executor, probeAudioTracks, extractAudioTrack } = harness();
    const result = await executor.execute('transcribe_audio', { assetId: 'speech' });
    expect(result.success).toBe(true);
    expect(probeAudioTracks).not.toHaveBeenCalled();
    expect(extractAudioTrack).not.toHaveBeenCalled();
    expect(mocks.transcribeAudio).toHaveBeenCalledWith(
      { baseUrl: 'https://x/v1', apiKey: 'k' }, wavPath, expect.anything(),
    );
    expect((result.data as Record<string, unknown>).audioTrackIndex).toBeUndefined();
  });

  it('cloud: extracts the selected stream, transcribes it, and cleans up', async () => {
    const { executor, probeAudioTracks, extractAudioTrack, extractedPath } = harness();
    const result = await executor.execute('transcribe_audio', { assetId: 'speech', trackIndex: 1 });
    expect(result.success).toBe(true);
    expect(probeAudioTracks).toHaveBeenCalledWith(wavPath);
    expect(extractAudioTrack).toHaveBeenCalledWith(wavPath, TRACKS[1]);
    expect(mocks.transcribeAudio).toHaveBeenCalledWith(
      { baseUrl: 'https://x/v1', apiKey: 'k' }, extractedPath, expect.anything(),
    );
    expect(fsSync.existsSync(extractedPath)).toBe(false);
    expect(result.data).toMatchObject({ audioTrackIndex: 1, audioTrackId: '0x3', audioStreamIndex: 3 });
    const data = result.data as { cues: number };
    expect(data.cues).toBe(1);
  });

  it('local: passes the resolved absolute stream index, no extraction', async () => {
    const { executor, extractAudioTrack, runLocalTranscription } = harness({ cloud: null });
    const result = await executor.execute('transcribe_audio', {
      assetId: 'speech', engine: 'local', trackIndex: 1,
    });
    expect(result.success).toBe(true);
    expect(runLocalTranscription).toHaveBeenCalledWith(expect.objectContaining({
      audioPath: wavPath, audioStreamIndex: 3, audioTrackId: '0x3',
    }));
    expect(extractAudioTrack).not.toHaveBeenCalled();
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ audioTrackIndex: 1, audioTrackId: '0x3', audioStreamIndex: 3 });
  });

  it('refuses an out-of-range trackIndex, listing available tracks, placing nothing', async () => {
    const { editor, executor, extractAudioTrack } = harness();
    const result = await executor.execute('transcribe_audio', { assetId: 'speech', trackIndex: 5 });
    expect(result.success).toBe(false);
    const error = (result as { error?: string }).error ?? '';
    expect(error).toContain('Audio track 5 does not exist');
    expect(error).toContain('0x3');
    expect(error).toContain('Omit trackIndex to use the backend default stream selection');
    expect(error).not.toContain('first audio track');
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    expect(extractAudioTrack).not.toHaveBeenCalled();
    expect(editor.getClips()).toHaveLength(0);
  });

  it('refuses trackIndex 0 when the asset has no audio tracks', async () => {
    const { executor } = harness({ tracks: [] });
    const result = await executor.execute('transcribe_audio', { assetId: 'speech', trackIndex: 0 });
    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('no audio tracks');
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it('surfaces probe failures without running an engine', async () => {
    const { executor, runLocalTranscription } = harness({ tracks: new Error('ffprobe missing') });
    const result = await executor.execute('transcribe_audio', {
      assetId: 'speech', engine: 'local', trackIndex: 0,
    });
    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('Could not enumerate audio tracks');
    expect((result as { error?: string }).error).toContain('ffprobe missing');
    expect(runLocalTranscription).not.toHaveBeenCalled();
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it('rejects a negative trackIndex at schema validation, before probing', async () => {
    const { executor, probeAudioTracks } = harness();
    const result = await executor.execute('transcribe_audio', { assetId: 'speech', trackIndex: -1 });
    expect(result.success).toBe(false);
    expect(probeAudioTracks).not.toHaveBeenCalled();
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });
});
