/**
 * TranscriptSession + word-cut planning (upstream PR #429, remove_words half).
 *
 * Upstream's `get_transcript` remembers a `TranscriptSession` — provider,
 * scope, timeline id, fps, and a per-target snapshot of only the clip fields
 * word-to-frame mapping depends on (`TranscriptTargetSnapshot`: clip id,
 * media ref, start, duration, trim start, speed) — so a later index-based
 * `remove_words` can refuse when the sources drifted instead of cutting the
 * wrong speech. Text-match removal instead recomputes against the current
 * sources. This port has no `get_transcript` tool; its timeline transcript
 * is `transcribe_audio` with `timelineTrackIndex` (#146), so the session is
 * created there, on that path only (upstream likewise creates it only in
 * `get_transcript`, never on the asset-scoped path, whose words carry no
 * timeline-clip mapping).
 *
 * Word timings are stored with the session even though upstream re-derives
 * them (its per-URL transcript cache makes that cheap; this port now
 * persists the same per-asset source words to its own transcript cache
 * for the Index, but the stored timings are what make the receipt's
 * indices — `transcriptWords` — refer to exactly what a later index-based
 * removal cuts). Text-match recompute re-maps the stored per-asset source
 * words through the CURRENT clip windows; an asset the session never
 * transcribed is transcribed fresh by the executor (the upstream cache-miss
 * case).
 */

import type { Clip, Frame, MediaAsset } from '../types/project';
import { clipTrimSeconds, effectiveSpeed, timelineFrameForSourceSeconds } from '../media/source-time';
import { mergeRippleRanges, type RippleRange } from '../editor/ripple';
import { isValidWordTiming } from './planner';

/** One transcribed word in SOURCE seconds, as the engine reported it. */
export interface SourceWord {
  word: string;
  startSec: number;
  endSec: number;
}

/** The clip fields word-to-frame mapping depends on (upstream TranscriptTargetSnapshot). */
export interface TranscriptTargetSnapshot {
  clipId: string;
  assetId: string;
  /**
   * The asset's source path at snapshot time. A relink swaps the file behind
   * the same asset id without touching clip geometry, so the path is part of
   * the fingerprint: remembered timings from the old file must not cut the
   * new one.
   */
  assetPath: string;
  startFrame: Frame;
  durationFrames: Frame;
  inPoint: Frame;
  outPoint: Frame;
  speed: number;
}

export function snapshotTarget(clip: Clip, asset: Pick<MediaAsset, 'path'>): TranscriptTargetSnapshot {
  return {
    clipId: clip.id,
    assetId: clip.assetId,
    assetPath: asset.path,
    startFrame: clip.startFrame,
    durationFrames: clip.durationFrames,
    inPoint: clip.inPoint,
    outPoint: clip.outPoint,
    speed: effectiveSpeed(clip.speed),
  };
}

export function sameTargetSnapshot(
  a: readonly TranscriptTargetSnapshot[],
  b: readonly TranscriptTargetSnapshot[],
): boolean {
  return a.length === b.length && a.every((target, i) => {
    const other = b[i]!;
    return target.clipId === other.clipId
      && target.assetId === other.assetId
      && target.assetPath === other.assetPath
      && target.startFrame === other.startFrame
      && target.durationFrames === other.durationFrames
      && target.inPoint === other.inPoint
      && target.outPoint === other.outPoint
      && target.speed === other.speed;
  });
}

/**
 * Where a remembered transcript came from. This port only ever remembers a
 * single timeline track (the `timelineTrackIndex` transcribe scope,
 * resolved to its stable track id, exactly upstream's stored scope);
 * `automatic` exists for the fresh session `remove_words` builds when
 * there is no remembered one (upstream's fallback).
 */
export type TranscriptSessionScope =
  | { kind: 'track'; trackId: string }
  | { kind: 'automatic' };

