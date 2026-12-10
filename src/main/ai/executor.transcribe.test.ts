/**
 * transcribe_audio (#39 groundwork / #91): the executor bridges the pure
 * transcription transport and the caption planner. The transport is mocked
 * (network); what is under test is resolution, refusal, and caption
 * materialization.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { ToolExecutor } from './executor';
import { EditorController } from '../../shared/editor/controller';

const mocks = vi.hoisted(() => ({ transcribeAudio: vi.fn() }));
vi.mock('./transcribe', () => ({
  transcribeAudio: mocks.transcribeAudio,
}));

import { transcribeAudio } from './transcribe';

let tmpDir = '';
let wavPath = '';

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcribe-'));
  wavPath = path.join(tmpDir, 'speech.wav');
  // Minimal WAV header; the transport is mocked so bytes are irrelevant,
  // but a real file keeps any accidental read honest.
  const buf = Buffer.alloc(8192);
  buf.write('RIFF', 0);
  buf.write('WAVE', 8);
  await fs.writeFile(wavPath, buf);

  mocks.transcribeAudio.mockReset();
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function harness(runtime?: { baseUrl: string; apiKey: string } | null) {
  const editor = new EditorController();
  editor.addMedia({
    id: 'speech', path: wavPath, filename: 'speech.wav', type: 'audio',
    duration: 6, fileSize: 8192, addedAt: new Date().toISOString(),
  });
  const getTranscriptionRuntime = vi.fn().mockResolvedValue(runtime ?? null);
  const executor = new ToolExecutor(editor, { getTranscriptionRuntime });
  return { editor, executor, getTranscriptionRuntime };
}

const WORDS = [
  { word: 'Welcome', startSec: 0.0, endSec: 0.5 },
  { word: 'back.', startSec: 0.6, endSec: 1.0 },
];

describe('transcribe_audio', () => {
  it('plans captions onto a fresh track with word-snapped timing', async () => {
    const { editor, executor, getTranscriptionRuntime } = harness({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
    });
    mocks.transcribeAudio.mockResolvedValue({
      text: 'Welcome back.',
      words: WORDS,
      segments: [],
      model: 'whisper-1',
    });

    const result = await executor.execute('transcribe_audio', {
      assetId: 'speech', language: 'en',
    });

    expect(result.success).toBe(true);
    const data = result.data as { cues: number; trackId: string; words: number };
    expect(data.cues).toBe(1);
    expect(data.words).toBe(2);

    const trackClips = editor.getClips().filter((c) => c.trackId === data.trackId);
    expect(trackClips).toHaveLength(1);
    expect(trackClips[0].text).toBe('Welcome back.');
    expect(trackClips[0].startFrame).toBe(0); // snapped to word start
    expect(getTranscriptionRuntime).toHaveBeenCalled();

    // Transport receives the runtime + resolved options.
    expect(mocks.transcribeAudio).toHaveBeenCalledWith(
      { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' },
      wavPath,
      { language: 'en', model: undefined, signal: expect.any(AbortSignal) },
    );
    void transcribeAudio;
  });

  it('honours caption planning controls (#91)', async () => {
    const { editor, executor } = harness({ baseUrl: 'https://x/v1', apiKey: 'k' });
    mocks.transcribeAudio.mockResolvedValue({
      text: 'one two three four',
      words: [
        { word: 'one', startSec: 0.0, endSec: 0.2 },
        { word: 'two', startSec: 0.3, endSec: 0.5 },
        { word: 'three', startSec: 0.6, endSec: 0.8 },
        { word: 'four', startSec: 0.9, endSec: 1.1 },
      ],
      segments: [],
      model: 'whisper-1',
    });

    const result = await executor.execute('transcribe_audio', {
      assetId: 'speech',
      maxWordsPerCue: 2,
    });

    expect(result.success).toBe(true);
    const data = result.data as { cues: number; trackId: string };
    // Four words at two per caption = two cues on the new track.
    expect(data.cues).toBe(2);
    expect(editor.getClips().filter((c) => c.trackId === data.trackId)).toHaveLength(2);
  });

  it('refuses cleanly when no transcription runtime is configured', async () => {
    const { editor, executor } = harness(null);

    const result = await executor.execute('transcribe_audio', { assetId: 'speech' });

    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toMatch(/No transcription engine is ready/);
    expect(editor.getTracks().filter((t) => t.type === 'video')).toHaveLength(1); // default only
  });

  it('discards captions when the timeline changed during transcription (#372)', async () => {
    // Deterministic clock: addMedia stamps updatedAt from the wall clock, so
    // without an advance it can land in the same millisecond as the revision
    // captured at the start of the run and the test would flake.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const { editor, executor } = harness({ baseUrl: 'https://x/v1', apiKey: 'k' });
      mocks.transcribeAudio.mockImplementation(async () => {
        // A concurrent edit (the user in the window, another surface) moves
        // the project revision while the long transcription is still running.
        vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
        editor.addMedia({
          id: 'other', path: wavPath, filename: 'other.wav', type: 'audio',
          duration: 1, fileSize: 1, addedAt: new Date().toISOString(),
        });
        return { text: 'Welcome back.', words: WORDS, segments: [], model: 'whisper-1' };
      });

      const result = await executor.execute('transcribe_audio', { assetId: 'speech' });

      expect(result.success).toBe(false);
      expect((result as { error?: string }).error).toMatch(/timeline changed/i);
      // No caption track was placed: the stale plan never reached the editor.
      expect(editor.getClips()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces transport failures without placing clips', async () => {
    const { editor, executor } = harness({ baseUrl: 'https://x/v1', apiKey: 'k' });
    mocks.transcribeAudio.mockRejectedValue(new Error('401 invalid key'));

    const result = await executor.execute('transcribe_audio', { assetId: 'speech' });

    expect(result.success).toBe(false);
    expect((result as { error?: string }).error).toContain('401');
    expect(editor.getClips()).toHaveLength(0);
  });
});
