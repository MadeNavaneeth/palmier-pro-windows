/**
 * TranscriptIndexBrowser - the Transcript mode of the timeline Index
 * (upstream PR #504's TranscriptBrowser, inside IndexTab).
 *
 * Upstream rows come from a timeline transcript document: primarily the
 * cached transcription of the dominant speech track grouped into phrases,
 * with caption groups as the fallback when no audio transcript is cached
 * (TranscriptBrowserNavigation.captionFallbacks: text clips grouped by
 * track and captionGroupId, sorted by (startFrame, id)). A row is the
 * clip's text over [startFrame, endFrame); clicking it selects the clip
 * (plus linked partners, dismissing gap/marker selection) and seeks to its
 * start, the playhead's row reads in the accent color, and a jump button
 * scrolls the current row into view.
 *
 * The primary document now also reaches this panel: a read-only IPC
 * seam (editor:get-transcript-document) returns phrase rows grouped in
 * main from the live TranscriptSession words (#146/#147), and upstream
 * precedence applies — the dominant-speech document is the automatic
 * source, caption documents are the fallback the switcher selects.
 * The session retains no provider
 * segments, so the grouping applies upstream's own word-derived
 * segmentRows rules instead (shared/captions/transcript-document.ts);
 * the document is served from the live session or, with no live
 * session, from the per-asset transcript cache (main/ai/transcript-cache.ts),
 * and is empty again when the session's sources drift.
 * What the renderer already
 * owns is the placed captions themselves: every caption surface here lands
 * title clips (the planner output via applyCaptionCues, SRT/VTT import),
 * and the rest of the app already treats title clips as the caption layer
 * (the .vtt/.srt sidecars serialize them, the export captions toggle keys
 * off them). Generated caption batches each land on one fresh track
 * (addTitleClipsOnNewTrack) AND carry one shared captionGroupId minted
 * for the batch (upstream CaptionSpecBuilder: one UUID per generation or
 * subtitle import, stamped on every clip), so documents are grouped per
 * (track, captionGroupId) like upstream's captionFallbacks, visible
 * tracks first and groups in first-seen clip order. Clips with no group
 * id (manual titles, projects saved before batches recorded one) keep
 * the earlier per-track document as the legacy fallback segment on
 * their track. Manually
 * added titles on a track therefore appear too - the same all-title-clips
 * contract the sidecar export already uses, since nothing in the saved
 * project distinguishes a caption title from a manual one. A dominant
 * row's clipId is the speech clip its phrase was mapped through, so
 * jumping selects that clip when it is still on the timeline and seeks
 * only when it is not.
 *
 * Rows show the row number, the start timecode, the "1.5s" duration label
 * and the cue text: upstream's shape plus the number, with the end of the
 * range in the row title. With no document at all there is nothing to
 * browse, so the mode keeps the empty state from #149 and, since
 * upstream PR #557, offers Transcribe there: the automatic speech track
 * (earliest automatic transcription target on an audio track, the same
 * resolvers #147/#154 use) runs the executor's transcript-only timeline
 * transcribe, which remembers the session without placing captions, and
 * the existing dominant-document load then browses it. Upstream reuses
 * the Caption panel's Source controls for this; Windows adds no picker
 * here, so choosing a library asset stays a Captions-tab action. The
 * Captions tab remains reachable from the empty state for placed
 * captions. The executor reads main's own timeline scope (the renderer
 * does not sync its open nested timeline), so the action is offered on
 * the main timeline only, matching the document adoption stamps below.
 *
 * Keyboard mirrors the Markers mode: ArrowUp/ArrowDown/Home/End move
 * between row buttons, Enter (the native button activation) seeks, Escape
 * on the list clears the clip selection, and Escape in the search field
 * clears the query.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Loader2, Search, Subtitles } from 'lucide-react';
import type { Clip, MediaAsset, Timeline } from '../../../shared/types/project';
import { useTimelineStore } from '../../store/timeline';
import { frameToTimecode } from '../../../shared/utils/time';
import { resolveAutomaticTranscriptionTargets } from '../../../shared/captions/transcript-session';
import { useTranslation } from '../../lib/localization';
import {
  beginTranscription,
  endTranscription,
  getTranscriptionRunRevision,
  useTranscriptionRunRevision,
  useTranscriptionRunning,
} from '../../lib/transcription-busy';
import { flushPendingEditorSync } from '../../hooks/useEditorSync';

/** One browsable caption row: a caption clip's text and timeline range. */
export interface TranscriptIndexRow {
  id: string;
  clipId: string;
  text: string;
  startFrame: number;
  endFrame: number;
}

