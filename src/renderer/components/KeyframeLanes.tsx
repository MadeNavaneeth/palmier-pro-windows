/**
 * Keyframe lanes (upstream #535-541 "visual lane editor", slice 1).
 *
 * A compact, Inspector-local view of the selected clip's active keyframe
 * tracks: one mini-lane per non-empty track (motion axes, opacity, volume),
 * all sharing one frame range so the tracks line up, with a dot per keyframe
 * and a marker for the playhead. The strip is horizontally scrollable and
 * zoomable; at 1x it fits the clip's range to the available width.
 *
 * This slice is read+select only. Keyframe edits stay in the chips/controls
 * each lane summarizes, so there is exactly one writer per track and no new
 * drag gesture. Clicking a dot selects it (highlight plus a frame/value
 * readout) and arrow keys step selection between a lane's dots.
 *
 * Clicking empty lane space selects the nearest keyframe rather than seeking:
 * the Inspector's neighbouring controls do not seek on click, and the lane
 * must not quietly introduce a playhead gesture the rest of the panel does not
 * have. Seeking stays with the timeline ruler, which already owns it.
 */

import React, { useRef, useState } from 'react';
import { useTimelineStore } from '../store/timeline';
import type { Clip } from '../../shared/types/project';
import type { MotionTrack } from '../../shared/media/motion';
import {
  LANE_ZOOM_STEPS,
  frameToLaneFraction,
  laneRange,
  nearestKeyframeToX,
  nextLaneZoom,
  stepKeyframeFrame,
} from '../lib/keyframe-lane';

interface LaneSpec {
  id: string;
  label: string;
  track: MotionTrack;
  formatValue: (value: number) => string;
}

/** Every keyframe track the clip carries, in a stable top-to-bottom order. */
function lanesForClip(clip: Clip): LaneSpec[] {
  const candidates: Array<LaneSpec | undefined> = [
    clip.motionX && {
      id: 'x', label: 'X', track: clip.motionX,
      formatValue: (value) => `${Math.round(value)} px`,
    },
    clip.motionY && {
      id: 'y', label: 'Y', track: clip.motionY,
      formatValue: (value) => `${Math.round(value)} px`,
    },
    clip.motionRot && {
      id: 'r', label: 'Rotation', track: clip.motionRot,
      formatValue: (value) => `${Math.round(value * 10) / 10}°`,
    },
    clip.motionScaleX && {
      id: 'sx', label: 'Scale X', track: clip.motionScaleX,
      formatValue: (value) => `×${value.toFixed(2)}`,
    },
    clip.motionScaleY && {
      id: 'sy', label: 'Scale Y', track: clip.motionScaleY,
      formatValue: (value) => `×${value.toFixed(2)}`,
    },
    clip.opacityTrack && {
      id: 'opacity', label: 'Opacity', track: clip.opacityTrack,
      formatValue: (value) => `${Math.round(value * 100)}%`,
    },
    clip.volumeDb && {
      id: 'volume', label: 'Volume', track: clip.volumeDb,
      formatValue: (value) => `${value.toFixed(1)} dB`,
    },
  ];
  return candidates.filter(
    (lane): lane is LaneSpec => lane !== undefined && lane.track.length > 0,
  );
}

