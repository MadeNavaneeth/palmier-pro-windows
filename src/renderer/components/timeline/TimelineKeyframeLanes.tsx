/**
 * Timeline keyframe lane stacks (upstream #535-541 remainder).
 *
 * Under an expanded track row, one thin mini-lane per active keyframe track of
 * the selected clips on that track. The lanes are editable with the same
 * gestures and semantics as the Inspector's dots view: click selects a dot,
 * arrow keys step the selection, horizontal drag moves the frame (snapped,
 * clamped between neighbours and the shared range, one undo entry), Delete or
 * Backspace removes, double-click on empty lane space adds at the evaluated
 * value, Alt+click removes, and Insert on a selected dot adds at the
 * playhead (clamped into the lane's shared range, evaluated value) exactly
 * as in the Inspector. The Inspector stays the place for curve view.
 *
 * The lane background spans the clip's shared range in timeline pixels, so a
 * dot sits over the exact frame the clip's ruler position would put it at, and
 * every gesture maps back through that same rendered box. The single timeline
 * playhead already spans the lanes container and crosses these rows; the stack
 * does not draw a second marker.
 *
 * Only the lane rows take pointer events. The 48 px clip row above them keeps
 * its own hit zones (selection, trim, drag, marquee), and the marquee's
 * row mapping still walks the block layout this stack contributes to.
 *
 * Default collapsed, and the toggle lives in the track header: a user who
 * never opens it sees the timeline unchanged.
 */

import React, { useEffect, useRef, useState } from 'react';
import { useTimelineStore } from '../../store/timeline';
import {
  KEYFRAME_GRAB_RADIUS_PX,
  LANE_CURVE_HEIGHT_PX,
  LANE_CURVE_INSET_PX,
  clampKeyframeFrame,
  dragKeyframeTargetFrame,
  frameToLaneFraction,
  grabKeyframeAtX,
  laneValueRange,
  laneXToFrame,
  nearestKeyframeToX,
  stepKeyframeFrame,
  valueToLaneY,
} from '../../lib/keyframe-lane';
import {
  commitLaneTrack,
  planAddLaneKeyframe,
  planInsertLaneKeyframeAtPlayhead,
  planMoveLaneKeyframe,
  planRemoveLaneKeyframe,
  swallowDeleteRepeats,
} from '../../lib/keyframe-lane-edit';
import {
  timelineLaneDragSourceExists,
  timelineLaneRect,
  timelineLaneRowKey,
  type TimelineLaneRow,
} from '../../lib/timeline-lanes';
import { useTranslation, type TranslateFn } from '../../lib/localization';
import type { MessageKey } from '../../../shared/localization/messages';

/** Lane axis labels owned by the lane planner; resolve at the UI boundary. */
const LANE_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  X: 'X',
  Y: 'Y',
  Rotation: 'Rotation',
  'Scale X': 'Scale X',
  'Scale Y': 'Scale Y',
  Opacity: 'Opacity',
  Volume: 'Volume',
};

function laneLabelText(label: string, t: TranslateFn): string {
  const key = LANE_LABEL_KEYS[label];
  return key ? t(key) : label;
}

/** The timeline viewport slice the lane x mapping needs. */
export interface TimelineLaneViewport {
  scrollFrame: number;
  pixelsPerFrame: number;
}

const dotKey = (key: string, frame: number) => `${key}:${frame}`;

interface LaneDrag {
  rowKey: string;
  /** The pointer that owns the gesture; other pointers are ignored. */
  pointerId: number;
  /** Frame the grabbed dot had when the drag started; its identity. */
  fromFrame: number;
  /** Frame the pointer is over now, after snapping and clamping. */
  toFrame: number;
}

/**
 * The mini-lanes themselves, under the track's clip row. Each row is a
 * labelled group of focusable dot buttons; the gestures and their outcomes are
 * the Inspector dots view's, committing through the same track writers.
 */
