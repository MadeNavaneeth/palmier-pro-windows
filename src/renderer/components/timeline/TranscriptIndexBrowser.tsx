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
 * Windows adaptation, by data evidence: there is no renderer transcript
 * document and no captionGroupId on Clip. The main-process TranscriptSession
 * words (#146/#147) live in the executor and reach only agent receipts, so
 * they cannot feed this panel without new IPC. What the renderer already
 * owns is the placed captions themselves: every caption surface here lands
 * title clips (the planner output via applyCaptionCues, SRT/VTT import),
 * and the rest of the app already treats title clips as the caption layer
 * (the .vtt/.srt sidecars serialize them, the export captions toggle keys
 * off them). Generated caption batches each land on one fresh track
 * (addTitleClipsOnNewTrack), so the track is the batch boundary the
 * caption group id plays upstream: one document per track holding title
 * clips, visible tracks first like upstream's fallback ordering. Manually
 * added titles on a track therefore appear too - the same all-title-clips
 * contract the sidecar export already uses, since nothing in the saved
 * project distinguishes a caption title from a manual one.
 *
 * Rows show the row number, the start timecode, the "1.5s" duration label
 * and the cue text: upstream's shape plus the number, with the end of the
 * range in the row title. With no title clips on the timeline there is
 * nothing to browse, so the mode keeps the honest empty state from #149
 * and routes to the Captions tab.
 *
 * Keyboard mirrors the Markers mode: ArrowUp/ArrowDown/Home/End move
 * between row buttons, Enter (the native button activation) seeks, Escape
 * on the list clears the clip selection, and Escape in the search field
 * clears the query.
 */

import React, { useMemo, useRef, useState } from 'react';
import { Crosshair, Search, Subtitles } from 'lucide-react';
import type { Clip, Timeline } from '../../../shared/types/project';
import { useTimelineStore } from '../../store/timeline';
import { frameToTimecode } from '../../../shared/utils/time';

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
}