export function KeyframeLanes({ clipId }: { clipId: string }) {
  const clip = useTimelineStore((s) =>
    s.getScopeTimeline().clips.find((candidate) => candidate.id === clipId));
  const playhead = useTimelineStore((s) => s.getScopeTimeline().playheadFrame);
  const [zoom, setZoom] = useState(1);
  const [selected, setSelected] = useState<{ laneId: string; frame: number } | null>(null);
  const dotRefs = useRef(new Map<string, HTMLButtonElement>());

  if (!clip) return null;

  const lanes = lanesForClip(clip);
  if (lanes.length === 0) return null;

  const range = laneRange(
    clip.startFrame,
    clip.durationFrames,
    lanes.map((lane) => lane.track),
  );
  const playheadVisible = playhead >= range.start && playhead <= range.end;

  const dotKey = (laneId: string, frame: number) => `${laneId}:${frame}`;
  const selectedLane = selected ? lanes.find((lane) => lane.id === selected.laneId) : undefined;
  const selectedPoint = selected
    ? selectedLane?.track.find((point) => point.frame === selected.frame)
    : undefined;

  const selectKeyframe = (laneId: string, frame: number) => {
    setSelected({ laneId, frame });
    dotRefs.current.get(dotKey(laneId, frame))?.focus();
  };

  const onLaneClick = (event: React.MouseEvent<HTMLDivElement>, lane: LaneSpec) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const frame = nearestKeyframeToX(
      lane.track,
      event.clientX - rect.left,
      range,
      rect.width,
    );
    if (frame !== undefined) selectKeyframe(lane.id, frame);
  };

  const onDotKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    lane: LaneSpec,
    frame: number,
  ) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    // The timeline's window-level shortcut listener maps arrows to playhead
    // stepping and does not check defaultPrevented; the lane is select-only,
    // so keep the event from reaching it.
    event.stopPropagation();
    const next = stepKeyframeFrame(
      lane.track,
      frame,
      event.key === 'ArrowRight' ? 1 : -1,
    );
    if (next !== undefined) selectKeyframe(lane.id, next);
  };

  return (
    <div className="flex flex-col gap-1 border-t border-white/10 pt-1" data-keyframe-lanes>
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">
          Keyframe Lanes
        </label>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setZoom(nextLaneZoom(zoom, -1))}
            disabled={zoom <= LANE_ZOOM_STEPS[0]!}
            aria-label="Zoom keyframe lanes out"
            data-lane-zoom-out
            className="rounded border border-surface-4 px-1 py-0.5 text-[9px] leading-none text-text-secondary hover:bg-white/10 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            −
          </button>
          <span className="w-5 text-center font-mono text-[8px] tabular-nums text-text-muted">
            {zoom}×
          </span>
          <button
            onClick={() => setZoom(nextLaneZoom(zoom, 1))}
            disabled={zoom >= LANE_ZOOM_STEPS[LANE_ZOOM_STEPS.length - 1]!}
            aria-label="Zoom keyframe lanes in"
            data-lane-zoom-in
            className="rounded border border-surface-4 px-1 py-0.5 text-[9px] leading-none text-text-secondary hover:bg-white/10 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            +
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <div style={{ width: `${zoom * 100}%` }} className="min-w-full">
          <div className="mb-0.5 flex items-center gap-1 font-mono text-[8px] text-text-muted">
            <span className="w-14 shrink-0" />
            <span className="flex flex-1 justify-between">
              <span>f{range.start}</span>
              <span>f{range.end}</span>
            </span>
          </div>

          {lanes.map((lane) => {
            const first = frameToLaneFraction(lane.track[0]!.frame, range);
            const last = frameToLaneFraction(lane.track[lane.track.length - 1]!.frame, range);
            return (
              <div key={lane.id} className="flex items-center gap-1" data-keyframe-lane={lane.id}>
                <span
                  className="w-14 shrink-0 truncate text-[9px] text-text-secondary"
                  title={lane.label}
                >
                  {lane.label}
                </span>
                <div
                  className="relative h-5 flex-1 cursor-pointer rounded-sm bg-surface-1"
                  onClick={(event) => onLaneClick(event, lane)}
                >
                  {/* Segment spine between the first and last keyframe. */}
                  <div
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 h-px -translate-y-1/2 bg-accent/25"
                    style={{ left: `${first * 100}%`, width: `${(last - first) * 100}%` }}
                  />
                  {playheadVisible && (
                    <div
                      aria-hidden
                      data-lane-playhead
                      title={`Playhead · frame ${playhead}`}
                      className="pointer-events-none absolute top-0 bottom-0 w-px -translate-x-1/2 bg-red-500/80"
                      style={{ left: `${frameToLaneFraction(playhead, range) * 100}%` }}
                    />
                  )}
                  {lane.track.map((point) => {
                    const isSelected = selected?.laneId === lane.id && selected.frame === point.frame;
                    const value = lane.formatValue(point.value);
                    return (
                      <button
                        key={point.frame}
                        ref={(element) => {
                          if (element) dotRefs.current.set(dotKey(lane.id, point.frame), element);
                          else dotRefs.current.delete(dotKey(lane.id, point.frame));
                        }}
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelected({ laneId: lane.id, frame: point.frame });
                        }}
                        onKeyDown={(event) => onDotKeyDown(event, lane, point.frame)}
                        aria-label={`${lane.label} keyframe at frame ${point.frame}, ${value}`}
                        aria-pressed={isSelected}
                        title={`Frame ${point.frame}: ${value}`}
                        data-keyframe-dot={`${lane.id}:${point.frame}`}
                        className={`absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          isSelected
                            ? 'border-accent bg-accent ring-1 ring-accent/50'
                            : 'border-surface-4 bg-accent-muted hover:bg-accent'
                        }`}
                        style={{ left: `${frameToLaneFraction(point.frame, range) * 100}%` }}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {selectedPoint && selectedLane ? (
        <div
          className="flex items-center gap-2 font-mono text-[9px] text-text-secondary"
          data-lane-selection
        >
          <span className="text-text-muted">{selectedLane.label}</span>
          <span>frame {selectedPoint.frame}</span>
          <span>{selectedLane.formatValue(selectedPoint.value)}</span>
        </div>
      ) : (
        <p className="text-[10px] text-text-muted">
          Click a dot to select a keyframe; ←/→ steps between dots.
        </p>
      )}
    </div>
  );
}
