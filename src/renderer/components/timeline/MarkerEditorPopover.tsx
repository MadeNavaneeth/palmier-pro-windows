/**
 * MarkerEditorPopover — hand-editing for a timeline marker's full field set
 * (upstream PR #542's MarkerEditorPopover).
 *
 * Name, start, and duration were partially reachable before (inline rename,
 * ruler drag), but color and comment were Agent/MCP-only. The popover edits
 * the whole marker as one draft committed in a single undo step on Done, like
 * upstream's apply(). Deliberate differences: no live preview of each
 * keystroke (a transient preview has no clean undo story here), and time
 * fields accept plain frames as well as HH:MM:SS:FF.
 */

import React, { useState } from 'react';
import { MARKER_DEFAULT_COLOR, type MarkerStatus } from '../../../shared/editor/markers';
import { frameToTimecode } from '../../../shared/utils/time';
import { useTimelineStore } from '../../store/timeline';
import { parseMarkerFrameInput } from './marker-frame-input';
import { useActiveLocale, useTranslation } from '../../lib/localization';
import { MESSAGES, type MessageKey } from '../../../shared/localization/messages';
import { resolveMessageLocale } from '../../../shared/localization/localization';

/** Same hues as the clip label picker, so marker and clip tags match. */
export const MARKER_COLOR_SWATCHES: readonly { color: string; label: MessageKey }[] = [
  { color: MARKER_DEFAULT_COLOR, label: 'Default blue' },
  { color: '#ef4444', label: 'Red' },
  { color: '#f97316', label: 'Orange' },
  { color: '#eab308', label: 'Yellow' },
  { color: '#22c55e', label: 'Green' },
  { color: '#06b6d4', label: 'Cyan' },
  { color: '#3b82f6', label: 'Blue' },
  { color: '#8b5cf6', label: 'Purple' },
  { color: '#ec4899', label: 'Pink' },
  { color: '#78716c', label: 'Gray' },
];

interface MarkerEditorPopoverProps {
  markerId: string;
  /** Marker x in ruler pixels, for anchoring. */
  x: number;
  /** Ruler width in pixels, for clamping. */
  width: number;
  onClose: () => void;
}

/**
 * The validation failure for a Done attempt, as an untranslated key.
 *
 * The popover stores this key in state and renders t(error), so an error
 * raised in one language re-renders in the newly selected language
 * instead of keeping the language active when Done was pressed.
 */