/** The rows of one caption track (upstream's per-caption-group document). */
export interface TranscriptIndexDocument {
  trackId: string;
  trackName: string;
  rows: TranscriptIndexRow[];
  /**
   * The caption group this document browses (upstream
   * sourceCaptionGroupId), or undefined for the dominant-speech document
   * and for the legacy ungrouped per-track fallback.
   */
  captionGroupId?: string;
  /**
   * Unique switcher key for this document. Built documents always carry
   * one, in a disjoint namespace per document kind (see
   * legacyTrackSourceKey / captionGroupSourceKey), because one track can
   * hold several groups, one group can be split across tracks by later
   * edits, and stored track ids are arbitrary strings a hand-edited
   * project could craft to equal another document's key. Documents
   * constructed without one (the dominant-speech document, test
   * fixtures) fall back to trackId in transcriptDocumentSourceKey.
   */
  sourceKey?: string;
  /**
   * Switcher label when the track's name alone would repeat across its
   * documents (several groups and/or the legacy segment on one track):
   * the track name plus the segment's 1-based position on that track.
   * Absent when the track yields a single document, where the track
   * name already identifies the source. trackName stays the pure track
   * name either way.
   */
  sourceLabel?: string;
}

/** The switcher key identifying one document (legacy docs key on trackId). */
export function transcriptDocumentSourceKey(document: TranscriptIndexDocument): string {
  return document.sourceKey ?? document.trackId;
}

/**
 * Switcher key for a legacy ungrouped per-track document. The 'track:'
 * namespace plus the length prefix keep it disjoint from grouped keys
 * and from the dominant key whatever punctuation the stored track id
 * carries: a track literally named 'caption:1:t:2' keys as
 * 'track:13:caption:1:t:2', never as a grouped document's key.
 */
export function legacyTrackSourceKey(trackId: string): string {
  return 'track:' + trackId.length + ':' + trackId;
}

/**
 * Switcher key for one (track, captionGroupId) document, with EACH
 * component length-prefixed so the tuple encodes unambiguously without
 * relying on separator positions: track 't:1' + group '2' keys as
 * 'caption:3:t:11:2', track 't' + group '1:2' as 'caption:1:t3:1:2'.
 */
export function captionGroupSourceKey(trackId: string, groupId: string): string {
  return 'caption:' + trackId.length + ':' + trackId + groupId.length + ':' + groupId;
}

/** Source key for the dominant-speech document (upstream sourceTrackId nil). */
export const DOMINANT_TRANSCRIPT_SOURCE_KEY = '__transcript__';

/**
 * Narrow the IPC transcript document to an index document, or null when
 * it carries no usable rows (no session, a stale session, or an empty
 * transcript — main names the reason; the panel just falls back).
 */
