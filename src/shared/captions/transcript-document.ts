/**
 * Read-only grouped transcript document for the Index browser (upstream
 * PR #504), derived from a live TranscriptSession (#146/#147).
 *
 * Upstream's primary Transcript-mode source is its cached
 * dominant-speech-track transcript document: per target clip,
 * CaptionTranscriptMapper.phrases with no word/character caps and an
 * always-true fits check, so CaptionBuilder returns one phrase per
 * provider transcription segment (EditorViewModel+Captions
 * makeTimelineTranscriptDocument; CaptionTranscriptMapper +
 * CaptionBuilder.split short-circuit on fits). The Windows session
 * retains no provider segments — the local engine discards them by
 * construction (whisper -ml 1 word lines, a synthetic whole-asset
 * segment) and the cloud path's segments are dropped when the session
 * is remembered — so provider-segment phrases cannot be re-derived
 * from session words.
 *
 * Instead of inventing a grouping, this module applies upstream's own
 * word-derived grouping: segmentRows in ToolExecutor+Transcription
 * (the get_transcript granularity=segments rows). It flushes a run
 * before a word that starts more than one second after the previous
 * word ends (gap > fps frames), on a clip change (segmentRows runs
 * per clip group upstream, and the browser document groups per target
 * clip), or at 48 words, and after a word ending in . ! or ?. The one
 * upstream rule dropped is the speaker-change flush: SessionWord
 * carries no speaker. Row ids keep upstream's browser shape
 * "<clipId>:<per-clip phrase index>:<startFrame>".
 *
 * The live path persists nothing: the document is recomputed from the live
 * in-memory session on each request (the executor caches the grouped
 * rows per session object), and a session that no longer describes the
 * current sources yields no rows with the reason named, mirroring
 * upstream cachedTimelineTranscript returning nil when the timeline
 * moved under a cached result. The session read is the editor
 * executor's own: sessions remembered by other executor instances
 * (in-app agent, MCP) stay invisible here, the same per-executor
 * locality remove_words gating already has, so this panel falls back
 * to captions rather than risking foreign rows. When this executor holds no live session it instead serves the per-asset transcript cache (main/ai/transcript-cache.ts, upstream cachedTimelineTranscript): complete-coverage dominant-track selection over cached source words re-mapped through current clips.
 */

import {
  hasSameWordMapping,
  type SessionWord,
  type TranscriptSession,
  type TranscriptTargetSnapshot,
} from './transcript-session';

/** One browsable phrase row, upstream TimelineTranscriptRow shape. */
export interface TranscriptDocumentRow {
  id: string;
  /** The speech clip this phrase was mapped through (may select on jump). */
  clipId: string;
  text: string;
  startFrame: number;
  endFrame: number;
}

export type TranscriptDocumentReason =
  | 'no-session'
  | 'stale-document'
  | 'stale-timeline'
  | 'stale-mapping'
  | 'empty';

/** The read-only document handed over IPC. Empty rows always name why. */
export interface TranscriptDocumentResult {
  rows: TranscriptDocumentRow[];
  fps: number;
  /** Stable id of the session scope track, or null for an automatic scope. */
  trackId: string | null;
  reason: TranscriptDocumentReason | null;
  /** Timeline the session was remembered on (null = main timeline). */
  timelineId: string | null;
  /**
   * Main's project updatedAt in the same synchronous read that produced
   * the rows. The renderer mirrors edits to main behind a debounce and
   * does not sync its active timeline path, so it only adopts rows whose
   * stamps match the snapshot it asked for; anything else is a lagged
   * mirror answer and must not be shown against the current view.
   */
  projectUpdatedAt: string;
}

/** Upstream segmentRows run cap. */
export const TRANSCRIPT_PHRASE_MAX_WORDS = 48;

/**
 * Group session words into phrase rows with upstream segmentRows rules
 * (see module header). Words are consumed in session order; a clip
 * change always flushes, so phrases never span two speech clips.
 */
export function groupSessionWordsIntoPhrases(
  words: readonly SessionWord[],
  fps: number,
): TranscriptDocumentRow[] {
  const rows: TranscriptDocumentRow[] = [];
  const phraseIndexByClipId = new Map<string, number>();
  let run: SessionWord[] = [];

  const flush = (): void => {
    const first = run[0];
    const last = run[run.length - 1];
    if (!first || !last) return;
    const phraseIndex = phraseIndexByClipId.get(first.clipId) ?? 0;
    phraseIndexByClipId.set(first.clipId, phraseIndex + 1);
    rows.push({
      id: `${first.clipId}:${phraseIndex}:${first.startFrame}`,
      clipId: first.clipId,
      text: run.map((word) => word.text).join(' '),
      startFrame: first.startFrame,
      endFrame: last.endFrame,
    });
    run = [];
  };

  for (const word of words) {
    if (word.text.trim().length === 0) continue;
    const last = run[run.length - 1];
    if (
      last !== undefined
      && (word.clipId !== last.clipId
        || (fps > 0 && word.startFrame - last.endFrame > fps)
        || run.length >= TRANSCRIPT_PHRASE_MAX_WORDS)
    ) {
      flush();
    }
    run.push(word);
    if (word.text.endsWith('.') || word.text.endsWith('!') || word.text.endsWith('?')) {
      flush();
    }
  }
  flush();

  return rows.sort(
    (a, b) => (a.startFrame - b.startFrame) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * Why a remembered session no longer describes the current sources, or
 * null when its word mapping is still usable. Document epoch first (a
 * switch makes the session foreign even before geometry is compared),
 * then timeline identity, then the per-clip snapshot fingerprint the
 * session itself gates remove_words on.
 */
export function staleReasonForTranscriptSession(
  session: Pick<TranscriptSession, 'documentEpoch' | 'timelineId' | 'fps' | 'targets'>,
  current: {
    documentEpoch: number;
    timelineId: string | null;
    fps: number;
    targets: readonly TranscriptTargetSnapshot[];
  },
): Exclude<TranscriptDocumentReason, 'no-session' | 'empty'> | null {
  if (session.documentEpoch !== current.documentEpoch) return 'stale-document';
  if (session.timelineId !== current.timelineId) return 'stale-timeline';
  if (!hasSameWordMapping(session, current)) return 'stale-mapping';
  return null;
}
