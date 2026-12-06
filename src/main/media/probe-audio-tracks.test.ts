/**
 * Embedded audio-track enumeration for transcription track selection
 * (upstream PR #429): parseAudioTracks turns ffprobe JSON into the
 * positional trackIndex -> stable stream identity resolution the
 * transcribe paths validate once against.
 */
import { describe, it, expect } from 'vitest';
import {
  audioTrackStableId,
  describeAudioTracks,
  extractAudioTrackArgs,
  parseAudioTracks,
  resolveAudioTrack,
} from './probe';

const PROBE = {
  streams: [
    { index: 0, id: '0x0', codec_type: 'video', codec_name: 'h264' },
    { index: 1, id: '0x1', codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000', tags: { language: 'en', title: 'Dialogue' } },
    { index: 2, id: '0x2', codec_type: 'subtitle', codec_name: 'mov_text' },
    { index: 3, id: '0x3', codec_type: 'audio', codec_name: 'ac3', channels: 6, sample_rate: '44100', tags: { language: 'de' } },
  ],
};

describe('parseAudioTracks (#429)', () => {
  it('enumerates only audio streams, positionally, with stable identities', () => {
    const tracks = parseAudioTracks(PROBE);
    expect(tracks).toEqual([
      { trackIndex: 0, streamIndex: 1, streamId: '0x1', codec: 'aac', channels: 2, sampleRate: 48000, language: 'en', title: 'Dialogue' },
      { trackIndex: 1, streamIndex: 3, streamId: '0x3', codec: 'ac3', channels: 6, sampleRate: 44100, language: 'de' },
    ]);
  });

  it('returns [] for streamless or misshapen probe output', () => {
    expect(parseAudioTracks({ streams: [] })).toEqual([]);
    expect(parseAudioTracks({})).toEqual([]);
    expect(parseAudioTracks(null)).toEqual([]);
    expect(parseAudioTracks({ streams: [{ codec_type: 'video', index: 0 }] })).toEqual([]);
  });

  it('falls back to the streams-array position when index is absent', () => {
    const tracks = parseAudioTracks({ streams: [{ codec_type: 'audio', codec_name: 'mp3' }] });
    expect(tracks).toEqual([{ trackIndex: 0, streamIndex: 0, codec: 'mp3' }]);
  });
});

describe('resolveAudioTrack / stable id (#429)', () => {
  it('resolves a positional index to its absolute stream index and ffprobe id', () => {
    const tracks = parseAudioTracks(PROBE);
    const resolved = resolveAudioTrack(tracks, 1);
    expect(resolved).toMatchObject({ trackIndex: 1, streamIndex: 3, streamId: '0x3' });
    expect(audioTrackStableId(resolved!)).toBe('0x3');
  });

  it('selection anchors to the same stream when unrelated streams differ', () => {
    // An extra leading video stream (different container layout) must not
    // move audio track 1: its absolute stream index/id are the anchor.
    const withExtraVideo = parseAudioTracks({
      streams: [
        { index: 0, id: '0x0', codec_type: 'video', codec_name: 'h264' },
        { index: 1, id: '0x9', codec_type: 'video', codec_name: 'hevc' },
        { index: 2, id: '0x1', codec_type: 'audio', codec_name: 'aac', channels: 2 },
        { index: 4, id: '0x3', codec_type: 'audio', codec_name: 'ac3', channels: 6 },
      ],
    });
    const a = resolveAudioTrack(parseAudioTracks(PROBE), 1)!;
    const b = resolveAudioTrack(withExtraVideo, 1)!;
    expect(b.streamId).toBe(a.streamId);
    // Absolute index legitimately differs across different files; within
    // one resolution both engines map the resolved absolute index.
    expect(audioTrackStableId(b)).toBe('0x3');
    expect(b.streamIndex).toBe(4);
  });

  it('uses stream-<index> when the container provides no stream id', () => {
    expect(audioTrackStableId({ trackIndex: 0, streamIndex: 2 })).toBe('stream-2');
  });

  it('rejects out-of-range and non-integer indices', () => {
    const tracks = parseAudioTracks(PROBE);
    expect(resolveAudioTrack(tracks, 2)).toBeUndefined();
    expect(resolveAudioTrack(tracks, -1)).toBeUndefined();
    expect(resolveAudioTrack(tracks, 0.5)).toBeUndefined();
  });
});

describe('describeAudioTracks / extractAudioTrackArgs (#429)', () => {
  it('lists available tracks for refusal messages', () => {
    const text = describeAudioTracks(parseAudioTracks(PROBE));
    expect(text).toContain('0 (stream 1, 0x1, aac, 2ch');
    expect(text).toContain('1 (stream 3, 0x3, ac3, 6ch');
    expect(describeAudioTracks([])).toBe('no audio tracks');
  });

  it('extracts by absolute stream index with the engines\' WAV shape', () => {
    const track = resolveAudioTrack(parseAudioTracks(PROBE), 1)!;
    const args = extractAudioTrackArgs('movie.mkv', track, 'out.wav');
    expect(args).toEqual(['-y', '-i', 'movie.mkv', '-map', '0:3', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', 'out.wav']);
  });
});