export function transcriptIndexDocumentFromResult(result: unknown): TranscriptIndexDocument | null {
  if (typeof result !== 'object' || result === null) return null;
  const rows = (result as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return null;
  const valid: TranscriptIndexRow[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const candidate = row as Record<string, unknown>;
    const { id, clipId, text, startFrame, endFrame } = candidate;
    if (typeof id !== 'string' || id.length === 0) continue;
    if (typeof clipId !== 'string' || clipId.length === 0) continue;
    if (typeof text !== 'string' || text.trim().length === 0) continue;
    if (!Number.isFinite(startFrame) || !Number.isFinite(endFrame)) continue;
    if (!(Number(endFrame) > Number(startFrame))) continue;
    valid.push({ id, clipId, text, startFrame: Number(startFrame), endFrame: Number(endFrame) });
  }
  if (valid.length === 0) return null;
  return { trackId: DOMINANT_TRANSCRIPT_SOURCE_KEY, trackName: 'Transcript', rows: valid };
}

/**
 * Upstream IndexTab precedence (displayedTranscript, .automatic): the
 * dominant-speech document first, then the first caption document. An
 * explicit selection key picks its document when it still exists.
 */
export function pickTranscriptSourceDocument(
  dominant: TranscriptIndexDocument | null,
  captions: readonly TranscriptIndexDocument[],
  selectedKey: string | null,
): TranscriptIndexDocument | undefined {
  const usableDominant = dominant !== null && dominant.rows.length > 0 ? dominant : null;
  if (selectedKey === DOMINANT_TRANSCRIPT_SOURCE_KEY) return usableDominant ?? captions[0];
  if (selectedKey !== null) {
    // Grouped documents match on their composite source key; a bare
    // captionGroupId (upstream's .captions(groupId) selection) and a bare
    // trackId (a selection made before groups existed) still match, in
    // that order, so a stale key degrades to the same document it named.
    return captions.find((entry) => transcriptDocumentSourceKey(entry) === selectedKey)
      ?? captions.find((entry) => entry.captionGroupId !== undefined && entry.captionGroupId === selectedKey)
      ?? captions.find((entry) => entry.trackId === selectedKey)
      ?? usableDominant
      ?? captions[0];
  }
  return usableDominant ?? captions[0];
}

export interface DominantDocumentExpectation {
  projectUpdatedAt: string;
  timelineId: string | null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Load the dominant document bound to one renderer snapshot. Main's
 * mirror trails renderer edits by the sync debounce, and main does not
 * know the renderer's active timeline, so a result is adopted only
 * when its projectUpdatedAt and timelineId stamps match the snapshot
 * the load started from; a lagged answer is retried until the mirror
 * catches up (bounded), then the panel falls back. A snapshot that
 * moved mid-load (isStale) abandons the load instead of adopting rows
 * for the previous view.
 */
export async function loadDominantTranscriptDocument(
  load: () => Promise<unknown>,
  expected: DominantDocumentExpectation,
  isStale: () => boolean,
  options: { maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<TranscriptIndexDocument | null> {
  const maxAttempts = options.maxAttempts ?? 12;
  const retryDelayMs = options.retryDelayMs ?? 75;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (isStale()) return null;
    let result: unknown;
    try {
      result = await load();
    } catch {
      return null;
    }
    if (isStale()) return null;
    const stamps = (typeof result === 'object' && result !== null ? result : {}) as {
      projectUpdatedAt?: unknown;
      timelineId?: unknown;
    };
    if (stamps.projectUpdatedAt === expected.projectUpdatedAt
      && stamps.timelineId === expected.timelineId) {
      return transcriptIndexDocumentFromResult(result);
    }
    if (attempt + 1 < maxAttempts) await sleep(retryDelayMs);
  }
  return null;
}

function compareRows(a: TranscriptIndexRow, b: TranscriptIndexRow): number {
  return a.startFrame - b.startFrame || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Group a timeline's title clips into caption documents, visible tracks
 * first (upstream's captionFallbacks ordering). Within a track, clips
 * split into one document per captionGroupId in first-seen clip order
 * (upstream collects distinct group ids in track clip order), rows in
 * canonical (startFrame, id) order with blank-text clips dropped.
 * Ungrouped clips (manual titles, pre-group projects) form the track's
 * legacy fallback segment at their first-seen position, keeping the
 * per-track document those projects always had; a hostile non-string or
 * empty group id reads as ungrouped, matching the load narrowing.
 */
export function buildTranscriptDocuments(timeline: Pick<Timeline, 'tracks' | 'clips'>): TranscriptIndexDocument[] {
  const orderedTracks = [
    ...timeline.tracks.filter((track) => track.visible),
    ...timeline.tracks.filter((track) => !track.visible),
  ];
  const documents: TranscriptIndexDocument[] = [];
  for (const track of orderedTracks) {
    const trackClips = timeline.clips.filter((clip): clip is Clip & { text: string } =>
      clip.trackId === track.id && clip.type === 'title' && (clip.text?.trim().length ?? 0) > 0);
    // Segments in first-seen order: a caption group id, or null for the
    // legacy ungrouped segment.
    const segmentIds: Array<string | null> = [];
    for (const clip of trackClips) {
      const groupId = typeof clip.captionGroupId === 'string' && clip.captionGroupId.length > 0
        ? clip.captionGroupId
        : null;
      if (!segmentIds.includes(groupId)) segmentIds.push(groupId);
    }
    for (const [segmentIndex, groupId] of segmentIds.entries()) {
      const rows = trackClips
        .filter((clip) => {
          const clipGroupId = typeof clip.captionGroupId === 'string' && clip.captionGroupId.length > 0
            ? clip.captionGroupId
            : null;
          return clipGroupId === groupId;
        })
        .map((clip) => ({
          id: clip.id,
          clipId: clip.id,
          // Cue text carries planner line breaks; a browser row reads as one
          // flowing line, so runs of whitespace collapse to single spaces.
          text: clip.text.replace(/\s+/g, ' ').trim(),
          startFrame: clip.startFrame,
          endFrame: clip.startFrame + clip.durationFrames,
        }))
        .filter((row) => row.text.length > 0)
        .sort(compareRows);
      if (rows.length > 0) {
        const sourceLabel = segmentIds.length > 1
          ? `${track.name} captions ${segmentIndex + 1}`
          : undefined;
        documents.push(groupId === null
          ? {
            trackId: track.id,
            trackName: track.name,
            rows,
            sourceKey: legacyTrackSourceKey(track.id),
            sourceLabel,
          }
          : {
            trackId: track.id,
            trackName: track.name,
            rows,
            captionGroupId: groupId,
            sourceKey: captionGroupSourceKey(track.id, groupId),
            sourceLabel,
          });
      }
    }
  }
  return documents;
}

/** The rows matching a search query (trimmed, case-insensitive substring). */
export function filterTranscriptRows(rows: readonly TranscriptIndexRow[], query: string): TranscriptIndexRow[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...rows];
  return rows.filter((row) => row.text.toLowerCase().includes(needle));
}

/**
 * Upstream's duration label: one decimal second ("1.5s"), or null when the
 * row has no positive duration at a usable fps.
 */
export function transcriptDurationLabel(durationFrames: number, fps: number): string | null {
  if (!(durationFrames > 0) || !(fps > 0)) return null;
  const seconds = durationFrames / fps;
  if (!Number.isFinite(seconds)) return null;
  return `${seconds.toFixed(1)}s`;
}

/**
 * The row under the playhead, upstream TranscriptBrowserTimelineIndex
 * semantics: half-open [startFrame, endFrame) ranges, and when the latest
 * starting row has ended, the longest-ending earlier row that still covers
 * the frame (overlapping cues) wins.
 */
export function currentTranscriptRow(
  rows: readonly TranscriptIndexRow[],
  frame: number,
): TranscriptIndexRow | null {
  let latest: TranscriptIndexRow | null = null;
  for (const row of rows) {
    if (row.startFrame <= frame) latest = row;
  }
  if (latest === null) return null;
  if (frame < latest.endFrame) return latest;
  let fallback: TranscriptIndexRow | null = null;
  for (const row of rows) {
    if (row === latest) break;
    if (fallback === null || row.endFrame >= fallback.endFrame) fallback = row;
  }
  return fallback !== null && frame < fallback.endFrame ? fallback : null;
}

/**
 * Select a row's clip and seek the playhead to its start. When the
 * row's clip is no longer on the timeline (a dominant-speech phrase
 * whose source clip was deleted after the session was remembered),
 * seek only instead of selecting nothing.
 */
export function jumpToTranscriptRow(
  row: TranscriptIndexRow,
  selectClip: (clipId: string) => void,
  clearMarkerSelection: () => void,
  setPlayhead: (frame: number) => void,
  clipExists: (clipId: string) => boolean = () => true,
): void {
  if (clipExists(row.clipId)) selectClip(row.clipId);
  clearMarkerSelection();
  setPlayhead(row.startFrame);
}

/**
 * The timeline track index the Index Transcribe action transcribes, or
 * null when this timeline offers no such track. Upstream #557 detects
 * the dominant speech track and reuses the Caption panel's Source
 * controls; the Windows dominant document is the remembered session's
 * scope track (#154), so the automatic choice reuses the resolvers that
 * scope is built from: automatic transcription targets (#147), earliest
 * first, restricted to audio tracks because the transcript-only
 * timeline transcribe scopes to one audio track (a video clip with
 * linked audio is already excluded by the automatic resolver in favour
 * of its linked audio side). Speech that lives only on a video track
 * returns null here: the Captions tab transcribes that asset instead,
 * with placement, rather than this mode inventing a video-track scope.
 */
// Flush the armed renderer-to-main mirror push, then resolve the Transcribe
// track index (PR #185). Main resolves the index against its own mirrored
// timeline, which trails renderer edits by the 300 ms sync debounce: a clip
// moved between audio tracks with Transcribe clicked inside that window
// would dispatch the new index against the pre-move timeline and refuse on
// the displayed track. Flushing first makes main hold the displayed
// timeline; resolving after the flush also revalidates against any edit
// that landed while the flush was in flight.
/** Refusal shown when the document changed while the mirror flush waited. */
export const INDEX_TRANSCRIBE_DOCUMENT_CHANGED_MESSAGE =
  'The project changed while syncing. Please try transcribing again.';

export async function flushAndResolveIndexTranscribeTrack(args: {
  flush: () => Promise<void>;
  resolveTrackIndex: () => number | null;
  /**
   * True when the document the request was made against is no longer the
   * open one (controller replaced or its history cleared) at resolve time.
   * Ordinary edits in the same document keep the post-flush resolution.
   */
  isDocumentChanged?: () => boolean;
}): Promise<number | null> {
  await args.flush();
  if (args.isDocumentChanged?.()) {
    throw new Error(INDEX_TRANSCRIBE_DOCUMENT_CHANGED_MESSAGE);
  }
  return args.resolveTrackIndex();
}

// Load the dominant document, then load again for any newer completion
// revision a shared run published while the load was in flight (PR #185).
// The remount case: Transcribe starts, the user switches Index mode away
// (unmounting this panel) and back before the run settles. The new instance
// loads before the transcript exists and gets no document; when the run
// settles, the shared revision advances. The effect subscription normally
// re-runs the load for that revision, but a settle landing in any gap
// (for example between first render and subscription) must not be lost:
// comparing the revision this load started from against the latest at
// completion and reloading for a newer one closes it at the load seam.
export async function loadDominantForRevision(args: {
  load: () => Promise<unknown>;
  expected: DominantDocumentExpectation;
  isStale: () => boolean;
  revisionAtLoad: number;
  currentRevision: () => number;
}): Promise<TranscriptIndexDocument | null> {
  let seenRevision = args.revisionAtLoad;
  for (;;) {
    const document = await loadDominantTranscriptDocument(args.load, args.expected, args.isStale);
    const latestRevision = args.currentRevision();
    if (document !== null || args.isStale() || latestRevision <= seenRevision) {
      return document;
    }
    seenRevision = latestRevision;
  }
}

export function pickIndexTranscribeTrackIndex(
  timeline: Pick<Timeline, 'tracks' | 'clips'>,
  media: readonly MediaAsset[],
): number | null {
  const targets = resolveAutomaticTranscriptionTargets(timeline.clips, media);
  for (const target of targets) {
    const trackIndex = timeline.tracks.findIndex((track) => track.id === target.clip.trackId);
    if (trackIndex >= 0 && timeline.tracks[trackIndex]!.type === 'audio') {
      return trackIndex;
    }
  }
  return null;
}

/** Outcome of one Index Transcribe run (see runIndexTranscribe). */
export type IndexTranscribeResult =
  | { ok: true; words: number }
  | { ok: false; reason: 'busy' | 'no-track' | 'failed'; message: string };

/**
 * Run the default Index Transcribe over the editor executor seam: the
 * same editor:execute channel the in-app agent uses, so the remembered
 * TranscriptSession lands on the very executor that serves
 * editor:get-transcript-document. transcriptOnly places no captions.
 */
export function executeIndexTranscribe(trackIndex: number): Promise<unknown> {
  const execute = typeof window !== 'undefined' ? window.palmier?.editor?.execute : undefined;
  if (typeof execute !== 'function') {
    return Promise.reject(new Error('Transcription is not available here.'));
  }
  return execute('transcribe_audio', {
    timelineTrackIndex: trackIndex,
    transcriptOnly: true,
  }) as Promise<unknown>;
}

/**
 * One Index Transcribe run, narrowed for the panel: a run already in
 * flight (this panel's or the Captions tab's, via the shared busy flag)
 * and a timeline with no automatic audio track are refusals here, never
 * a second engine run; the executor's own refusal or failure surfaces
 * verbatim, as the Captions tab shows engine errors. A successful run
 * reports its mapped word count so the panel can say when no speech was
 * found on the timeline: the receipt's transcriptWords rows are the
 * words mapped through the clips, while its words total counts whole
 * source assets (a clip trimmed past its only speech reports source
 * words but maps none).
 */
export async function runIndexTranscribe(args: {
  trackIndex: number | null;
  running: boolean;
  transcribe: (trackIndex: number) => Promise<unknown>;
}): Promise<IndexTranscribeResult> {
  if (args.running) {
    return { ok: false, reason: 'busy', message: 'A transcription is already running.' };
  }
  if (args.trackIndex === null) {
    return {
      ok: false,
      reason: 'no-track',
      message: 'No speech on an audio track to transcribe here.',
    };
  }
  let result: unknown;
  try {
    result = await args.transcribe(args.trackIndex);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: 'failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const record = (typeof result === 'object' && result !== null ? result : {}) as {
    success?: unknown;
    error?: unknown;
    data?: { words?: unknown; transcriptWords?: unknown };
  };
  if (record.success !== true) {
    return {
      ok: false,
      reason: 'failed',
      message: typeof record.error === 'string' && record.error.length > 0
        ? record.error
        : 'Transcription failed.',
    };
  }
  if (Array.isArray(record.data?.transcriptWords)) {
    return { ok: true, words: record.data.transcriptWords.length };
  }
  const words = record.data?.words;
  return { ok: true, words: typeof words === 'number' && Number.isFinite(words) ? words : 0 };
}

/**
 * Clamped row movement for ArrowUp/ArrowDown/Home/End, the same no-wrap
 * rule as the Markers mode and the command palette.
 */
export function nextTranscriptRowIndex(current: number, key: string, count: number): number {
  if (count <= 0) return 0;
  switch (key) {
    case 'ArrowDown':
      return Math.min(current + 1, count - 1);
    case 'ArrowUp':
      return Math.max(current - 1, 0);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return current;
  }
}

export function TranscriptIndexBrowser({
  onOpenCaptions,
  dominantDocument: dominantDocumentProp,
  transcribeTrack: transcribeTrackProp,
}: {
  /** Switch the panel to the Captions tab (generation lives there). */
  onOpenCaptions?: () => void;
  /**
   * Run the transcript-only timeline transcribe for the Index empty
   * state, by timeline track index. Defaults to the editor executor
   * seam (executeIndexTranscribe); tests inject a fake.
   */
  transcribeTrack?: (trackIndex: number) => Promise<unknown>;
  /**
   * The dominant-speech document to browse first (upstream precedence).
   * When omitted the panel fetches it through the read-only
   * editor:get-transcript-document seam; passing null pins the
   * caption-only fallback, which is how tests render it statically.
   */
  dominantDocument?: TranscriptIndexDocument | null;
}) {
  const t = useTranslation();
  const timeline = useTimelineStore((s) => s.getScopeTimeline());
  const fps = useTimelineStore((s) => s.getProjectFps());
  const playhead = useTimelineStore((s) => s.getScopeTimeline().playheadFrame);
  const selectClip = useTimelineStore((s) => s.selectClip);
  const clearMarkerSelection = useTimelineStore((s) => s.clearMarkerSelection);
  const deselectAll = useTimelineStore((s) => s.deselectAll);
  const setPlayhead = useTimelineStore((s) => s.setPlayhead);
  const selectedClipIds = useTimelineStore((s) => s.selectedClipIds);
  const media = useTimelineStore((s) => s.project.media) ?? [];

  const [query, setQuery] = useState('');
  const [sourceKey, setSourceKey] = useState<string | null>(null);
  const [fetchedDominant, setFetchedDominant] = useState<TranscriptIndexDocument | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // In-Index Transcribe (#557): this panel's own run state plus the
  // window-wide flag the Captions tab also publishes, so either tab's
  // run disables this button. Settling any run advances the shared
  // completion revision below, which reloads the dominant document (a
  // transcript-only transcribe places no clips, so projectUpdatedAt
  // does not move on its own).
  const [transcribeRunning, setTranscribeRunning] = useState(false);
  const [transcribeNotice, setTranscribeNotice] = useState<string | null>(null);
  const sharedTranscribeRunning = useTranscriptionRunning();
  // Completion revision of the shared busy flag: a transcript-only run
  // moves no project stamp, so this panel reloads its document when a
  // run settles - including one started before this instance mounted
  // (the Index mode was switched away and back mid-run).
  const runRevision = useTranscriptionRunRevision();
  const mountedRef = useRef(true);
  useEffect(() => {
    // Setup restores the flag: development StrictMode replays effects
    // (cleanup, then setup) without remounting.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const transcribeTrackIndex = useMemo(
    () => pickIndexTranscribeTrackIndex(timeline, media),
    [timeline, media],
  );

  // Refetch the dominant document on mount and whenever the project
  // or the active timeline changes under it (a placing transcribe lands
  // captions and bumps updatedAt; opening a nested timeline changes the
  // scope without one). Playhead moves do not bump updatedAt, so
  // playback never spams the seam. Rows are cleared on every snapshot
  // change and only re-adopted from a result stamped with that exact
  // snapshot, because main's mirror trails renderer edits and main does
  // not know this window's active timeline.
  const projectUpdatedAt = useTimelineStore((s) => s.project.updatedAt);
  const activeTimelineId = useTimelineStore((s) => s.activeTimelineId);
  // Main's executor reads its own timeline scope; the renderer's open
  // nested timeline is never synced there, so a nested track index
  // could resolve against the main timeline instead. Offer the action
  // on the main timeline only (the dominant-document adoption stamps
  // already reject a main-timeline session in a nested view).
  const indexTranscribeTrackIndex = activeTimelineId === null ? transcribeTrackIndex : null;
  useEffect(() => {
    if (dominantDocumentProp !== undefined) return;
    setFetchedDominant(null);
    let cancelled = false;
    const load = window.palmier?.editor?.getTranscriptDocument;
    if (typeof load !== 'function') return;
    const expected = { projectUpdatedAt, timelineId: activeTimelineId };
    const isStale = () => {
      if (cancelled) return true;
      const state = useTimelineStore.getState();
      return state.project.updatedAt !== expected.projectUpdatedAt
        || state.activeTimelineId !== expected.timelineId;
    };
    void loadDominantForRevision({
      load,
      expected,
      isStale,
      revisionAtLoad: runRevision,
      currentRevision: getTranscriptionRunRevision,
    }).then((document) => {
      if (!isStale()) setFetchedDominant(document);
    });
    return () => {
      cancelled = true;
    };
  }, [dominantDocumentProp, projectUpdatedAt, activeTimelineId, runRevision]);

  const dominantDocument = dominantDocumentProp !== undefined ? dominantDocumentProp : fetchedDominant;
  const documents = useMemo(
    () => buildTranscriptDocuments(timeline),
    [timeline],
  );
  const sourceDocument = pickTranscriptSourceDocument(dominantDocument, documents, sourceKey);
  const sources = useMemo(() => {
    const usable = dominantDocument !== null && dominantDocument.rows.length > 0
      ? [dominantDocument]
      : [];
    return [...usable, ...documents];
  }, [dominantDocument, documents]);
  const rows = useMemo(
    () => (sourceDocument ? filterTranscriptRows(sourceDocument.rows, query) : []),
    [sourceDocument, query],
  );
  const currentRow = sourceDocument ? currentTranscriptRow(sourceDocument.rows, playhead) : null;
  const rowNumbers = useMemo(() => {
    const numbers = new Map<string, number>();
    sourceDocument?.rows.forEach((row, index) => numbers.set(row.id, index + 1));
    return numbers;
  }, [sourceDocument]);

  const jump = (row: TranscriptIndexRow) =>
    jumpToTranscriptRow(
      row,
      selectClip,
      clearMarkerSelection,
      setPlayhead,
      (clipId) => timeline.clips.some((clip) => clip.id === clipId),
    );

  const jumpToPlayheadRow = () => {
    if (!currentRow) return;
    // Upstream clears the search so the current row is visible, then
    // scrolls it to the middle of the list.
    setQuery('');
    requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-transcript-jump="${CSS.escape(currentRow.id)}"]`)
        ?.scrollIntoView({ block: 'center' });
    });
  };

  // Arrow keys move between rows; they do nothing while typing in the
  // search field, whose own handler owns Escape. Escape on the list clears
  // the clip selection, as it does for markers in the Markers mode.
  const handleListKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select')) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      deselectAll();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return;
    }
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-transcript-jump]') ?? [])];
    if (buttons.length === 0) return;
    const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const current = activeIndex < 0 ? 0 : activeIndex;
    const next = nextTranscriptRowIndex(current, event.key, buttons.length);
    event.preventDefault();
    // The global shortcut listener does not check defaultPrevented, so a
    // handled movement key must not also dispatch timeline navigation.
    event.stopPropagation();
    buttons[next]?.focus();
    buttons[next]?.scrollIntoView({ block: 'nearest' });
  };

  // In-Index Transcribe (#557): transcript-only, so no clips are placed
  // and nothing in the project changes; the executor remembers the
  // session (gated on the revision and document epoch it captured, so a
  // timeline or document switch mid-run refuses instead of serving
  // foreign rows) and the refresh below reloads its document. The run
  // publishes to the shared busy flag, so the Captions tab's Generate
  // button disables while it runs, and its runs disable this button.
  // The executor path emits no
  // progress events today, so the busy label and spinner are the whole
  // progress signal, as on the Captions tab's cloud runs.
  const runTranscribeForIndex = async () => {
    if (transcribeRunning || sharedTranscribeRunning) return;
    setTranscribeRunning(true);
    setTranscribeNotice(null);
    beginTranscription();
    try {
      // Main resolves the track index against its mirrored timeline, which
      // trails renderer edits by the sync debounce: flush the armed mirror
      // push first, then re-resolve the index from the live store so a clip
      // moved between audio tracks in the last 300 ms is transcribed from
      // the track the user sees (PR #185).
      let trackIndex: number | null;
      // Bind this request to the document it was made against: if another
      // project opens while the flush waits, the flush syncs the new
      // document and resolving its track would transcribe a project the
      // user never asked about. Ordinary edits in this document do not
      // change the controller or its history epoch, so they still resolve
      // against the post-flush timeline below.
      const requestController = useTimelineStore.getState().controller;
      const requestEpoch = requestController.getHistoryEpoch();
      try {
        trackIndex = await flushAndResolveIndexTranscribeTrack({
          flush: flushPendingEditorSync,
          isDocumentChanged: () => {
            const state = useTimelineStore.getState();
            return state.controller !== requestController
              || state.controller.getHistoryEpoch() !== requestEpoch;
          },
          resolveTrackIndex: () => {
            const state = useTimelineStore.getState();
            if (state.activeTimelineId !== null) return null;
            return pickIndexTranscribeTrackIndex(
              state.getScopeTimeline(),
              state.project.media ?? [],
            );
          },
        });
      } catch (error) {
        // Main refused the mirror flush: dispatching would resolve the track
        // index against the pre-edit timeline. Stop here and say so; the
        // snapshot stays eligible for a later flush once sync recovers. A
        // document switch gets its own refusal: this click never asked to
        // transcribe the newly opened project.
        if (mountedRef.current) {
          setTranscribeNotice(
            error instanceof Error && error.message === INDEX_TRANSCRIBE_DOCUMENT_CHANGED_MESSAGE
              ? INDEX_TRANSCRIBE_DOCUMENT_CHANGED_MESSAGE
              : t('Could not sync the latest timeline edits. Please try transcribing again.'),
          );
        }
        return;
      }
      const outcome = await runIndexTranscribe({
        trackIndex,
        running: false,
        transcribe: transcribeTrackProp ?? executeIndexTranscribe,
      });
      if (!mountedRef.current) return;
      if (outcome.ok) {
        if (outcome.words === 0) {
          setTranscribeNotice(t('Transcription finished, but no speech was detected on that track.'));
        }
        // No refresh call here: the finally below settles the shared
        // run, whose completion revision reloads the document.
      } else {
        setTranscribeNotice(outcome.message);
      }
    } finally {
      endTranscription();
      if (mountedRef.current) setTranscribeRunning(false);
    }
  };

  if (!sourceDocument) {
    const transcribeDisabled = indexTranscribeTrackIndex === null
      || transcribeRunning
      || sharedTranscribeRunning;
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <Subtitles size={18} className="text-text-muted" />
        <p className="text-xs font-medium text-text-secondary">{t('No transcript to browse yet')}</p>
        <p className="max-w-56 text-xs text-text-muted">
          {activeTimelineId !== null
            ? t('Open the main timeline to transcribe its speech here.')
            : indexTranscribeTrackIndex !== null
              ? t('Transcribe the speech on this timeline to browse it here. No captions will be added.')
              : t('There is no speech on an audio track to transcribe here. Generate captions in the Captions tab, then browse them here.')}
        </p>
        <button
          type="button"
          onClick={() => void runTranscribeForIndex()}
          disabled={transcribeDisabled}
          data-index-transcribe
          className="mt-1 flex items-center gap-1.5 rounded bg-accent px-2.5 py-1 text-xs font-medium text-surface-0 hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          {(transcribeRunning || sharedTranscribeRunning) && (
            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
          )}
          {transcribeRunning ? t('Transcribing…') : t('Transcribe')}
        </button>
        {transcribeNotice && (
          <p
            role="status"
            className="max-w-56 rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-left text-[10px] text-red-400"
          >
            {transcribeNotice}
          </p>
        )}
        {onOpenCaptions && (
          <button
            type="button"
            onClick={onOpenCaptions}
            className="text-xs font-medium text-text-secondary hover:text-text-primary"
          >
            {t('Open Captions')}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-1.5 border-b border-white/10 px-2 py-1.5">
        <div className="flex flex-1 items-center gap-1 rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1">
          <Search size={12} className="shrink-0 text-text-muted" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query.length > 0) {
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={t('Search transcript')}
            className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-muted"
            aria-label={t('Search transcript')}
          />
        </div>
        {sources.length > 1 && (
          <select
            value={transcriptDocumentSourceKey(sourceDocument)}
            onChange={(event) => setSourceKey(event.target.value)}
            className="max-w-28 rounded-sm border border-white/10 bg-surface-0 px-1 py-1 text-xs text-text-primary outline-none"
            aria-label={t('Transcript source')}
            title={t('Transcript source')}
          >
            {sources.map((entry) => (
              <option key={transcriptDocumentSourceKey(entry)} value={transcriptDocumentSourceKey(entry)}>
                {entry.sourceLabel ?? entry.trackName ?? 'Transcript'}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={jumpToPlayheadRow}
          disabled={currentRow === null}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:bg-white/10 disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent"
          title={t('Jump to Playhead')}
          aria-label={t('Jump to Playhead')}
        >
          <Crosshair size={13} />
        </button>
      </div>
      <p aria-live="polite" className="sr-only">
        {rows.length === 1
          ? t('1 transcript row shown')
          : t('{count} transcript rows shown', { count: rows.length })}
      </p>

      {rows.length === 0 ? (
        <p className="p-4 text-center text-xs text-text-muted">
          {query.trim().length > 0
            ? t('No matches for "{query}".', { query: query.trim() })
            : t('No transcript rows match this source.')}
        </p>
      ) : (
        <ul
          ref={listRef}
          aria-label={t('Transcript')}
          tabIndex={-1}
          onKeyDown={handleListKeyDown}
          className="flex-1 overflow-auto outline-none"
        >
          {rows.map((row) => {
            const isCurrent = currentRow !== null && row.id === currentRow.id;
            const isSelected = selectedClipIds.has(row.clipId);
            const startTimecode = frameToTimecode(row.startFrame, fps);
            const endTimecode = frameToTimecode(row.endFrame, fps);
            const durationLabel = transcriptDurationLabel(row.endFrame - row.startFrame, fps);
            return (
              <li
                key={row.id}
                data-transcript-row={row.id}
                data-current={isCurrent}
                data-selected={isSelected}
                className={`border-b border-white/[0.06] transition ${isCurrent ? 'bg-accent/15' : isSelected ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'}`}
              >
                <button
                  type="button"
                  data-transcript-jump={row.id}
                  onClick={() => jump(row)}
                  aria-current={isCurrent ? 'true' : undefined}
                  title={`${startTimecode} – ${endTimecode}`}
                  className="flex w-full items-baseline gap-2 px-2 py-1.5 text-left"
                >
                  <span className="w-6 shrink-0 text-right font-mono text-[10px] text-text-muted">
                    {rowNumbers.get(row.id) ?? ''}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] font-medium text-text-muted">
                    {startTimecode}
                  </span>
                  <span className="w-8 shrink-0 font-mono text-[10px] text-text-muted">
                    {durationLabel ?? ''}
                  </span>
                  <span
                    className={`min-w-0 flex-1 text-xs ${isCurrent ? 'font-medium text-accent' : 'text-text-primary'}`}
                  >
                    {row.text}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}