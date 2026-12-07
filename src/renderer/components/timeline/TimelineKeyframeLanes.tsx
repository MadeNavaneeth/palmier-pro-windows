/**
 * Timeline keyframe lane stacks (upstream #535-541 remainder, read-only slice).
 *
 * Under an expanded track row, one thin mini-lane per active keyframe track of
 * the selected clips on that track. The Inspector stays the editor; these rows
 * are display only: no drag, add, remove or edit, no focusable dots, and the
 * whole stack is `pointer-events-none` so clip selection, trimming, dragging
 * and the lane marquee keep the hit zones they have when the stack is closed.
 *
 * The lane background spans the clip's shared range in timeline pixels, so a
 * dot sits over the exact frame the clip's ruler position would put it at. The
 * single timeline playhead already spans the lanes container and crosses these
 * rows; the stack does not draw a second marker.
 *
 * Default collapsed, and the toggle lives in the track header: a user who
 * never opens it sees the timeline unchanged.
 */

import React from 'react';
import {
  LANE_CURVE_HEIGHT_PX,
  LANE_CURVE_INSET_PX,
  frameToLaneFraction,
  laneValueRange,
  valueToLaneY,
} from '../../lib/keyframe-lane';
import { timelineLaneRect, type TimelineLaneRow } from '../../lib/timeline-lanes';

/** The timeline viewport slice the lane x mapping needs. */
export interface TimelineLaneViewport {
  scrollFrame: number;
  pixelsPerFrame: number;
}

const rowKey = (row: TimelineLaneRow) => `${row.clipId}:${row.lane.id}`;

/**
 * The mini-lanes themselves, under the track's clip row. Each row is a
 * `role="img"` summary: screen readers get "Keyframes for <clip> <axis>", and
 * the individual dots stay decorative.
 */
export function TimelineKeyframeLanes({
  rows,
  viewport,
}: {
  rows: readonly TimelineLaneRow[];
  viewport: TimelineLaneViewport;
}) {
  if (rows.length === 0) return null;

  return (
    <div data-timeline-keyframe-lanes className="pointer-events-none select-none">
      {rows.map((row) => {
        const rect = timelineLaneRect(row.range, viewport.scrollFrame, viewport.pixelsPerFrame);
        const valueRange = laneValueRange(row.lane.track);
        const first = frameToLaneFraction(row.lane.track[0]!.frame, row.range);
        const last = frameToLaneFraction(
          row.lane.track[row.lane.track.length - 1]!.frame,
          row.range,
        );
        return (
          <div
            key={rowKey(row)}
            role="img"
            aria-label={`Keyframes for ${row.clipLabel} ${row.lane.label}`}
            data-timeline-lane={rowKey(row)}
            className="relative h-5 overflow-hidden bg-surface-0/40"
          >
            <div
              className="absolute inset-y-0 rounded-sm bg-surface-1"
              style={{ left: `${rect.left}px`, width: `${rect.width}px` }}
            >
              <div
                aria-hidden
                className="absolute top-1/2 h-px -translate-y-1/2 bg-accent/25"
                style={{ left: `${first * 100}%`, width: `${(last - first) * 100}%` }}
              />
              {row.lane.track.map((point) => (
                <span
                  key={point.frame}
                  aria-hidden
                  data-timeline-lane-dot={`${row.lane.id}:${point.frame}`}
                  className="absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-surface-4 bg-accent-muted"
                  style={{
                    left: `${frameToLaneFraction(point.frame, row.range) * 100}%`,
                    top: `${LANE_CURVE_INSET_PX
                      + valueToLaneY(point.value, valueRange, LANE_CURVE_HEIGHT_PX)}px`,
                  }}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Header-column labels for the lane rows, one per mini-lane and in the same
 * order, so the two columns stay aligned by construction. Truncated to the
 * track header's 116 px; the title carries the full clip and axis.
 */
export function TimelineLaneLabels({ rows }: { rows: readonly TimelineLaneRow[] }) {
  if (rows.length === 0) return null;

  return (
    <div data-timeline-lane-labels>
      {rows.map((row) => (
        <div
          key={rowKey(row)}
          title={`${row.clipLabel} · ${row.lane.label}`}
          data-timeline-lane-label={rowKey(row)}
          className="flex h-5 items-center bg-surface-2 px-1.5"
        >
          <span className="w-full truncate text-[9px] text-text-muted">{row.lane.label}</span>
        </div>
      ))}
    </div>
  );
}