export function TimelineKeyframeLanes({
  rows,
  viewport,
  locked = false,
}: {
  rows: readonly TimelineLaneRow[];
  viewport: TimelineLaneViewport;
  /** The owning track is locked: the lanes stay readable but no gesture writes. */
  locked?: boolean;
}) {
  const t = useTranslation();
  const controller = useTimelineStore((s) => s.controller);
  const playhead = useTimelineStore((s) => s.getScopeTimeline().playheadFrame);
  const [selected, setSelected] = useState<{ rowKey: string; frame: number } | null>(null);
  const [drag, setDrag] = useState<LaneDrag | null>(null);
  const dotRefs = useRef(new Map<string, HTMLButtonElement>());
  const laneRefs = useRef(new Map<string, HTMLDivElement>());
  // Pointer handlers run between renders, so the live drag is mirrored in a
  // ref: a fast move+up must commit the frame the pointer actually reached,
  // not the one React last rendered.
  const dragRef = useRef<LaneDrag | null>(null);
  const pendingFocus = useRef<{ rowKey: string; frame: number } | null>(null);
  const suppressLaneClick = useRef(false);

  const setDragState = (next: LaneDrag | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  // Escape cancels a live drag wherever focus is: the pointer is captured by
  // the dot, but the key press is not guaranteed to reach it. Capture phase
  // because the app-wide shortcut listener (also on window) maps Escape to
  // deselectAll and was registered first; a bubble listener would run after
  // it, when the track selection may already be gone.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [dragging]);

  // A committed move unmounts the dot at the old frame; put focus back on the
  // moved one so arrow-key stepping continues from where the drag left it.
  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    dotRefs.current.get(dotKey(target.rowKey, target.frame))?.focus();
  });

  // A drag whose source dot disappeared (undo, an agent edit, a changed
  // selection) has no pointer capture left to release: the unmounted button
  // never delivers a terminal pointer event, so the stale drag would block
  // every later gesture until Escape. Neighbour-only changes keep it alive.
  useEffect(() => {
    const current = dragRef.current;
    if (!current) return;
    if (timelineLaneDragSourceExists(rows, current.rowKey, current.fromFrame)) return;
    dragRef.current = null;
    setDrag(null);
  }, [rows]);

  if (rows.length === 0) return null;

  const selectDot = (key: string, frame: number) => {
    setSelected({ rowKey: key, frame });
    dotRefs.current.get(dotKey(key, frame))?.focus();
  };

  /** Select a surviving dot after an edit and put focus on it once it renders. */
  const focusSelected = (key: string, frame: number | undefined) => {
    if (frame === undefined) {
      pendingFocus.current = null;
      setSelected(null);
      return;
    }
    setSelected({ rowKey: key, frame });
    pendingFocus.current = { rowKey: key, frame };
  };

  const addKeyframeAt = (row: TimelineLaneRow, frame: number) => {
    const plan = planAddLaneKeyframe(row.lane, frame);
    if (!plan) return;
    commitLaneTrack(controller, row.clipId, row.lane, plan.next, plan.label);
    focusSelected(timelineLaneRowKey(row), plan.selection);
  };

  /** Insert at the playhead, clamped into the lane range; selection follows. */
  const insertKeyframeAtPlayhead = (row: TimelineLaneRow) => {
    const plan = planInsertLaneKeyframeAtPlayhead(row.lane, playhead, row.range);
    if (!plan) return;
    commitLaneTrack(controller, row.clipId, row.lane, plan.next, plan.label);
    focusSelected(timelineLaneRowKey(row), plan.selection);
  };

  const removeKeyframeAt = (row: TimelineLaneRow, frame: number) => {
    const plan = planRemoveLaneKeyframe(row.lane, frame);
    if (!plan) return;
    commitLaneTrack(controller, row.clipId, row.lane, plan.next, plan.label);
    focusSelected(timelineLaneRowKey(row), plan.selection);
  };

  const startDrag = (
    event: React.PointerEvent<HTMLElement>,
    row: TimelineLaneRow,
    frame: number,
  ) => {
    if (locked || event.button !== 0 || event.altKey || dragRef.current) return;
    const key = timelineLaneRowKey(row);
    const dot = dotRefs.current.get(dotKey(key, frame));
    if (!dot) return;
    // Keep the dot focused (and any text unselected): the default action of a
    // pointerdown on the lane would blur it, and Escape/arrows need it.
    event.preventDefault();
    setDragState({
      rowKey: key,
      pointerId: event.pointerId,
      fromFrame: frame,
      toFrame: frame,
    });
    setSelected({ rowKey: key, frame });
    dot.focus();
    dot.setPointerCapture(event.pointerId);
  };

  const onLanePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    row: TimelineLaneRow,
  ) => {
    if (locked || event.button !== 0 || event.altKey || dragRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const frame = grabKeyframeAtX(
      row.lane.track,
      event.clientX - rect.left,
      row.range,
      rect.width,
      KEYFRAME_GRAB_RADIUS_PX,
    );
    if (frame !== undefined) startDrag(event, row, frame);
  };

  const onDotPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
    row: TimelineLaneRow,
  ) => {
    const current = dragRef.current;
    const key = timelineLaneRowKey(row);
    if (!current || current.rowKey !== key || current.pointerId !== event.pointerId) return;
    const rect = laneRefs.current.get(key)?.getBoundingClientRect();
    if (!rect) return;
    const toFrame = dragKeyframeTargetFrame(
      row.lane.track,
      current.fromFrame,
      event.clientX - rect.left,
      row.range,
      rect.width,
    );
    if (toFrame !== current.toFrame) setDragState({ ...current, toFrame });
  };

  const finishDrag = (
    event: React.PointerEvent<HTMLButtonElement>,
    row: TimelineLaneRow,
    commit: boolean,
  ) => {
    const current = dragRef.current;
    const key = timelineLaneRowKey(row);
    if (!current || current.rowKey !== key || current.pointerId !== event.pointerId) return;
    setDragState(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // The track can change under a held pointer; re-clamp the stored
    // destination against the neighbours as they stand now so a commit can
    // never cross them.
    const toFrame = clampKeyframeFrame(row.lane.track, current.fromFrame, current.toFrame, row.range);
    // A lock applied mid-gesture must also stop the commit.
    if (!commit || locked) return;
    if (toFrame === current.fromFrame) return;
    suppressLaneClick.current = true;
    const plan = planMoveLaneKeyframe(row.lane, current.fromFrame, toFrame);
    if (plan) commitLaneTrack(controller, row.clipId, row.lane, plan.next, plan.label);
    setSelected({ rowKey: key, frame: toFrame });
    pendingFocus.current = { rowKey: key, frame: toFrame };
  };

  const onDotKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    row: TimelineLaneRow,
    frame: number,
  ) => {
    if (locked) {
      // Inert, but the editing keys must not fall through to the window
      // shortcuts (delete clip / step playhead) while a locked dot is focused.
      if (
        event.key === 'Delete'
        || event.key === 'Backspace'
        || event.key === 'ArrowLeft'
        || event.key === 'ArrowRight'
        || event.key === 'Insert'
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    // Insert adds at the playhead, mirroring the Inspector: a dot is the
    // only focusable target and has no clicked frame of its own.
    if (event.key === 'Insert') {
      event.preventDefault();
      event.stopPropagation();
      insertKeyframeAtPlayhead(row);
      return;
    }
    // Delete/Backspace mirror Alt+click.
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      // A dragged dot can be deleted mid-gesture; it unmounts, so its
      // onLostPointerCapture never runs and the drag would stay set.
      const current = dragRef.current;
      if (current && current.rowKey === timelineLaneRowKey(row) && current.fromFrame === frame) {
        setDragState(null);
      }
      swallowDeleteRepeats();
      removeKeyframeAt(row, frame);
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    // The timeline's window-level shortcut listener maps arrows to playhead
    // stepping and does not check defaultPrevented; keep the event from
    // reaching it.
    event.stopPropagation();
    const next = stepKeyframeFrame(
      row.lane.track,
      frame,
      event.key === 'ArrowRight' ? 1 : -1,
    );
    if (next !== undefined) selectDot(timelineLaneRowKey(row), next);
  };

  const onLaneClick = (event: React.MouseEvent<HTMLDivElement>, row: TimelineLaneRow) => {
    if (locked) return;
    if (suppressLaneClick.current) {
      suppressLaneClick.current = false;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const frame = nearestKeyframeToX(
      row.lane.track,
      event.clientX - rect.left,
      row.range,
      rect.width,
    );
    if (frame !== undefined) selectDot(timelineLaneRowKey(row), frame);
  };

  /**
   * Double-click on lane space adds at the snapped frame. A dot stops its own
   * double-click from bubbling, so this only fires on empty space (the exact
   * frame is still re-checked by the plan).
   */
  const onLaneDoubleClick = (event: React.MouseEvent<HTMLDivElement>, row: TimelineLaneRow) => {
    if (locked) return;
    const rect = event.currentTarget.getBoundingClientRect();
    addKeyframeAt(row, laneXToFrame(event.clientX - rect.left, row.range, rect.width));
  };

  return (
    <div data-timeline-keyframe-lanes className="select-none">
      {rows.map((row) => {
        const key = timelineLaneRowKey(row);
        const rect = timelineLaneRect(row.range, viewport.scrollFrame, viewport.pixelsPerFrame);
        const valueRange = laneValueRange(row.lane.track);
        const first = frameToLaneFraction(row.lane.track[0]!.frame, row.range);
        const last = frameToLaneFraction(
          row.lane.track[row.lane.track.length - 1]!.frame,
          row.range,
        );
        const activeDrag = drag && drag.rowKey === key ? drag : null;
        return (
          <div
            key={key}
            role="group"
            aria-label={t('{lane} keyframe lane for {clip}', { lane: laneLabelText(row.lane.label, t), clip: row.clipLabel })}
            aria-description={t('Click a keyframe dot to select it; drag moves it; double-click empty lane space adds a keyframe; Alt+click or Delete removes it; Insert on a selected dot adds a keyframe at the playhead.')}
            data-timeline-lane={key}
            className={`relative h-5 overflow-hidden bg-surface-0/40 ${locked ? 'opacity-50' : ''}`}
          >
            <div
              ref={(element) => {
                if (element) laneRefs.current.set(key, element);
                else laneRefs.current.delete(key);
              }}
              data-lane-add-hint
              title={locked ? t('Track locked') : t('Double-click to add a keyframe at the clicked frame; Insert on a selected dot adds at the playhead')}
              className={`absolute inset-y-0 select-none rounded-sm bg-surface-1 ${locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}
              style={{ left: `${rect.left}px`, width: `${rect.width}px` }}
              onClick={(event) => onLaneClick(event, row)}
              onDoubleClick={(event) => onLaneDoubleClick(event, row)}
              onPointerDown={(event) => onLanePointerDown(event, row)}
            >
              <div
                aria-hidden
                className="pointer-events-none absolute top-1/2 h-px -translate-y-1/2 bg-accent/25"
                style={{ left: `${first * 100}%`, width: `${(last - first) * 100}%` }}
              />
              {row.lane.track.map((point) => {
                const isSelected = selected?.rowKey === key && selected.frame === point.frame;
                const dragged = activeDrag?.fromFrame === point.frame;
                const displayFrame = dragged ? activeDrag.toFrame : point.frame;
                const value = row.lane.formatValue(point.value);
                return (
                  <button
                    key={point.frame}
                    ref={(element) => {
                      if (element) dotRefs.current.set(dotKey(key, point.frame), element);
                      else dotRefs.current.delete(dotKey(key, point.frame));
                    }}
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (locked) return;
                      // Alt+click removes without dragging (the pointerdown
                      // guard leaves the gesture alone when Alt is held).
                      if (event.altKey) {
                        event.preventDefault();
                        removeKeyframeAt(row, point.frame);
                        return;
                      }
                      // A drag's trailing click is not a selection: the
                      // pointerdown already selected the dot, and the dot may
                      // have moved since. Keyboard activation (detail 0) still
                      // selects.
                      suppressLaneClick.current = false;
                      if (event.detail > 0) return;
                      setSelected({ rowKey: key, frame: point.frame });
                    }}
                    onDoubleClick={(event) => {
                      // Double-click is an add gesture for empty lane space
                      // only; a dot must not bubble one to the lane.
                      event.stopPropagation();
                    }}
                    onPointerDown={(event) => {
                      if (event.altKey) return;
                      startDrag(event, row, point.frame);
                    }}
                    onPointerMove={(event) => onDotPointerMove(event, row)}
                    onPointerUp={(event) => finishDrag(event, row, true)}
                    onPointerCancel={(event) => finishDrag(event, row, false)}
                    onLostPointerCapture={(event) => {
                      const current = dragRef.current;
                      if (current && current.pointerId === event.pointerId) setDragState(null);
                    }}
                    onKeyDown={(event) => onDotKeyDown(event, row, point.frame)}
                    aria-label={t('{lane} keyframe at frame {frame}, {value}', { lane: laneLabelText(row.lane.label, t), frame: point.frame, value })}
                    aria-pressed={isSelected}
                    aria-disabled={locked ? 'true' : undefined}
                    aria-keyshortcuts="Delete Backspace Insert"
                    aria-description={t('Alt+click or press Delete to remove this keyframe; press Insert to add a keyframe at the playhead.')}
                    title={t('Frame {frame}: {value} - Alt+click or Delete to remove; Insert adds at the playhead', { frame: displayFrame, value: row.lane.formatValue(point.value) })}
                    data-timeline-lane-dot={`${row.lane.id}:${point.frame}`}
                    data-dragging={dragged ? 'true' : undefined}
                    className={`absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 touch-none rounded-full border transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      isSelected
                        ? 'border-accent bg-accent ring-1 ring-accent/50'
                        : 'border-surface-4 bg-accent-muted hover:bg-accent'
                    }`}
                    style={{
                      left: `${frameToLaneFraction(displayFrame, row.range) * 100}%`,
                      top: `${LANE_CURVE_INSET_PX
                        + valueToLaneY(point.value, valueRange, LANE_CURVE_HEIGHT_PX)}px`,
                    }}
                  />
                );
              })}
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
  const t = useTranslation();
  if (rows.length === 0) return null;

  return (
    <div data-timeline-lane-labels>
      {rows.map((row) => (
        <div
          key={timelineLaneRowKey(row)}
          title={t('{clip} · {lane}', { clip: row.clipLabel, lane: laneLabelText(row.lane.label, t) })}
          data-timeline-lane-label={timelineLaneRowKey(row)}
          className="flex h-5 items-center bg-surface-2 px-1.5"
        >
          <span className="w-full truncate text-[9px] text-text-muted">{laneLabelText(row.lane.label, t)}</span>
        </div>
      ))}
    </div>
  );
}
