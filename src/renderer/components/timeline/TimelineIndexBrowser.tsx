/**
 * TimelineIndexBrowser - the timeline Index surface in the media panel
 * (upstream PRs #504 and #552).
 *
 * Upstream groups its active-timeline browsing under one Index section with
 * compact Transcript / Markers mode tabs, separate from the Captions
 * generation tab. Windows follows the same grouping: this surface owns the
 * mode tabs, the Markers mode is the marker review browser
 * (`MarkerIndexBrowser`), and the Transcript mode is the transcript
 * browser (`TranscriptIndexBrowser`): the dominant-speech document
 * from the remembered transcript session first (upstream precedence),
 * placed caption clips as switchable fallbacks, and the honest empty
 * state (routing to the Captions tab) only when neither exists.
 */

import React, { useRef, useState } from 'react';
import type { MessageKey } from '../../../shared/localization/messages';
import { useTranslation } from '../../lib/localization';
import { MarkerIndexBrowser } from './MarkerIndexBrowser';
import { TranscriptIndexBrowser } from './TranscriptIndexBrowser';

type TimelineIndexMode = 'transcript' | 'markers';

const MODES: { id: TimelineIndexMode; label: MessageKey }[] = [
  { id: 'transcript', label: 'Transcript' },
  { id: 'markers', label: 'Markers' },
];

/** The mode a tablist navigation key selects, or null for other keys. */
export function timelineIndexModeForKey(key: string): TimelineIndexMode | null {
  switch (key) {
    case 'ArrowLeft':
    case 'Home':
      return 'transcript';
    case 'ArrowRight':
    case 'End':
      return 'markers';
    default:
      return null;
  }
}

export function TimelineIndexBrowser({
  onOpenCaptions,
}: {
  /** Switch the panel to the Captions tab (generation lives there). */
  onOpenCaptions?: () => void;
}) {
  const t = useTranslation();
  const [mode, setMode] = useState<TimelineIndexMode>('markers');
  const tabRefs = useRef<Partial<Record<TimelineIndexMode, HTMLButtonElement | null>>>({});

  const selectMode = (next: TimelineIndexMode, focusTab: boolean) => {
    setMode(next);
    if (focusTab) tabRefs.current[next]?.focus();
  };

  // Left/right arrows (and Home/End) move between mode tabs with automatic
  // activation, following the standard tablist pattern; the selected tab is
  // the only one in the tab sequence.
  const handleTabListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = timelineIndexModeForKey(event.key);
    if (!next) return;
    event.preventDefault();
    // The global shortcut listener does not check defaultPrevented, so a
    // handled tab key must not also move the playhead (Home jumps to 0).
    event.stopPropagation();
    selectMode(next, true);
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div
        role="tablist"
        aria-label={t('Index sections')}
        onKeyDown={handleTabListKeyDown}
        className="flex items-center gap-3 border-b border-white/10 px-2"
      >
        {MODES.map(({ id, label }) => {
          const selected = mode === id;
          return (
            <button
              key={id}
              ref={(element) => {
                tabRefs.current[id] = element;
              }}
              type="button"
              role="tab"
              id={`timeline-index-tab-${id}`}
              aria-selected={selected}
              aria-controls={`timeline-index-panel-${id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => selectMode(id, false)}
              className={`relative py-1.5 text-xs ${selected ? 'font-semibold text-text-primary' : 'text-text-muted hover:text-text-secondary'}`}
            >
              {t(label)}
              {selected && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-text-primary" />}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`timeline-index-panel-${mode}`}
        aria-labelledby={`timeline-index-tab-${mode}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {mode === 'markers' ? (
          <MarkerIndexBrowser />
        ) : (
          <TranscriptIndexBrowser onOpenCaptions={onOpenCaptions} />
        )}
      </div>
    </div>
  );
}
