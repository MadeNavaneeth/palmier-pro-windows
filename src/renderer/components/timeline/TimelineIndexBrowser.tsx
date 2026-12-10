/**
 * TimelineIndexBrowser - the timeline Index surface in the media panel
 * (upstream PRs #504 and #552).
 *
 * Upstream groups its active-timeline browsing under one Index section with
 * compact Transcript / Markers mode tabs, separate from the Captions
 * generation tab. Windows follows the same grouping: this surface owns the
 * mode tabs, the Markers mode is the marker review browser
 * (`MarkerIndexBrowser`), and the Transcript mode is an honest empty state
 * until a timeline transcript document exists here - it points at the
 * Captions tab, where generation lives, instead of pretending to browse.
 */

import React, { useState } from 'react';
import { Subtitles } from 'lucide-react';
import { MarkerIndexBrowser } from './MarkerIndexBrowser';

type TimelineIndexMode = 'transcript' | 'markers';

const MODES: { id: TimelineIndexMode; label: string }[] = [
  { id: 'transcript', label: 'Transcript' },
  { id: 'markers', label: 'Markers' },
];

export function TimelineIndexBrowser({
  onOpenCaptions,
}: {
  /** Switch the panel to the Captions tab (generation lives there). */
  onOpenCaptions?: () => void;
}) {
  const [mode, setMode] = useState<TimelineIndexMode>('markers');

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div
        role="tablist"
        aria-label="Index sections"
        className="flex items-center gap-3 border-b border-white/10 px-2"
      >
        {MODES.map(({ id, label }) => {
          const selected = mode === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setMode(id)}
              className={`relative py-1.5 text-xs ${selected ? 'font-semibold text-text-primary' : 'text-text-muted hover:text-text-secondary'}`}
            >
              {label}
              {selected && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-text-primary" />}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" aria-label={mode === 'markers' ? 'Markers' : 'Transcript'} className="flex min-h-0 flex-1 flex-col">
        {mode === 'markers' ? (
          <MarkerIndexBrowser />
        ) : (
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
        )}
      </div>
    </div>
  );
}
