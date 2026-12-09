/**
 * Timeline-track transcription scope (upstream PR #429, timeline half):
 * a positional index into the timeline tracks resolves to that audio
 * track's transcribable clips, in timeline order, or refuses specifically.
 */
import { describe, it, expect } from 'vitest';
import type { Clip, MediaAsset, Track } from '../types/project';
import { resolveTimelineTrackTranscriptionScope } from './track-scope';

function track(overrides: Partial<Track> = {}): Track {
  return {
    id: 'a1', name: 'Audio 1', type: 'audio', locked: false, visible: true,
    order: 1, ...overrides,
  };
}

function clip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'c1', trackId: 'a1', type: 'audio', assetId: 'speech',
    startFrame: 0, durationFrames: 180, inPoint: 0, outPoint: 180,
    x: 0, y: 0, width: 0, height: 0, rotation: 0, scaleX: 1, scaleY: 1,
    opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false,
    ...overrides,
  };
}

function asset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id: 'speech', path: 'C:/media/speech.wav', filename: 'speech.wav',
    type: 'audio', duration: 180, fileSize: 1024,
    addedAt: new Date().toISOString(), ...overrides,
  };
}

const videoTrack = track({ id: 'v1', name: 'Video 1', type: 'video', order: 0 });

describe('resolveTimelineTrackTranscriptionScope (#429)', () => {
  it('resolves an audio track to its clips in timeline order', () => {
    const scope = resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()],
      [
        clip({ id: 'late', startFrame: 900 }),
        clip({ id: 'early', startFrame: 90, assetId: 'other' }),
        clip({ id: 'elsewhere', trackId: 'v1', type: 'video', startFrame: 0 }),
      ],
      [asset(), asset({ id: 'other', filename: 'other.wav' })],
      1,
    );
    expect(scope.track.id).toBe('a1');
    expect(scope.trackIndex).toBe(1);
    expect(scope.targets.map((t) => t.clip.id)).toEqual(['early', 'late']);
    expect(scope.targets.map((t) => t.asset.id)).toEqual(['other', 'speech']);
  });

  it('refuses an out-of-range index, listing the audio track indices', () => {
    expect(() => resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()], [], [], 9,
    )).toThrow(/Timeline track 9 does not exist. Valid range: 0..1. Audio tracks are at indices: 1/);
  });

  it('refuses on an empty timeline', () => {
    expect(() => resolveTimelineTrackTranscriptionScope([], [], [], 0))
      .toThrow(/the timeline has no tracks/);
  });

  it('refuses a video track, directing linked-audio callers to the audio track', () => {
    expect(() => resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()], [clip()], [asset()], 0,
    )).toThrow(/is a video track, not an audio track.*linked audio track instead/s);
  });

  it('refuses an audio track with no clips', () => {
    expect(() => resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()], [], [asset()], 1,
    )).toThrow(/has no clips to transcribe/);
  });

  it('refuses when every clip on the track is non-media', () => {
    const titleOnly = clip({ id: 't', type: 'title', assetId: '' });
    expect(() => resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()], [titleOnly], [asset()], 1,
    )).toThrow(/has no transcribable audio \(clip types: title\)/);
  });

  it('names a clip whose asset is missing instead of silently dropping it', () => {
    const broken = clip({ id: 'gone-clip', assetId: 'gone' });
    expect(() => resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()], [broken], [asset()], 1,
    )).toThrow(/Clip gone-clip .* references missing asset gone/);
  });

  it('skips non-media clips when a real audio clip is present', () => {
    const scope = resolveTimelineTrackTranscriptionScope(
      [videoTrack, track()],
      [clip({ id: 't', type: 'title', assetId: '', startFrame: 0 }), clip({ id: 'a', startFrame: 30 })],
      [asset()],
      1,
    );
    expect(scope.targets.map((t) => t.clip.id)).toEqual(['a']);
  });
});
