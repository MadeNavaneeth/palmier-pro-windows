/**
 * TimelineIndexBrowser - the timeline Index surface in the media panel
 * (upstream PRs #504 and #552).
 *
 * Upstream groups its active-timeline browsing under one Index section with
 * compact Transcript / Markers mode tabs, separate from the Captions
 * generation tab. Windows follows the same grouping: this surface owns the
 * mode tabs, the Markers mode is the marker review browser
 * (`MarkerIndexBrowser`), and the Transcript mode is an honest empty state
 * until a timeline transcript document exists here - it says browsing is not
 * implemented yet and routes to the Captions tab, where generation lives.
 */

import React, { useRef, useState } from 'react';
import { Subtitles } from 'lucide-react';
import { MarkerIndexBrowser } from './MarkerIndexBrowser';

type TimelineIndexMode = 'transcript' | 'markers';

const MODES: { id: TimelineIndexMode; label: string }[] = [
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
        aria-label="Index sections"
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
              {label}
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
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <Subtitles size={18} className="text-text-muted" />
            <p className="text-xs font-medium text-text-secondary">Transcript browsing is not available yet</p>
            <p className="max-w-56 text-xs text-text-muted">
              Browsing a transcript in the Index is not implemented. Captions can be generated in the Captions tab.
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
        )}
      </div>
    </div>
  );
}
