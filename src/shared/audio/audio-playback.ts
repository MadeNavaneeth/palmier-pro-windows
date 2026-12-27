/**
 * Which audio sources should be audible at a given playhead — the pure core
 * of preview audio playback (R2/R5 groundwork).
 *
 * A clip contributes when it is an audio clip, unmuted, on an audible
 * (non-muted) track, its source file is online, and the playhead sits inside
 * its span. The returned offset is the position IN THE SOURCE FILE the
 * element should be at, in seconds.
 */

import type { Clip, Frame, MediaAsset } from '../types/project';
import { effectiveSpeed, sourceSecondsForTimelineFrame } from '../media/source-time';
import { clampPan } from './pan';
import { resolveClipVolumeLinear } from './volume-keyframes';
import { eqOf, type ClipEq } from './eq';
import { compressorOf, type CompressorConfig } from './compressor';
import { noiseReductionOf } from './denoise';

export interface AudioPlanInput {
  clips: readonly Clip[];
  tracks: readonly { id: string; visible: boolean; soloed?: boolean }[];
  assets: readonly Pick<MediaAsset, 'id' | 'path'>[];
  /** Asset paths known to be missing on disk. */
  offlinePaths?: ReadonlySet<string>;
  playbackRate: number;
  playhead: Frame;
  fps: number;
}

export interface AudioPlaybackEntry {
  /** Rendered clip occurrence, not asset identity: compound expansion keeps
   * leaf IDs but namespaces track IDs by each carrier instance. */
  voiceId: string;
  /** Source path used to load an element, not to identify an audible voice. */
  path: string;
  /** Where in the source the element's currentTime belongs, seconds. */
  sourceTimeSec: number;
  /** Source playback speed for the currently supported unit forward transport. */
  sourcePlaybackRate: number;
  /**
   * Linear gain. [0,1] from the static field; a positive-dB volumeDb
   * keyframe can resolve above 1 (#535/#539-#541) — callers must apply
   * gain > 1 through a Web Audio gain stage, not `HTMLMediaElement.volume`,
   * which throws outside [0,1].
   */
  volume: number;
  /** Stereo balance, -1 left … +1 right (R5). */
  pan: number;
  /** Three-band EQ (upstream #158); null when every band is neutral. */
  eq: ClipEq | null;
  /** Compressor/limiter (upstream #158); null when ratio 1 (off). */
  compressor: CompressorConfig | null;
  /** Noise reduction percent (upstream #165); null when off. */
  noiseReduction: number | null;
}

/**
 * Windows currently plays audio only during normal forward transport.
 * Other transport rates remain silent until their playback is supported.
 */
export function computeAudioPlan(input: AudioPlanInput): AudioPlaybackEntry[] {
  if (input.playbackRate !== 1) return [];

  const anySoloed = input.tracks.some((t) => t.soloed);
  const trackById = new Map(input.tracks.map((t) => [t.id, t]));
  const assetPathById = new Map(input.assets.map((a) => [a.id, a.path]));
  const offline = input.offlinePaths;
  const entries: AudioPlaybackEntry[] = [];

  for (const clip of input.clips) {
    if (clip.type !== 'audio' || clip.muted) continue;
    const track = trackById.get(clip.trackId);
    if (!track || track.visible === false) continue;
    // Solo filter: when any track is soloed, only soloed tracks play.
    if (anySoloed && !track.soloed) continue;

    const end = clip.startFrame + clip.durationFrames;
    if (input.playhead < clip.startFrame || input.playhead >= end) continue;

    const path = assetPathById.get(clip.assetId);
    if (!path) continue;
    if (offline?.has(path)) continue;

    // Audio fades are on the clip's timeline clock, not its source trim or
    // playback speed. Apply both linear ramps after volume automation, as
    // export's serial afade filters do. For ordinary non-overlapping fades
    // this is the same envelope as the visual fade math; warned legacy
    // overlaps multiply here to match the Windows audio export.
    const localFrame = input.playhead - clip.startFrame;
    const fadeIn = clip.fadeInFrames ?? 0;
    const fadeOut = clip.fadeOutFrames ?? 0;
    const headGain = fadeIn > 0 ? Math.min(1, localFrame / fadeIn) : 1;
    const tailStart = Math.max(0, clip.durationFrames - fadeOut);
    const tailGain = fadeOut > 0 ? Math.max(0, 1 - Math.max(0, localFrame - tailStart) / fadeOut) : 1;

    entries.push({
      voiceId: JSON.stringify([clip.trackId, clip.id]),
      path,
      sourceTimeSec: sourceSecondsForTimelineFrame(clip, input.playhead, input.fps),
      sourcePlaybackRate: effectiveSpeed(clip.speed),
      // An active volumeDb track (#535/#539-#541) is authoritative over the
      // static linear field. A positive-dB boost keyframe resolves above 1 —
      // deliberately not re-clamped here; the consumer (audio-preview.ts)
      // applies gain > 1 through a Web Audio GainNode rather than the
      // [0,1]-only HTMLMediaElement.volume.
      volume: resolveClipVolumeLinear(clip, input.playhead) * headGain * tailGain,
      pan: clampPan(clip.pan ?? 0),
      eq: eqOf(clip),
      compressor: compressorOf(clip),
      noiseReduction: noiseReductionOf(clip),
    });
  }
  return entries;
}