/** One word of the remembered transcript, in timeline frames. */
export interface SessionWord {
  index: number;
  clipId: string;
  trackId: string;
  assetId: string;
  text: string;
  startFrame: Frame;
  endFrame: Frame;
  sourceStartSec: number;
  sourceEndSec: number;
}

export interface TranscriptSession {
  /**
   * The owning session's document epoch at transcribe time (see
   * sessionDocumentEpochOf): drawn by every main-initiated document switch,
   * whichever executor performed it. A session remembered before a switch
   * belongs to the previous document even when another executor (the
   * cached HTTP MCP executor) is the one asked to use it later.
   */
  documentEpoch: number;
  /** Active timeline identity at transcribe time (null = main timeline). */
  timelineId: string | null;
  fps: number;
  /** Resolved transcription provider/engine kind ('local' | 'custom' | 'cloud'). */
  provider: string;
  /**
   * The model the remembered transcript was resolved with, when the engine
   * has one (local model id, or the cloud/custom model as requested). A
   * later cache-miss transcription reuses it instead of re-resolving the
   * configured default, which may not even be downloaded.
   */
  model?: string;
  language?: string;
  scope: TranscriptSessionScope;
  targets: TranscriptTargetSnapshot[];
  words: SessionWord[];
  /** Per-asset source words, for text-match recompute over current clips. */
  sourceWordsByAssetId: Map<string, SourceWord[]>;
  /** Per-asset source path those words were transcribed from (relink guard). */
  sourcePathsByAssetId: Map<string, string>;
}

/**
 * Whether the remembered mapping still describes the current sources:
 * same timeline, same fps, same per-clip start/duration/trim/speed snapshot.
 * Unrelated clip properties (volume, opacity, …) do not stale it.
 */
export function hasSameWordMapping(
  session: Pick<TranscriptSession, 'timelineId' | 'fps' | 'targets'>,
  current: { timelineId: string | null; fps: number; targets: readonly TranscriptTargetSnapshot[] },
): boolean {
  return session.timelineId === current.timelineId
    && session.fps === current.fps
    && sameTargetSnapshot(session.targets, current.targets);
}

function isTranscribableTarget(clip: Clip, asset: MediaAsset | undefined): asset is MediaAsset {
  if (!asset) return false;
  if (clip.type !== 'audio' && clip.type !== 'video') return false;
  return asset.type === 'audio' || asset.type === 'video';
}

