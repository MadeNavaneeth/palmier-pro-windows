/**
 * MarkerIndexBrowser - review list for timeline markers (upstream PR #552's
 * MarkerBrowser, inside the timeline Index).
 *
 * Sorted by start frame, filterable by search text (name + comment) and by
 * review status. Clicking a row selects the marker and seeks the playhead to
 * its start, matching upstream's `select(seek: true)` (which also dismisses
 * clip and gap selection through `selectMarker`).
 *
 * Each row carries upstream's inline review controls, edited through the same
 * single undoable marker update the ruler popover uses: color swatches, a
 * status dot menu (open / review / resolved), scrub-free time and duration
 * fields, an always-visible comment field, and delete. Name editing stays in
 * the ruler popover upstream; here a double-click on the name renames inline
 * so the browser remains a complete review surface without a second editor.
 * Timing fields commit on blur or Enter (no live preview while typing, the
 * same deliberate difference the popover documents).
 *
 * Rows show a composited thumbnail of the frame the marker sits on, fetched
 * from the preview compositor over IPC and cached per project revision in the
 * main process; the marker's color dot stands in until the pixels arrive.
 *
 * Keyboard: on the list, ArrowUp/ArrowDown/Home/End move between row jump
 * buttons (the sister MediaGrid and command palette pattern), Enter seeks,
 * and Escape clears the marker selection. Inside a field, Escape reverts the
 * field. Deleting a row returns focus to the row that takes its place.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Flag, Search, Trash2 } from 'lucide-react';
import { MARKER_DEFAULT_STATUS, type MarkerStatus, type TimelineMarker } from '../../../shared/editor/markers';
import { useTimelineStore } from '../../store/timeline';
import { frameToTimecode } from '../../../shared/utils/time';
import { thumbnailSize } from '../../../shared/media/thumbnail';
import { visibleTitleRasters } from '../../engine/title-raster-cache';
import { visibleShapeRasters } from '../../engine/shape-raster-cache';
import { parseMarkerDurationInput, parseMarkerFrameInput } from './marker-frame-input';
import { MARKER_COLOR_SWATCHES } from './MarkerEditorPopover';
import { useTranslation } from '../../lib/localization';

type MarkerPatch = {
  name?: string;
  startFrame?: number;
  durationFrames?: number;
  color?: string;
  comment?: string;
  status?: MarkerStatus;
};

/** Status dot colors: upstream's pending yellow, warning orange, success green. */
export const MARKER_STATUS_DOT_COLORS: Record<MarkerStatus, string> = {
  open: '#eab308',
  review: '#f97316',
  resolved: '#22c55e',
};

export const MARKER_STATUSES: MarkerStatus[] = ['open', 'review', 'resolved'];