export function markerErrorKeyFor(
  startFrame: number | null,
  durationFrames: number | null,
  updateOk: boolean,
): MessageKey | null {
  if (startFrame === null || durationFrames === null) {
    return 'Enter frames or HH:MM:SS:FF for start and duration.';
  }
  return updateOk ? null : 'Check the marker name, position, and duration.';
}
export function MarkerEditorPopover({ markerId, x, width, onClose }: MarkerEditorPopoverProps) {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  const marker = useTimelineStore((s) => s.getScopeTimeline().markers?.find((m) => m.id === markerId));
  const fps = useTimelineStore((s) => s.getProjectFps());
  const updateMarker = useTimelineStore((s) => s.updateMarker);
  const deleteSelectedMarkers = useTimelineStore((s) => s.deleteSelectedMarkers);
  const clearMarkerSelection = useTimelineStore((s) => s.clearMarkerSelection);

  const [name, setName] = useState(marker?.name ?? '');
  const [start, setStart] = useState(marker ? frameToTimecode(marker.startFrame, fps) : '');
  const [duration, setDuration] = useState(marker ? frameToTimecode(marker.durationFrames, fps) : '');
  const [comment, setComment] = useState(marker?.comment ?? '');
  const [color, setColor] = useState(marker?.color ?? MARKER_DEFAULT_COLOR);
  const [status, setStatus] = useState<MarkerStatus>(marker?.status ?? 'open');
  const [error, setError] = useState<MessageKey | null>(null);

  // The marker vanished underneath (deleted via keyboard while open).
  if (!marker) return null;

  const done = () => {
    const startFrame = parseMarkerFrameInput(start, fps);
    const durationFrames = parseMarkerFrameInput(duration, fps);
    const ok = startFrame !== null && durationFrames !== null
      && updateMarker(marker.id, { name, startFrame, durationFrames, color, comment, status });
    const errorKey = markerErrorKeyFor(startFrame, durationFrames, ok);
    if (errorKey) {
      setError(errorKey);
      return;
    }
    clearMarkerSelection();
    onClose();
  };

  const remove = () => {
    deleteSelectedMarkers();
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-label={t('Edit marker {name}', { name: marker.name })}
      className="absolute top-7 z-30 w-64 rounded-md border border-white/10 bg-surface-1 p-3 shadow-2xl"
      style={{ left: Math.min(Math.max(0, x - 8), Math.max(0, width - 264)) }}
      onMouseDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <label lang={messageLang('Name')} className="mb-1 block text-2xs uppercase tracking-wide text-text-muted" htmlFor="marker-editor-name">
        {t('Name')}
      </label>
      <input
        id="marker-editor-name"
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        className="mb-2 w-full rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1 text-xs text-text-primary outline-none focus:border-accent/70"
      />
      <div className="mb-2 grid grid-cols-2 gap-2">
        <div>
          <label lang={messageLang('Start')} className="mb-1 block text-2xs uppercase tracking-wide text-text-muted" htmlFor="marker-editor-start">
            {t('Start')}
          </label>
          <input
            id="marker-editor-start"
            value={start}
            onChange={(event) => setStart(event.target.value)}
            className="w-full rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1 font-mono text-xs text-text-primary outline-none focus:border-accent/70"
          />
        </div>
        <div>
          <label lang={messageLang('Duration')} className="mb-1 block text-2xs uppercase tracking-wide text-text-muted" htmlFor="marker-editor-duration">
            {t('Duration')}
          </label>
          <input
            id="marker-editor-duration"
            value={duration}
            onChange={(event) => setDuration(event.target.value)}
            className="w-full rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1 font-mono text-xs text-text-primary outline-none focus:border-accent/70"
          />
        </div>
      </div>
      <label lang={messageLang('Notes')} className="mb-1 block text-2xs uppercase tracking-wide text-text-muted" htmlFor="marker-editor-notes">
        {t('Notes')}
      </label>
      <textarea
        id="marker-editor-notes"
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        rows={3}
        className="mb-2 w-full resize-none rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1 text-xs text-text-primary outline-none focus:border-accent/70"
      />
      <span lang={messageLang('Color')} className="mb-1 block text-2xs uppercase tracking-wide text-text-muted" id="marker-editor-color-label">
        {t('Color')}
      </span>
      <div className="mb-2 flex flex-wrap gap-1" role="group" aria-labelledby="marker-editor-color-label">
        {MARKER_COLOR_SWATCHES.map(({ color: swatch, label }) => (
          <button
            key={label}
            type="button"
            lang={messageLang(label)}
            title={t(label)}
            aria-label={t(label)}
            aria-pressed={color === swatch}
            onClick={() => setColor(swatch)}
            className={`h-5 w-5 rounded-full border-2 transition ${
              color === swatch ? 'scale-110 border-white' : 'border-transparent hover:border-white/40'
            }`}
            style={{ backgroundColor: swatch }}
          />
        ))}
      </div>
      <label lang={messageLang('Status')} className="mb-1 block text-2xs uppercase tracking-wide text-text-muted" htmlFor="marker-editor-status">
        {t('Status')}
      </label>
      <select
        id="marker-editor-status"
        value={status}
        onChange={(event) => setStatus(event.target.value as MarkerStatus)}
        className="mb-2 w-full rounded-sm border border-white/10 bg-surface-0 px-1.5 py-1 text-xs text-text-primary outline-none focus:border-accent/70"
      >
        <option value="open" lang={messageLang('Open')}>{t('Open')}</option>
        <option value="review" lang={messageLang('Review')}>{t('Review')}</option>
        <option value="resolved" lang={messageLang('Resolved')}>{t('Resolved')}</option>
      </select>
      {error && (
        <p role="alert" lang={messageLang(error)} className="mb-2 text-xs text-red-400">
          {t(error)}
        </p>
      )}
      <div className="flex items-center justify-between">
        <button
          type="button"
          lang={messageLang('Remove marker')}
          onClick={remove}
          className="rounded px-2 py-1 text-xs text-red-400 transition hover:bg-red-500/10"
        >
          {t('Remove marker')}
        </button>
        <button
          type="button"
          lang={messageLang('Done')}
          onClick={done}
          className="rounded bg-accent px-3 py-1 text-xs font-medium text-surface-0 transition hover:bg-accent-hover"
        >
          {t('Done')}
        </button>
      </div>
    </div>
  );
}