function compareRows(a: TranscriptIndexRow, b: TranscriptIndexRow): number {
  return a.startFrame - b.startFrame || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Group a timeline's title clips into one document per track, visible
 * tracks first (upstream's captionFallbacks ordering), rows in canonical
 * (startFrame, id) order with blank-text clips dropped.
 */
export function buildTranscriptDocuments(timeline: Pick<Timeline, 'tracks' | 'clips'>): TranscriptIndexDocument[] {
  const orderedTracks = [
    ...timeline.tracks.filter((track) => track.visible),
    ...timeline.tracks.filter((track) => !track.visible),
  ];
  const documents: TranscriptIndexDocument[] = [];
  for (const track of orderedTracks) {
    const rows = timeline.clips
      .filter((clip): clip is Clip & { text: string } =>
        clip.trackId === track.id && clip.type === 'title' && (clip.text?.trim().length ?? 0) > 0)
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
      documents.push({ trackId: track.id, trackName: track.name, rows });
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

/** Select a row's caption clip and seek the playhead to its start. */
export function jumpToTranscriptRow(
  row: TranscriptIndexRow,
  selectClip: (clipId: string) => void,
  clearMarkerSelection: () => void,
  setPlayhead: (frame: number) => void,
): void {
  selectClip(row.clipId);
  clearMarkerSelection();
  setPlayhead(row.startFrame);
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
}: {
  /** Switch the panel to the Captions tab (generation lives there). */
  onOpenCaptions?: () => void;
}) {
  const timeline = useTimelineStore((s) => s.getScopeTimeline());
  const fps = useTimelineStore((s) => s.getProjectFps());
  const playhead = useTimelineStore((s) => s.getScopeTimeline().playheadFrame);
  const selectClip = useTimelineStore((s) => s.selectClip);
  const clearMarkerSelection = useTimelineStore((s) => s.clearMarkerSelection);
  const deselectAll = useTimelineStore((s) => s.deselectAll);
  const setPlayhead = useTimelineStore((s) => s.setPlayhead);
  const selectedClipIds = useTimelineStore((s) => s.selectedClipIds);

  const [query, setQuery] = useState('');
  const [sourceTrackId, setSourceTrackId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const documents = useMemo(
    () => buildTranscriptDocuments(timeline),
    [timeline],
  );
  const sourceDocument = documents.find((entry) => entry.trackId === sourceTrackId) ?? documents[0];
  const rows = useMemo(
    () => (sourceDocument ? filterTranscriptRows(sourceDocument.rows, query) : []),
    [sourceDocument, query],
  );
  const currentRow = sourceDocument ? currentTranscriptRow(sourceDocument.rows, playhead) : null;
  const rowNumbers = useMemo(() => {
    const numbers = new Map<string, number>();
    sourceDocument?.rows.forEach((row, index) => numbers.set(row.clipId, index + 1));
    return numbers;
  }, [sourceDocument]);

  const jump = (row: TranscriptIndexRow) =>
    jumpToTranscriptRow(row, selectClip, clearMarkerSelection, setPlayhead);

  const jumpToPlayheadRow = () => {
    if (!currentRow) return;
    // Upstream clears the search so the current row is visible, then
    // scrolls it to the middle of the list.
    setQuery('');
    requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-transcript-jump="${CSS.escape(currentRow.clipId)}"]`)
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

  if (!sourceDocument) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <Subtitles size={18} className="text-text-muted" />
        <p className="text-xs font-medium text-text-secondary">No transcript to browse yet</p>
        <p className="max-w-56 text-xs text-text-muted">
          Generate captions in the Captions tab, then browse them here.
        </p>
        {onOpenCaptions && (
          <button
            type="button"
            onClick={onOpenCaptions}
            className="mt-1 rounded bg-accent px-2.5 py-1 text-xs font-medium text-surface-0 hover:bg-accent-hover"
          >
            Open Captions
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
            placeholder="Search transcript"
            className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-muted"
            aria-label="Search transcript"
          />
        </div>
        {documents.length > 1 && (
          <select
            value={sourceDocument.trackId}
            onChange={(event) => setSourceTrackId(event.target.value)}
            className="max-w-28 rounded-sm border border-white/10 bg-surface-0 px-1 py-1 text-xs text-text-primary outline-none"
            aria-label="Transcript source"
            title="Transcript source"
          >
            {documents.map((entry) => (
              <option key={entry.trackId} value={entry.trackId}>
                {entry.trackName || 'Transcript'}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={jumpToPlayheadRow}
          disabled={currentRow === null}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:bg-white/10 disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent"
          title="Jump to Playhead"
          aria-label="Jump to Playhead"
        >
          <Crosshair size={13} />
        </button>
      </div>
      <p aria-live="polite" className="sr-only">
        {rows.length} {rows.length === 1 ? 'transcript row shown' : 'transcript rows shown'}
      </p>

      {rows.length === 0 ? (
        <p className="p-4 text-center text-xs text-text-muted">
          {query.trim().length > 0 ? `No matches for "${query.trim()}".` : 'No transcript rows match this source.'}
        </p>
      ) : (
        <ul
          ref={listRef}
          aria-label="Transcript"
          tabIndex={-1}
          onKeyDown={handleListKeyDown}
          className="flex-1 overflow-auto outline-none"
        >
          {rows.map((row) => {
            const isCurrent = currentRow !== null && row.clipId === currentRow.clipId;
            const isSelected = selectedClipIds.has(row.clipId);
            const startTimecode = frameToTimecode(row.startFrame, fps);
            const endTimecode = frameToTimecode(row.endFrame, fps);
            const durationLabel = transcriptDurationLabel(row.endFrame - row.startFrame, fps);
            return (
              <li
                key={row.clipId}
                data-transcript-row={row.clipId}
                data-current={isCurrent}
                data-selected={isSelected}
                className={`border-b border-white/[0.06] transition ${isCurrent ? 'bg-accent/15' : isSelected ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]'}`}
              >
                <button
                  type="button"
                  data-transcript-jump={row.clipId}
                  onClick={() => jump(row)}
                  aria-current={isCurrent ? 'true' : undefined}
                  title={`${startTimecode} – ${endTimecode}`}
                  className="flex w-full items-baseline gap-2 px-2 py-1.5 text-left"
                >
                  <span className="w-6 shrink-0 text-right font-mono text-[10px] text-text-muted">
                    {rowNumbers.get(row.clipId) ?? ''}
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