/** The markers matching a search and status filter, in timeline order. */
export function filterMarkerIndex(
  markers: TimelineMarker[],
  query: string,
  status: MarkerStatus | null,
): TimelineMarker[] {
  const needle = query.trim().toLowerCase();
  return markers
    .filter((marker) => (status === null || marker.status === status)
      && (needle.length === 0
        || marker.name.toLowerCase().includes(needle)
        || marker.comment.toLowerCase().includes(needle)))
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Select a marker and seek the playhead to its start (upstream rows). */
export function jumpToMarker(
  marker: TimelineMarker,
  selectMarker: (markerId: string) => void,
  setPlayhead: (frame: number) => void,
): void {
  selectMarker(marker.id);
  setPlayhead(marker.startFrame);
}

/**
 * Clamped row movement for ArrowUp/ArrowDown/Home/End, matching the command
 * palette (no wrap-around). Returns the next row index, or the current one
 * when the key is not a movement key.
 */
export function nextMarkerRowIndex(current: number, key: string, count: number): number {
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

export type NameEditEnd = 'enter' | 'escape' | 'blur';

/**
 * Whether ending a name edit should move focus back to the marker's jump
 * button. Enter and Escape restore it; an ordinary blur (Tab, click) must
 * leave focus on whatever the user navigated to.
 */
export function nameEditRestoresFocus(end: NameEditEnd): boolean {
  return end !== 'blur';
}

export function MarkerIndexBrowser() {
  const t = useTranslation();
  // Select the stored array (a stable project reference), never
  // controller.getMarkers(): it maps to a new array of new objects on every
  // call, and zustand v5 hands the selector to useSyncExternalStore, whose
  // cached-snapshot requirement an unstable result violates - the Index tab
  // re-render-looped into React #185 on mount. The status default that
  // getMarkers() applies is applied to the memoized copies here instead.
  const storedMarkers = useTimelineStore((s) => s.project.timeline.markers);
  const markers = useMemo(
    () => (storedMarkers ?? []).map((marker) => ({
      ...marker,
      status: marker.status ?? MARKER_DEFAULT_STATUS,
    })),
    [storedMarkers],
  );
  const fps = useTimelineStore((s) => s.getProjectFps());
  const canvas = useTimelineStore((s) => s.project.settings);
  const selectMarker = useTimelineStore((s) => s.selectMarker);
  const setPlayhead = useTimelineStore((s) => s.setPlayhead);
  const deleteSelectedMarkers = useTimelineStore((s) => s.deleteSelectedMarkers);
  const updateMarker = useTimelineStore((s) => s.updateMarker);
  const clearMarkerSelection = useTimelineStore((s) => s.clearMarkerSelection);
  const selectedMarkerIds = useTimelineStore((s) => s.selectedMarkerIds);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<MarkerStatus | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const emptyStateRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(
    () => filterMarkerIndex(markers, query, statusFilter),
    [markers, query, statusFilter],
  );

  const jump = (marker: TimelineMarker) => jumpToMarker(marker, selectMarker, setPlayhead);

  const focusJumpButton = (markerId: string) => {
    listRef.current
      ?.querySelector<HTMLButtonElement>(`[data-marker-jump="${CSS.escape(markerId)}"]`)
      ?.focus();
  };

  const handleDelete = (marker: TimelineMarker) => {
    // Focus lands on the row that takes this one's place (or the last row),
    // so keyboard review after a delete does not drop to the page body.
    const index = filtered.findIndex((entry) => entry.id === marker.id);
    const successor = filtered[index + 1] ?? filtered[index - 1];
    selectMarker(marker.id);
    deleteSelectedMarkers();
    if (successor) {
      requestAnimationFrame(() => focusJumpButton(successor.id));
    } else {
      // Deleting the last matching row unmounts the list (and deleting the
      // last marker unmounts the toolbar too), so fall back to whichever
      // focusable surface remains mounted.
      requestAnimationFrame(() => {
        if (listRef.current) listRef.current.focus();
        else if (searchInputRef.current) searchInputRef.current.focus();
        else emptyStateRef.current?.focus();
      });
    }
  };

  // Arrow keys move between rows; they do nothing while typing in a field,
  // whose own handler owns Enter/Escape. Escape on the list background
  // clears the marker selection, as it does on the timeline.
  const handleListKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select')) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      clearMarkerSelection();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return;
    }
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-marker-jump]') ?? [])];
    if (buttons.length === 0) return;
    const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const current = activeIndex < 0 ? 0 : activeIndex;
    const next = nextMarkerRowIndex(current, event.key, buttons.length);
    event.preventDefault();
    // The global shortcut listener does not check defaultPrevented, so a
    // handled movement key must not also dispatch timeline navigation.
    event.stopPropagation();
    buttons[next]?.focus();
    buttons[next]?.scrollIntoView({ block: 'nearest' });
  };

  if (markers.length === 0) {
    return (
      <div
        ref={emptyStateRef}
        tabIndex={-1}
        className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center outline-none"
      >
        <Flag size={18} className="text-text-muted" />
        <p className="text-xs font-medium text-text-secondary">{t('No markers')}</p>
        <p className="text-xs text-text-muted">{t('Press M in the timeline to add a marker.')}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-1.5 border-b border-white/10 px-2 py-1.5">
        <div className="flex flex-1 items-center gap-1 rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1">
          <Search size={12} className="shrink-0 text-text-muted" />
          <input
            ref={searchInputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query.length > 0) {
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={t('Search markers')}
            className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-muted"
            aria-label={t('Search markers')}
          />
        </div>
        <select
          value={statusFilter ?? ''}
          onChange={(event) => setStatusFilter((event.target.value || null) as MarkerStatus | null)}
          className="rounded-sm border border-white/10 bg-surface-0 px-1 py-1 text-xs text-text-primary outline-none"
          aria-label={t('Status filter')}
        >
          <option value="">{t('All')}</option>
          <option value="open">{t('Open')}</option>
          <option value="review">{t('Review')}</option>
          <option value="resolved">{t('Resolved')}</option>
        </select>
      </div>
      <p aria-live="polite" className="sr-only">
        {filtered.length === 1
          ? t('1 marker shown')
          : t('{count} markers shown', { count: filtered.length })}
      </p>

      {filtered.length === 0 ? (
        <p className="p-4 text-center text-xs text-text-muted">
          {query.trim().length > 0
            ? t('No matches for "{query}".', { query: query.trim() })
            : t('No markers match this filter.')}
        </p>
      ) : (
        <ul
          ref={listRef}
          aria-label={t('Timeline markers')}
          tabIndex={-1}
          onKeyDown={handleListKeyDown}
          className="flex-1 overflow-auto outline-none"
        >
          {filtered.map((marker) => (
            <MarkerIndexRow
              key={marker.id}
              marker={marker}
              fps={fps}
              thumb={thumbnailSize(canvas.width, canvas.height, 36)}
              selected={selectedMarkerIds.has(marker.id)}
              onJump={jump}
              onSelect={selectMarker}
              onDelete={handleDelete}
              onUpdate={updateMarker}
              onRestoreFocus={() => focusJumpButton(marker.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

interface MarkerIndexRowProps {
  marker: TimelineMarker;
  fps: number;
  thumb: { width: number; height: number };
  selected: boolean;
  onJump: (marker: TimelineMarker) => void;
  onSelect: (markerId: string) => void;
  onDelete: (marker: TimelineMarker) => void;
  onUpdate: (markerId: string, patch: MarkerPatch) => boolean;
  onRestoreFocus: () => void;
}

function MarkerIndexRow({
  marker,
  fps,
  thumb,
  selected,
  onJump,
  onSelect,
  onDelete,
  onUpdate,
  onRestoreFocus,
}: MarkerIndexRowProps) {
  const t = useTranslation();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(marker.name);
  const nameCancelledRef = useRef(false);

  const [timeDraft, setTimeDraft] = useState(() => frameToTimecode(marker.startFrame, fps));
  const [timeFocused, setTimeFocused] = useState(false);
  // A field only commits text the user actually typed: the seconds display
  // for duration is lossy (31 frames reads as 1.0s), so re-parsing an
  // untouched draft on blur would silently rewrite the marker. Escape sets
  // the cancel ref synchronously so the blur it triggers cannot commit the
  // pre-cancel draft either.
  const timeDirtyRef = useRef(false);
  const timeCancelledRef = useRef(false);
  const [durationDraft, setDurationDraft] = useState(() =>
    marker.durationFrames === 0 ? '' : (marker.durationFrames / fps).toFixed(1));
  const [durationFocused, setDurationFocused] = useState(false);
  const durationDirtyRef = useRef(false);
  const durationCancelledRef = useRef(false);

  const [commentDraft, setCommentDraft] = useState(marker.comment);
  const [commentFocused, setCommentFocused] = useState(false);
  const commentBaselineRef = useRef(marker.comment);
  const commentCancelledRef = useRef(false);

  const [colorOpen, setColorOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const colorButtonRef = useRef<HTMLButtonElement>(null);
  const statusButtonRef = useRef<HTMLButtonElement>(null);

  // Keep unfocused fields in step with the stored marker (ripple moves,
  // undo, Agent edits) without overwriting a draft being typed.
  useEffect(() => {
    if (!timeFocused) setTimeDraft(frameToTimecode(marker.startFrame, fps));
  }, [marker.startFrame, fps, timeFocused]);
  useEffect(() => {
    if (!durationFocused) {
      setDurationDraft(marker.durationFrames === 0 ? '' : (marker.durationFrames / fps).toFixed(1));
    }
  }, [marker.durationFrames, fps, durationFocused]);
  useEffect(() => {
    if (!commentFocused) {
      setCommentDraft(marker.comment);
      commentBaselineRef.current = marker.comment;
    }
  }, [marker.comment, commentFocused]);

  const commitName = (end: 'enter' | 'blur') => {
    if (nameCancelledRef.current) {
      nameCancelledRef.current = false;
      setEditingName(false);
      return;
    }
    const trimmed = nameDraft.trim();
    setEditingName(false);
    if (trimmed.length === 0 || trimmed === marker.name) {
      setNameDraft(marker.name);
    } else {
      onUpdate(marker.id, { name: trimmed });
    }
    if (nameEditRestoresFocus(end)) requestAnimationFrame(onRestoreFocus);
  };

  const commitTime = () => {
    if (timeCancelledRef.current) {
      timeCancelledRef.current = false;
      timeDirtyRef.current = false;
      setTimeDraft(frameToTimecode(marker.startFrame, fps));
      return;
    }
    if (!timeDirtyRef.current) return;
    timeDirtyRef.current = false;
    const parsed = parseMarkerFrameInput(timeDraft, fps);
    if (parsed === null || parsed === marker.startFrame) {
      setTimeDraft(frameToTimecode(marker.startFrame, fps));
      return;
    }
    onUpdate(marker.id, { startFrame: parsed });
  };

  const commitDuration = () => {
    if (durationCancelledRef.current) {
      durationCancelledRef.current = false;
      durationDirtyRef.current = false;
      setDurationDraft(marker.durationFrames === 0 ? '' : (marker.durationFrames / fps).toFixed(1));
      return;
    }
    if (!durationDirtyRef.current) return;
    durationDirtyRef.current = false;
    const parsed = parseMarkerDurationInput(durationDraft, fps);
    if (parsed === null || parsed === marker.durationFrames) {
      setDurationDraft(marker.durationFrames === 0 ? '' : (marker.durationFrames / fps).toFixed(1));
      return;
    }
    onUpdate(marker.id, { durationFrames: parsed });
  };

  const commitComment = () => {
    if (commentCancelledRef.current) {
      commentCancelledRef.current = false;
      setCommentDraft(marker.comment);
      commentBaselineRef.current = marker.comment;
      return;
    }
    if (commentDraft === marker.comment) return;
    // The comment changed underneath this draft (another window or the
    // Agent); keep the stored text rather than overwriting it blind.
    if (marker.comment !== commentBaselineRef.current) {
      setCommentDraft(marker.comment);
      commentBaselineRef.current = marker.comment;
      return;
    }
    onUpdate(marker.id, { comment: commentDraft });
  };

  // Arrow keys inside the color/status menus move between their own
  // options; without this they bubble to the list handler, which would
  // jump focus to an unrelated marker row.
  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    if (buttons.length === 0) return;
    const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const current = activeIndex < 0 ? 0 : activeIndex;
    const key = event.key === 'ArrowLeft' ? 'ArrowUp'
      : event.key === 'ArrowRight' ? 'ArrowDown' : event.key;
    const next = nextMarkerRowIndex(current, key, buttons.length);
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus();
  };

  const closeColor = (buttonRef: React.RefObject<HTMLButtonElement | null>) => {
    setColorOpen(false);
    requestAnimationFrame(() => buttonRef.current?.focus());
  };
  const closeStatus = () => {
    setStatusOpen(false);
    requestAnimationFrame(() => statusButtonRef.current?.focus());
  };

  return (
    <li
      data-marker-row={marker.id}
      data-selected={selected}
      onClick={(event) => {
        // A click on the row background (not on a control) seeks, like
        // upstream's row tap gesture.
        if ((event.target as HTMLElement).closest('button, input, textarea, select')) return;
        onJump(marker);
      }}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).closest('input, textarea, select')) return;
        if (event.key === 'Escape') {
          if (colorOpen) {
            event.stopPropagation();
            closeColor(colorButtonRef);
          } else if (statusOpen) {
            event.stopPropagation();
            closeStatus();
          }
        }
      }}
      className={`flex items-start gap-2 border-b border-white/[0.06] px-2 py-1.5 transition ${selected ? 'bg-accent/15' : 'hover:bg-white/[0.04]'}`}
    >
      <MarkerThumb marker={marker} thumb={thumb} fps={fps} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-1">
          <button
            ref={colorButtonRef}
            type="button"
            onClick={() => {
              onSelect(marker.id);
              setColorOpen((open) => !open);
              setStatusOpen(false);
            }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm hover:bg-white/10"
            style={{ backgroundColor: marker.color }}
            title={`Color for ${marker.name}`}
            aria-label={`Color for ${marker.name}`}
            aria-expanded={colorOpen}
          />
          {editingName ? (
            <input
              value={nameDraft}
              autoFocus
              onChange={(event) => setNameDraft(event.target.value)}
              onBlur={() => commitName('blur')}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitName('enter');
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  nameCancelledRef.current = true;
                  setNameDraft(marker.name);
                  setEditingName(false);
                  requestAnimationFrame(onRestoreFocus);
                }
              }}
              className="min-w-0 flex-1 rounded-sm border border-white/10 bg-surface-0 px-1 py-0.5 text-xs text-text-primary outline-none focus:border-accent/60"
              aria-label={`Name for ${marker.name}`}
            />
          ) : (
            <button
              type="button"
              data-marker-jump={marker.id}
              onClick={() => onJump(marker)}
              onKeyDown={(event) => {
                if (event.key === 'F2') {
                  event.preventDefault();
                  event.stopPropagation();
                  setNameDraft(marker.name);
                  nameCancelledRef.current = false;
                  setEditingName(true);
                }
              }}
              onDoubleClick={() => {
                setNameDraft(marker.name);
                nameCancelledRef.current = false;
                setEditingName(true);
              }}
              className="min-w-0 flex-1 truncate text-left text-xs italic text-text-primary"
              title={`${marker.name} - ${frameToTimecode(marker.startFrame, fps)} (double-click or F2 to rename)`}
            >
              {marker.name}
            </button>
          )}
          <button
            ref={statusButtonRef}
            type="button"
            onClick={() => {
              onSelect(marker.id);
              setStatusOpen((open) => !open);
              setColorOpen(false);
            }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-white/10"
            title={t('Status: {status}', { status: marker.status })}
            aria-label={t('Status {status} for {name}. Change status', { status: marker.status, name: marker.name })}
            aria-expanded={statusOpen}
          >
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: MARKER_STATUS_DOT_COLORS[marker.status] }}
            />
          </button>
          <button
            type="button"
            onClick={() => onDelete(marker)}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-text-muted hover:bg-red-500/10 hover:text-red-400"
            title={t('Delete marker')}
            aria-label={t('Delete {name}', { name: marker.name })}
          >
            <Trash2 size={12} />
          </button>
        </div>

        {colorOpen && (
          <div
            role="group"
            onKeyDown={handleMenuKeyDown}
            aria-label={t('Marker color for {name}', { name: marker.name })}
            className="flex flex-wrap gap-1 rounded-sm border border-white/10 bg-surface-0 p-1"
          >
            {MARKER_COLOR_SWATCHES.map(({ color: swatch, label }) => (
              <button
                key={label}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={marker.color === swatch}
                onClick={() => {
                  if (marker.color !== swatch) onUpdate(marker.id, { color: swatch });
                  closeColor(colorButtonRef);
                }}
                className={`flex h-5 w-5 items-center justify-center rounded-full border-2 transition ${marker.color === swatch ? 'scale-110 border-white' : 'border-transparent hover:border-white/40'}`}
                style={{ backgroundColor: swatch }}
              >
                {marker.color === swatch && <Check size={11} className="text-white" />}
              </button>
            ))}
          </div>
        )}

        {statusOpen && (
          <div
            role="menu"
            onKeyDown={handleMenuKeyDown}
            aria-label={`Status for ${marker.name}`}
            className="flex items-center gap-1 rounded-sm border border-white/10 bg-surface-0 p-1"
          >
            {MARKER_STATUSES.map((status) => (
              <button
                key={status}
                type="button"
                role="menuitemradio"
                aria-checked={marker.status === status}
                onClick={() => {
                  if (marker.status !== status) onUpdate(marker.id, { status });
                  closeStatus();
                }}
                className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] capitalize transition ${marker.status === status ? 'bg-white/10 text-text-primary' : 'text-text-secondary hover:bg-white/[0.06]'}`}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: MARKER_STATUS_DOT_COLORS[status] }}
                />
                {status}
                {marker.status === status && <Check size={11} />}
              </button>
            ))}
          </div>
        )}

        <div className="flex items-center gap-1">
          <input
            value={timeDraft}
            onChange={(event) => {
              timeDirtyRef.current = true;
              setTimeDraft(event.target.value);
            }}
            onFocus={() => {
              timeDirtyRef.current = false;
              timeCancelledRef.current = false;
              setTimeFocused(true);
            }}
            onBlur={() => {
              setTimeFocused(false);
              commitTime();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitTime();
              if (event.key === 'Escape') {
                event.stopPropagation();
                timeCancelledRef.current = true;
                setTimeDraft(frameToTimecode(marker.startFrame, fps));
                (event.target as HTMLInputElement).blur();
              }
            }}
            className="min-w-0 flex-1 rounded-sm border border-white/10 bg-surface-0 px-1.5 py-0.5 font-mono text-[11px] text-text-primary outline-none focus:border-accent/60"
            aria-label={t('Time for {name}', { name: marker.name })}
            title={t('Start timecode or frames')}
          />
          <input
            value={durationDraft}
            onChange={(event) => {
              durationDirtyRef.current = true;
              setDurationDraft(event.target.value);
            }}
            onFocus={() => {
              durationDirtyRef.current = false;
              durationCancelledRef.current = false;
              setDurationFocused(true);
            }}
            onBlur={() => {
              setDurationFocused(false);
              commitDuration();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitDuration();
              if (event.key === 'Escape') {
                event.stopPropagation();
                durationCancelledRef.current = true;
                setDurationDraft(
                  marker.durationFrames === 0 ? '' : (marker.durationFrames / fps).toFixed(1),
                );
                (event.target as HTMLInputElement).blur();
              }
            }}
            placeholder="-"
            className="w-14 shrink-0 rounded-sm border border-white/10 bg-surface-0 px-1.5 py-0.5 font-mono text-[11px] text-text-primary outline-none placeholder:text-text-muted focus:border-accent/60"
            aria-label={t('Duration in seconds for {name}', { name: marker.name })}
            title={t('Duration in seconds; empty is a point marker')}
          />
        </div>

        <textarea
          value={commentDraft}
          rows={2}
          onChange={(event) => setCommentDraft(event.target.value)}
          onFocus={() => {
            commentBaselineRef.current = marker.comment;
            setCommentDraft(marker.comment);
            setCommentFocused(true);
            onJump(marker);
          }}
          onBlur={() => {
            setCommentFocused(false);
            commitComment();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              commitComment();
              (event.target as HTMLTextAreaElement).blur();
            }
            if (event.key === 'Escape') {
              event.stopPropagation();
              commentCancelledRef.current = true;
              setCommentDraft(marker.comment);
              commentBaselineRef.current = marker.comment;
              (event.target as HTMLTextAreaElement).blur();
            }
          }}
          placeholder={t('Add a comment')}
          className="w-full resize-none rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1 text-xs text-text-primary outline-none placeholder:text-text-muted focus:border-accent/60"
          aria-label={t('Comments for {name}', { name: marker.name })}
        />
      </div>
    </li>
  );
}

interface ThumbnailResult {
  success: boolean;
  width?: number;
  height?: number;
  rgba?: Uint8Array | ArrayBuffer;
}

/**
 * One marker's composited frame, drawn into a small canvas. The color-dot
 * plate underneath stays visible until (or if) the pixels arrive, so a row
 * never collapses to an empty box while the compositor works.
 */
function MarkerThumb({
  marker,
  thumb,
  fps,
}: {
  marker: TimelineMarker;
  thumb: { width: number; height: number };
  fps: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState(false);
  // Every project mutation mints a new revision; re-requesting is cheap
  // because main caches thumbnails per project token + frame + size.
  const revision = useTimelineStore((s) => s.project.updatedAt);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    // Titles and shapes need the renderer's canvas engine, so rasterize
    // them here exactly like the live preview does and hand them to the
    // compositor.
    const titles = [
      ...visibleTitleRasters(useTimelineStore.getState().project, marker.startFrame),
      ...visibleShapeRasters(useTimelineStore.getState().project, marker.startFrame),
    ];
    void window.palmier.preview
      .thumbnail(marker.startFrame, 36, titles)
      .then((raw: unknown) => {
        if (cancelled) return;
        const result = raw as ThumbnailResult | undefined;
        if (!result?.success || !result.rgba || !result.width || !result.height) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        // Copy into a fresh clamped array so ImageData always gets an
        // ArrayBuffer-backed view (IPC views may be SharedArrayBuffer-backed).
        const bytes = result.rgba instanceof ArrayBuffer
          ? new Uint8ClampedArray(result.rgba)
          : new Uint8ClampedArray(result.rgba as Uint8Array);
        canvas.width = result.width;
        canvas.height = result.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.putImageData(new ImageData(bytes, result.width, result.height), 0, 0);
        setLoaded(true);
      })
      .catch(() => {
        // A failed thumbnail leaves the color plate; never blocks the row.
      });
    return () => {
      cancelled = true;
    };
  }, [marker.startFrame, revision]);

  return (
    <div
      className="relative shrink-0 overflow-hidden rounded-sm border border-white/10 bg-black"
      style={{ width: thumb.width, height: thumb.height }}
      title={`Frame ${frameToTimecode(marker.startFrame, fps)}`}
      data-marker-thumb={marker.id}
    >
      <div
        className="absolute inset-0 flex items-center justify-center"
        style={{ backgroundColor: `${marker.color}18` }}
      >
        <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: marker.color }} />
      </div>
      <canvas
        ref={canvasRef}
        className="relative h-full w-full"
        style={{ opacity: loaded ? 1 : 0 }}
        aria-hidden="true"
      />
    </div>
  );
}
