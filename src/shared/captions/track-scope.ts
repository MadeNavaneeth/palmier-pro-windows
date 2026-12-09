/**
 * Timeline-track transcription scope (upstream PR #429, timeline half).
 *
 * Upstream's `get_transcript`/`add_captions` take a positional
 * `trackIndex` into the timeline's tracks, validate it once, resolve it to
 * a stable track id, and transcribe EVERY transcribable clip on that track
 * (each clip is a fragment; words are anchored per clip). This port's
 * `transcribe_audio` already shipped the other half of #429 — an embedded
 * ffprobe stream selection on an asset — so the timeline scope is a distinct
 * parameter, `timelineTrackIndex`, resolved here before any engine runs.
 *
 * Windows clips carry no embedded-stream choice (the timeline plays each
 * asset's default stream), so a timeline target resolves to
 * clip -> asset with the backend's default stream selection, exactly what
 * the clip plays. Selecting a non-default embedded stream stays the
 * asset-scoped `trackIndex` form; the two scopes are mutually exclusive in
 * the executor because a timeline clip cannot name a stream it does not play.
 *
 * Refusals are specific receipt errors (thrown, like the silence scoping
 * resolver), never a silent fall-back to automatic selection: upstream
 * rejects an out-of-range index, a track with no transcribable audio, and
 * directs video-with-linked-audio callers to the linked audio track.
 */

import type { Clip, MediaAsset, Track } from '../types/project';

/** One clip on the selected track, resolved to its library asset. */
export interface TimelineTranscriptionTarget {
  clip: Clip;
  asset: MediaAsset;
}

export interface TimelineTranscriptionScope {
  /** The resolved track (stable id carried into the receipt). */
  track: Track;
  /** Its 0-based position in timeline track order, as requested. */
  trackIndex: number;
  /** Every transcribable clip on the track, in timeline order. */
  targets: TimelineTranscriptionTarget[];
}

function isTranscribable(clip: Clip, asset: MediaAsset | undefined): asset is MediaAsset {
  if (!asset) return false;
  if (clip.type !== 'audio' && clip.type !== 'video') return false;
  return asset.type === 'audio' || asset.type === 'video';
}

/**
 * Resolve a positional timeline track index to the track's transcribable
 * clips. Throws with a specific message for: a non-integer or out-of-range
 * index, a non-audio track, an audio track with no clips, and a clip whose
 * asset is missing from the library (named, not silently skipped — a partial
 * transcript would read as complete).
 */
export function resolveTimelineTrackTranscriptionScope(
  tracks: readonly Track[],
  clips: readonly Clip[],
  media: readonly MediaAsset[],
  timelineTrackIndex: number,
): TimelineTranscriptionScope {
  if (!Number.isInteger(timelineTrackIndex) || timelineTrackIndex < 0) {
    throw new Error(
      'timelineTrackIndex must be a non-negative integer index into the timeline tracks.',
    );
  }
  if (tracks.length === 0) {
    throw new Error(
      'Timeline track ' + timelineTrackIndex + ' does not exist: the timeline has no tracks. '
      + 'Pass the index of an audio track (0-based, in timeline track order).',
    );
  }
  if (timelineTrackIndex >= tracks.length) {
    const audioIndices = tracks
      .map((track, index) => (track.type === 'audio' ? index : -1))
      .filter((index) => index >= 0);
    throw new Error(
      'Timeline track ' + timelineTrackIndex + ' does not exist. Valid range: 0..'
      + (tracks.length - 1) + '. Audio tracks are at indices: '
      + (audioIndices.length > 0 ? audioIndices.join(', ') : 'none')
      + '. Pass timelineTrackIndex as a 0-based index into the timeline tracks.',
    );
  }

  const track = tracks[timelineTrackIndex]!;
  if (track.type !== 'audio') {
    throw new Error(
      'Timeline track ' + timelineTrackIndex + ' ("' + track.name + '") is a ' + track.type
      + ' track, not an audio track. Pass the index of an audio track. '
      + 'If its clips have linked audio, use the linked audio track instead.',
    );
  }

  const onTrack = clips
    .filter((clip) => clip.trackId === track.id)
    .sort((a, b) => (a.startFrame - b.startFrame) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (onTrack.length === 0) {
    throw new Error(
      'Timeline audio track ' + timelineTrackIndex + ' ("' + track.name
      + '") has no clips to transcribe.',
    );
  }

  const assetsById = new Map(media.map((asset) => [asset.id, asset]));
  const targets: TimelineTranscriptionTarget[] = [];
  for (const clip of onTrack) {
    // Non-media clips (title/shape/…) carry no speech and are not targets;
    // an audio/video clip whose asset vanished is a broken reference the
    // caller must hear about, not a clip silently dropped from the scope.
    if (clip.type !== 'audio' && clip.type !== 'video') continue;
    const asset = assetsById.get(clip.assetId);
    if (!asset) {
      throw new Error(
        'Clip ' + clip.id + ' on timeline audio track ' + timelineTrackIndex
        + ' ("' + track.name + '") references missing asset ' + clip.assetId
        + ', so the track cannot be transcribed.',
      );
    }
    if (!isTranscribable(clip, asset)) continue;
    targets.push({ clip, asset });
  }
  if (targets.length === 0) {
    const kinds = [...new Set(onTrack.map((clip) => clip.type))].join(', ');
    throw new Error(
      'Timeline audio track ' + timelineTrackIndex + ' ("' + track.name
      + '") has no transcribable audio (clip types: ' + kinds + ').',
    );
  }

  return { track, trackIndex: timelineTrackIndex, targets };
}