/** Transcribable clips on one track, in the timeline scope's order. */
export function resolveTrackTranscriptionTargets(
  clips: readonly Clip[],
  media: readonly MediaAsset[],
  trackId: string,
): Array<{ clip: Clip; asset: MediaAsset }> {
  const assetsById = new Map(media.map((asset) => [asset.id, asset]));
  return clips
    .filter((clip) => clip.trackId === trackId)
    .sort((a, b) => (a.startFrame - b.startFrame) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((clip) => {
      const asset = assetsById.get(clip.assetId);
      return isTranscribableTarget(clip, asset) ? [{ clip, asset }] : [];
    });
}

/**
 * Upstream's automatic transcription targets (captionTargets with no ids),
 * minus the multicam master-mic rule — this port has no multicam domain, so
 * the moot remainder of parity row L94: every transcribable audio clip and
 * every video clip with no linked audio side, in timeline order. A video
 * clip whose link group has an audio clip is excluded; the linked audio
 * side is the target (and the ripple still cuts the video partner).
 */
export function resolveAutomaticTranscriptionTargets(
  clips: readonly Clip[],
  media: readonly MediaAsset[],
): Array<{ clip: Clip; asset: MediaAsset }> {
  const assetsById = new Map(media.map((asset) => [asset.id, asset]));
  const linkGroupsWithAudio = new Set(
    clips.filter((clip) => clip.type === 'audio' && clip.linkGroupId).map((clip) => clip.linkGroupId!),
  );
  return clips
    .filter((clip) => {
      if (!isTranscribableTarget(clip, assetsById.get(clip.assetId))) return false;
      // A video asset with no audio stream (the import probe records
      // audioCodec only when one exists — the same signal linked-audio
      // placement trusts) cannot be transcribed; sending it to the engine
      // would fail the whole automatic pass. Upstream's caption targets
      // make the same hasAudio exclusion.
      const asset = assetsById.get(clip.assetId)!;
      if (asset.type === 'video' && !asset.audioCodec) return false;
      if (clip.type === 'video' && clip.linkGroupId && linkGroupsWithAudio.has(clip.linkGroupId)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (a.startFrame - b.startFrame) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((clip) => ({ clip, asset: assetsById.get(clip.assetId)! }));
}

/**
 * Map one asset's source words through one clip's trim/speed window — the
 * same mapping the timeline-track caption placement uses (#146): words
 * overlapping the played window are kept, in source seconds, and their
 * timeline frames come from the shared source-time model, clamped into the
 * clip's played range. Words are returned in (startFrame, endFrame) order,
 * upstream's per-clip row order.
 */
export function mapSourceWordsToClip(
  clip: Clip,
  sourceWords: readonly SourceWord[],
  fps: number,
): Array<Omit<SessionWord, 'index' | 'clipId' | 'trackId' | 'assetId'>> {
  const window = clipTrimSeconds(clip, fps);
  const clipStart = clip.startFrame;
  const clipEnd = clip.startFrame + clip.durationFrames;
  return sourceWords
    .filter((word) => isValidWordTiming(word) && word.endSec > window.start && word.startSec < window.end)
    .map((word) => ({
      text: word.word,
      startFrame: Math.max(clipStart, timelineFrameForSourceSeconds(clip, word.startSec, fps)),
      endFrame: Math.min(clipEnd, timelineFrameForSourceSeconds(clip, word.endSec, fps)),
      sourceStartSec: word.startSec,
      sourceEndSec: word.endSec,
    }))
    .sort((a, b) => (a.startFrame - b.startFrame) || (a.endFrame - b.endFrame));
}

/**
 * Build the global, 0-based word list for a set of targets whose source
 * words are known per asset — indices in target (timeline) order, the same
 * numbering the `transcriptWords` receipt rows carry.
 */
export function buildSessionWords(
  targets: readonly { clip: Clip; asset: MediaAsset }[],
  sourceWordsByAssetId: ReadonlyMap<string, readonly SourceWord[]>,
  fps: number,
): SessionWord[] {
  const words: SessionWord[] = [];
  for (const { clip, asset } of targets) {
    const sourceWords = sourceWordsByAssetId.get(asset.id);
    if (!sourceWords) continue;
    for (const mapped of mapSourceWordsToClip(clip, sourceWords, fps)) {
      // Session indices are for cutting: a word that rounds to an empty
      // frame span at this fps (a sub-frame blip) has nothing to remove,
      // so it gets no index instead of a selectable row the planner drops.
      if (mapped.endFrame <= mapped.startFrame) continue;
      words.push({
        index: words.length,
        clipId: clip.id,
        trackId: clip.trackId,
        assetId: asset.id,
        ...mapped,
      });
    }
  }
  return words;
}

/** Upstream `parseWordSpans`: integers and [start, end] pairs. */
export function parseWordSpans(raw: readonly (number | readonly [number, number])[]): Array<[number, number]> {
  return raw.map((element, i) => {
    if (typeof element === 'number') return [element, element] as [number, number];
    if (Array.isArray(element) && element.length === 2) return [element[0]!, element[1]!] as [number, number];
    throw new Error(`words[${i}]: expected an integer index or an [start, end] pair.`);
  });
}

/** Upstream `normalizedWordMatch`: trim whitespace+punctuation, lowercase. */
export function normalizedWordMatch(text: string): string {
  // Scan inward from both ends (linear): a trimming regex retries at every
  // character of a long interior punctuation run before a trailing token.
  const chars = [...text];
  const isTrimChar = (c: string) => /[\s\p{P}]/u.test(c);
  let start = 0;
  let end = chars.length;
  while (start < end && isTrimChar(chars[start]!)) start += 1;
  while (end > start && isTrimChar(chars[end - 1]!)) end -= 1;
  return chars.slice(start, end).join('').toLowerCase();
}

/** Upstream `parseWordMatches`: normalized exact-match tokens. */
export function parseWordMatches(raw: readonly string[]): Set<string> {
  const matches = new Set<string>();
  raw.forEach((text, i) => {
    const normalized = normalizedWordMatch(text);
    if (!normalized) throw new Error(`matches[${i}]: expected a non-empty word.`);
    matches.add(normalized);
  });
  return matches;
}

/** Upstream `CutAggressiveness`: pause kept around a cut, in milliseconds. */
export const CUT_AGGRESSIVENESS_KEPT_GAP_MS = {
  tight: 60,
  balanced: 150,
  loose: 320,
} as const;
export type CutAggressiveness = keyof typeof CUT_AGGRESSIVENESS_KEPT_GAP_MS;

export function msToFrames(ms: number, fps: number): number {
  return Math.round((ms / 1000) * fps);
}

export interface WordCutWord {
  startFrame: Frame;
  endFrame: Frame;
  selected: boolean;
}

/**
 * Upstream `WordCutPlanner.cutRanges`: for each run of selected words, cut
 * from the surrounding pause — keeping up to half the kept gap on each side
 * of the run so survivors are not double-spaced — instead of exactly the
 * word frames. Zero-length words never take part.
 */
export function wordCutRanges(
  words: readonly WordCutWord[],
  clipStart: number,
  clipEnd: number,
  keepGapFrames: number,
): RippleRange[] {
  const kept = words.filter((word) => word.endFrame > word.startFrame);
  if (!(clipEnd > clipStart) || kept.length === 0) return [];
  const half = Math.max(0, Math.floor(keepGapFrames / 2));
  const ranges: RippleRange[] = [];
  let k = 0;
  // Pause expansion is bounded by the latest preceding SPEECH end, not
  // just the previous row's end: start-sorted rows can overlap, and the
  // previous row may end before an earlier unselected word does. The
  // prefix maximum is maintained incrementally as k advances (single
  // pass — rescanning all preceding rows per run is quadratic on
  // alternating selections).
  let precedingMaxEnd = clipStart;
  while (k < kept.length) {
    if (!kept[k]!.selected) {
      precedingMaxEnd = Math.max(precedingMaxEnd, kept[k]!.endFrame);
      k += 1;
      continue;
    }
    let l = k;
    while (l + 1 < kept.length && kept[l + 1]!.selected) l += 1;
    const left = precedingMaxEnd;
    const right = l + 1 < kept.length ? kept[l + 1]!.startFrame : clipEnd;
    const runStart = kept[k]!.startFrame;
    // The run's end is its MAXIMUM end frame: a selected word that starts
    // early but ends late must be fully inside the cut.
    let runEnd = kept[k]!.endFrame;
    for (let j = k + 1; j <= l; j += 1) runEnd = Math.max(runEnd, kept[j]!.endFrame);
    const keepBefore = Math.min(Math.max(0, runStart - left), half);
    const keepAfter = Math.min(Math.max(0, right - runEnd), half);
    const start = Math.max(clipStart, Math.min(left + keepBefore, runStart));
    const end = Math.min(clipEnd, Math.max(runEnd, right - keepAfter));
    if (end > start) ranges.push({ start, end });
    for (let j = k; j <= l; j += 1) precedingMaxEnd = Math.max(precedingMaxEnd, kept[j]!.endFrame);
    k = l + 1;
  }
  return mergeRippleRanges(ranges);
}
