/**
 * Keyframe lanes (upstream #535-541 "visual lane editor", slices 1-2).
 *
 * A compact, Inspector-local view of the selected clip's active keyframe
 * tracks: one mini-lane per non-empty track (motion axes, opacity, volume),
 * all sharing one frame range so the tracks line up, with a dot per keyframe
 * and a marker for the playhead. The strip is horizontally scrollable and
 * zoomable; at 1x it fits the clip's range to the available width.
 *
 * Slice 1 is read+select: clicking a dot selects it (highlight plus a
 * frame/value readout) and arrow keys step selection between a lane's dots.
 * Clicking empty lane space selects the nearest keyframe rather than seeking:
 * the Inspector's neighbouring controls do not seek on click, and the lane
 * must not quietly introduce a playhead gesture the rest of the panel does not
 * have. Seeking stays with the timeline ruler, which already owns it.
 *
 * Slice 2 adds horizontal drag. Pointerdown grabs the nearest dot within a
 * small radius, the dot follows the pointer (snapped to whole frames, clamped
 * between its neighbours and the shared range), and pointerup commits the move
 * as ONE undo step through the track's existing writer. The preview is local
 * state rather than a staged project edit - only the dot moves - so Escape or
 * pointercancel simply drops it and no preview frame can be left on the
 * project. Values are untouched: vertical editing is not part of this slice.
 *
 * Slice 3 adds a per-lane curve view toggle (dots stay the default). The curve
 * maps frames to the same x as the dots and values to y across the track's own
 * min/max, sampling each segment through the shared playback easing; the flat
 * runs before the first and after the last keyframe match the evaluator's
 * clamp. Dots stay rendered and selectable on the curve, but dragging is a
 * dots-view gesture: in curve view a click only selects the nearest keyframe.
 * The view mode is component-local (session only) and never touches project
 * schema. Vertical editing and dragging in curve view remain for later slices.
 *
 * Slice 4 adds keyframes from the lane. Double-clicking lane space adds a
 * point at the snapped frame with the track's evaluated value there
 * (`evaluateMotion`, including its clamp beyond the ends), so the curve passes
 * through the same value it did before the click instead of jumping. Alt+click
 * on a dot - or Delete/Backspace while it is focused - removes that point;
 * Insert adds at the playhead for keyboard users. Each edit is ONE undo entry
 * through the track's existing writer, and removing the last point deletes the
 * track field (the opacity writer, which requires two points, clears instead).
 */

import React, { useEffect, useRef, useState } from 'react';
import { useTimelineStore } from '../store/timeline';
import type { Clip } from '../../shared/types/project';
import { sanitizeMotion, type MotionTrack } from '../../shared/media/motion';
import { sanitizeVolumeKeyframes } from '../../shared/audio/volume-keyframes';
import {
  KEYFRAME_GRAB_RADIUS_PX,
  LANE_ZOOM_STEPS,
  addKeyframeToTrack,
  clampKeyframeFrame,
  dragKeyframeTargetFrame,
  frameToLaneFraction,
  grabKeyframeAtX,
  laneCurvePolyline,
  laneRange,
  laneValueAtFrame,
  laneValueRange,
  laneXToFrame,
  moveKeyframeInTrack,
  nearestKeyframeFrame,
  nearestKeyframeToX,
  nextLaneZoom,
  removeKeyframeFromTrack,
  stepKeyframeFrame,
  valueToLaneY,
} from '../lib/keyframe-lane';

interface LaneSpec {
  id: string;
  label: string;
  track: MotionTrack;
  formatValue: (value: number) => string;
}

/** Per-lane presentation, session-local: dots are the default view. */
type LaneView = 'dots' | 'curve';

/**
 * The lane row is h-5 (20 px) and a dot is h-2 (8 px). The curve and the dots
 * are inset by half a dot so an extreme value cannot centre a dot on the row
 * boundary, where the neighbouring lane's dot would cover it and steal clicks.
 */
const LANE_HEIGHT_PX = 20;
const LANE_DOT_SIZE_PX = 8;
const LANE_CURVE_INSET_PX = LANE_DOT_SIZE_PX / 2;
const LANE_CURVE_HEIGHT_PX = LANE_HEIGHT_PX - 2 * LANE_CURVE_INSET_PX;

interface LaneDrag {
  laneId: string;
  /** The pointer that owns the gesture; other pointers are ignored. */
  pointerId: number;
  /** Frame the grabbed dot had when the drag started; its identity. */
  fromFrame: number;
  /** Frame the pointer is over now, after snapping and clamping. */
  toFrame: number;
}

const dotKey = (laneId: string, frame: number) => `${laneId}:${frame}`;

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
  // The controller object, not an extracted method: controller methods are
  // prototype methods and lose `this` when called detached.
  const controller = useTimelineStore((s) => s.controller);
  const [zoom, setZoom] = useState(1);
  const [laneViews, setLaneViews] = useState<Record<string, LaneView>>({});
  const [selected, setSelected] = useState<{ laneId: string; frame: number } | null>(null);
  const [drag, setDrag] = useState<LaneDrag | null>(null);
  const dotRefs = useRef(new Map<string, HTMLButtonElement>());
  const laneRefs = useRef(new Map<string, HTMLDivElement>());
  // Pointer handlers run between renders, so the live drag is mirrored in a
  // ref: a fast move+up must commit the frame the pointer actually reached,
  // not the one React last rendered.
  const dragRef = useRef<LaneDrag | null>(null);
  const pendingFocus = useRef<{ laneId: string; frame: number } | null>(null);
  const suppressLaneClick = useRef(false);

  const setDragState = (next: LaneDrag | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  // Escape cancels a live drag wherever focus is: the pointer is captured by
  // the dot, but the key press is not guaranteed to reach it. Capture phase
  // because the app-wide shortcut listener (also on window) maps Escape to
  // deselectAll and was registered first; a bubble listener would run after
  // it, when the Inspector is already being torn down.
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
    dotRefs.current.get(dotKey(target.laneId, target.frame))?.focus();
  });

  if (!clip) return null;

  const lanes = lanesForClip(clip);
  if (lanes.length === 0) return null;

  const range = laneRange(
    clip.startFrame,
    clip.durationFrames,
    lanes.map((lane) => lane.track),
  );
  const playheadVisible = playhead >= range.start && playhead <= range.end;

  const selectedLane = selected ? lanes.find((lane) => lane.id === selected.laneId) : undefined;
  // During a drag the readout follows the preview frame while still showing
  // the dragged point's value (values do not move in this slice).
  const previewFrame = selected && drag && drag.laneId === selected.laneId
    && drag.fromFrame === selected.frame
    ? drag.toFrame
    : selected?.frame;
  const selectedPoint = selected
    ? selectedLane?.track.find((point) => point.frame === selected.frame)
    : undefined;

  const selectKeyframe = (laneId: string, frame: number) => {
    setSelected({ laneId, frame });
    dotRefs.current.get(dotKey(laneId, frame))?.focus();
  };

  const laneView = (laneId: string): LaneView => laneViews[laneId] ?? 'dots';

  /** Drop an in-flight drag without committing it. */
  const cancelDrag = (laneId: string) => {
    const current = dragRef.current;
    if (!current || current.laneId !== laneId) return;
    const dot = dotRefs.current.get(dotKey(laneId, current.fromFrame));
    if (dot?.hasPointerCapture(current.pointerId)) {
      dot.releasePointerCapture(current.pointerId);
    }
    setDragState(null);
  };

  const toggleLaneView = (laneId: string) => {
    const next = laneView(laneId) === 'dots' ? 'curve' : 'dots';
    // A drag is a dots-view gesture: switching the lane to curve mid-gesture
    // would keep the preview moving and could commit on release in a view
    // that cannot drag. Switching back to dots leaves the drag alone.
    if (next === 'curve') cancelDrag(laneId);
    setLaneViews((current) => ({ ...current, [laneId]: next }));
  };

  const onLaneClick = (event: React.MouseEvent<HTMLDivElement>, lane: LaneSpec) => {
    if (suppressLaneClick.current) {
      suppressLaneClick.current = false;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const frame = nearestKeyframeToX(
      lane.track,
      event.clientX - rect.left,
      range,
      rect.width,
    );
    if (frame !== undefined) selectKeyframe(lane.id, frame);
  };

  /**
   * Double-click on lane space adds at the snapped frame. A dot stops its own
   * double-click from bubbling, so this only fires on empty space (the exact
   * frame is still re-checked by addKeyframeAt).
   */
  const onLaneDoubleClick = (event: React.MouseEvent<HTMLDivElement>, lane: LaneSpec) => {
    const rect = event.currentTarget.getBoundingClientRect();
    addKeyframeAt(lane, laneXToFrame(event.clientX - rect.left, range, rect.width));
  };

  /**
   * Commit one track edit through the track's existing writer, so the track
   * type is preserved and the whole edit is one undo entry: motion and volume
   * go through `applyClipProperties` (one command per call), opacity through
   * `setClipOpacityTrack` (which sanitizes and refuses no-ops).
   *
   * An empty track means "clear": motion/volume delete the field, while opacity
   * submits [] because its writer refuses tracks shorter than two points. The
   * one-point remainder after removing from a two-point opacity track clears
   * for the same reason.
   */
  const commitTrack = (lane: LaneSpec, next: MotionTrack, label: string) => {
    if (lane.id === 'opacity') {
      controller.setClipOpacityTrack(clipId, effectiveTrack(lane, next));
      return;
    }
    if (next.length === 0) {
      controller.applyClipProperties([clipId], label, (draft) => {
        switch (lane.id) {
          case 'x': delete draft.motionX; break;
          case 'y': delete draft.motionY; break;
          case 'r': delete draft.motionRot; break;
          case 'sx': delete draft.motionScaleX; break;
          case 'sy': delete draft.motionScaleY; break;
          case 'volume': delete draft.volumeDb; break;
        }
        return true;
      });
      return;
    }
    // The sanitizers are the same gate the agent-facing writers use. A
    // one-point track is legal in the Inspector and the sanitizer refuses
    // tracks shorter than two, so keep it in that case.
    const sanitized = lane.id === 'volume'
      ? sanitizeVolumeKeyframes(next) ?? next
      : sanitizeMotion(next) ?? next;
    controller.applyClipProperties([clipId], label, (draft) => {
      switch (lane.id) {
        case 'x': draft.motionX = sanitized; break;
        case 'y': draft.motionY = sanitized; break;
        case 'r': draft.motionRot = sanitized; break;
        case 'sx': draft.motionScaleX = sanitized; break;
        case 'sy': draft.motionScaleY = sanitized; break;
        case 'volume': draft.volumeDb = sanitized; break;
      }
      return true;
    });
  };

  /**
   * The points a writer actually commits for `next`: the opacity writer clears
   * anything shorter than two points, so selection has to follow the same rule
   * or it would point at a dot the clear just removed.
   */
  const effectiveTrack = (lane: LaneSpec, next: MotionTrack): MotionTrack =>
    lane.id === 'opacity' && next.length < 2 ? [] : next;

  const commitMove = (lane: LaneSpec, fromFrame: number, toFrame: number) => {
    const next = moveKeyframeInTrack(lane.track, fromFrame, toFrame);
    if (!next) return;
    commitTrack(lane, next, `Move ${lane.label} keyframe`);
  };

  /** Select a surviving dot after an edit and put focus on it once it renders. */
  const focusSelected = (laneId: string, frame: number | undefined) => {
    if (frame === undefined) {
      pendingFocus.current = null;
      setSelected(null);
      return;
    }
    setSelected({ laneId, frame });
    pendingFocus.current = { laneId, frame };
  };

  /**
   * Add a point at `frame` capturing the evaluated value, so the curve does
   * not jump. An occupied frame is a no-op: double-clicking a dot must not
   * silently rewrite its value or easing.
   */
  const addKeyframeAt = (lane: LaneSpec, frame: number) => {
    if (lane.track.some((point) => point.frame === frame)) return;
    const value = laneValueAtFrame(lane.track, frame);
    commitTrack(lane, addKeyframeToTrack(lane.track, frame, value), `Add ${lane.label} keyframe`);
    focusSelected(lane.id, frame);
  };

  /** Remove the point at `frame`, moving selection to the nearest survivor. */
  const removeKeyframeAt = (lane: LaneSpec, frame: number) => {
    const next = removeKeyframeFromTrack(lane.track, frame);
    if (!next) return;
    commitTrack(lane, next, `Remove ${lane.label} keyframe`);
    focusSelected(lane.id, nearestKeyframeFrame(effectiveTrack(lane, next), frame));
  };

  const startDrag = (
    event: React.PointerEvent<HTMLElement>,
    lane: LaneSpec,
    frame: number,
  ) => {
    if (event.button !== 0 || event.altKey || dragRef.current) return;
    const dot = dotRefs.current.get(dotKey(lane.id, frame));
    if (!dot) return;
    // Keep the dot focused (and any text unselected): the default action of a
    // pointerdown on the lane would blur it, and Escape/arrows need it.
    event.preventDefault();
    setDragState({ laneId: lane.id, pointerId: event.pointerId, fromFrame: frame, toFrame: frame });
    setSelected({ laneId: lane.id, frame });
    dot.focus();
    dot.setPointerCapture(event.pointerId);
  };

  const onLanePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    lane: LaneSpec,
  ) => {
    if (event.button !== 0 || event.altKey || dragRef.current) return;
    // Dragging is a dots-view gesture; the curve view is select-only in this
    // slice, so a pointerdown there must not start a move.
    if (laneView(lane.id) === 'curve') return;
    const rect = event.currentTarget.getBoundingClientRect();
    const frame = grabKeyframeAtX(
      lane.track,
      event.clientX - rect.left,
      range,
      rect.width,
      KEYFRAME_GRAB_RADIUS_PX,
    );
    if (frame !== undefined) startDrag(event, lane, frame);
  };

  const onDotPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
    lane: LaneSpec,
  ) => {
    const current = dragRef.current;
    if (!current || current.laneId !== lane.id || current.pointerId !== event.pointerId) return;
    const rect = laneRefs.current.get(lane.id)?.getBoundingClientRect();
    if (!rect) return;
    const toFrame = dragKeyframeTargetFrame(
      lane.track,
      current.fromFrame,
      event.clientX - rect.left,
      range,
      rect.width,
    );
    if (toFrame !== current.toFrame) setDragState({ ...current, toFrame });
  };

  const finishDrag = (
    event: React.PointerEvent<HTMLButtonElement>,
    lane: LaneSpec,
    commit: boolean,
  ) => {
    const current = dragRef.current;
    if (!current || current.laneId !== lane.id || current.pointerId !== event.pointerId) return;
    setDragState(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // The track can change under a held pointer; re-clamp the stored
    // destination against the neighbours as they stand now so a commit can
    // never cross them.
    const toFrame = clampKeyframeFrame(lane.track, current.fromFrame, current.toFrame, range);
    if (!commit || toFrame === current.fromFrame) return;
    suppressLaneClick.current = true;
    commitMove(lane, current.fromFrame, toFrame);
    setSelected({ laneId: lane.id, frame: toFrame });
    pendingFocus.current = { laneId: lane.id, frame: toFrame };
  };

  /**
   * Swallow the remaining Delete/Backspace key repeats until keyup after a dot
   * removal. When the removal leaves no dot to focus, the focused button
   * unmounts and the repeats would fall through to the window shortcut
   * handler, which deletes the selected clip. Registered imperatively rather
   * than in an effect because the worst case unmounts this whole component,
   * so an effect cleanup would remove the guard exactly when it is needed.
   */
  const swallowDeleteRepeats = () => {
    let active = true;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!active || (event.key !== 'Delete' && event.key !== 'Backspace')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return;
      active = false;
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
  };

  const onDotKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    lane: LaneSpec,
    frame: number,
  ) => {
    // Delete/Backspace mirror Alt+click; Insert is the keyboard add, at the
    // playhead (clamped into the shared range) because a dot is the only
    // focusable target and has no "clicked frame" of its own.
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      // A dragged dot can be deleted mid-gesture; it unmounts, so its
      // onLostPointerCapture never runs and the drag would stay set.
      const current = dragRef.current;
      if (current && current.laneId === lane.id && current.fromFrame === frame) {
        setDragState(null);
      }
      swallowDeleteRepeats();
      removeKeyframeAt(lane, frame);
      return;
    }
    if (event.key === 'Insert') {
      event.preventDefault();
      event.stopPropagation();
      addKeyframeAt(lane, Math.min(range.end, Math.max(range.start, Math.round(playhead))));
      return;
    }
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
            {/* Matches the per-lane view toggle so the range labels stay
                aligned with the lane edges. */}
            <span className="w-7 shrink-0" />
          </div>

          {lanes.map((lane) => {
            const first = frameToLaneFraction(lane.track[0]!.frame, range);
            const last = frameToLaneFraction(lane.track[lane.track.length - 1]!.frame, range);
            const view = laneView(lane.id);
            const isCurve = view === 'curve';
            const valueRange = isCurve ? laneValueRange(lane.track) : undefined;
            return (
              <div
                key={lane.id}
                className="flex items-center gap-1"
                data-keyframe-lane={lane.id}
                data-lane-view={view}
              >
                <span
                  className="w-14 shrink-0 truncate text-[9px] text-text-secondary"
                  title={lane.label}
                >
                  {lane.label}
                </span>
                <div
                  ref={(element) => {
                    if (element) laneRefs.current.set(lane.id, element);
                    else laneRefs.current.delete(lane.id);
                  }}
                  role="group"
                  aria-label={`${lane.label} keyframe lane`}
                  aria-description="Double-click empty lane space to add a keyframe at the clicked frame; Alt+click a keyframe dot to remove it."
                  title="Double-click to add a keyframe at the clicked frame"
                  data-lane-add-hint
                  className="relative h-5 flex-1 cursor-pointer select-none rounded-sm bg-surface-1"
                  onClick={(event) => onLaneClick(event, lane)}
                  onDoubleClick={(event) => onLaneDoubleClick(event, lane)}
                  onPointerDown={(event) => onLanePointerDown(event, lane)}
                >
                  {isCurve ? (
                    // Eased value curve: same frame->x as the dots, values
                    // normalized to the track's own span. The polyline is
                    // sampled through the shared playback easing, flat outside
                    // the first/last keyframe.
                    <svg
                      aria-hidden
                      data-lane-curve={lane.id}
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="pointer-events-none absolute inset-x-0 w-full"
                      style={{ top: LANE_CURVE_INSET_PX, height: LANE_CURVE_HEIGHT_PX }}
                    >
                      <polyline
                        points={laneCurvePolyline(lane.track, range, valueRange)}
                        fill="none"
                        strokeWidth={1.5}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        vectorEffect="non-scaling-stroke"
                        className="stroke-accent"
                      />
                    </svg>
                  ) : (
                    // Segment spine between the first and last keyframe.
                    <div
                      aria-hidden
                      className="pointer-events-none absolute top-1/2 h-px -translate-y-1/2 bg-accent/25"
                      style={{ left: `${first * 100}%`, width: `${(last - first) * 100}%` }}
                    />
                  )}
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
                    const draggedFrame = drag && drag.laneId === lane.id && drag.fromFrame === point.frame
                      ? drag.toFrame
                      : undefined;
                    const displayFrame = draggedFrame ?? point.frame;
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
                          // Alt+click removes without dragging (the pointerdown
                          // guard leaves the gesture alone when Alt is held).
                          if (event.altKey) {
                            event.preventDefault();
                            removeKeyframeAt(lane, point.frame);
                            return;
                          }
                          // In dots view a drag's trailing click is not a
                          // selection: the pointerdown already selected the
                          // dot, and the dot may have moved since (keyboard
                          // activation, detail 0, still selects). Curve view
                          // has no drag, so a click there is the selection.
                          suppressLaneClick.current = false;
                          if (!isCurve && event.detail > 0) return;
                          if (isCurve) selectKeyframe(lane.id, point.frame);
                          else setSelected({ laneId: lane.id, frame: point.frame });
                        }}
                        onDoubleClick={(event) => {
                          // Double-click is an add gesture for empty lane
                          // space only; a dot must not bubble one to the lane.
                          event.stopPropagation();
                        }}
                        onPointerDown={(event) => {
                          if (!isCurve && !event.altKey) startDrag(event, lane, point.frame);
                        }}
                        onPointerMove={(event) => onDotPointerMove(event, lane)}
                        onPointerUp={(event) => finishDrag(event, lane, true)}
                        onPointerCancel={(event) => finishDrag(event, lane, false)}
                        onLostPointerCapture={(event) => {
                          const current = dragRef.current;
                          if (current && current.pointerId === event.pointerId) setDragState(null);
                        }}
                        onKeyDown={(event) => onDotKeyDown(event, lane, point.frame)}
                        aria-label={`${lane.label} keyframe at frame ${point.frame}, ${value}`}
                        aria-pressed={isSelected}
                        aria-keyshortcuts="Delete Backspace"
                        aria-description="Alt+click or press Delete to remove this keyframe."
                        title={`Frame ${displayFrame}: ${value} - Alt+click or Delete to remove`}
                        data-keyframe-dot={`${lane.id}:${point.frame}`}
                        data-dragging={draggedFrame !== undefined ? 'true' : undefined}
                        className={`absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 touch-none rounded-full border transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          isSelected
                            ? 'border-accent bg-accent ring-1 ring-accent/50'
                            : 'border-surface-4 bg-accent-muted hover:bg-accent'
                        }`}
                        style={{
                          left: `${frameToLaneFraction(displayFrame, range) * 100}%`,
                          // Dots sit on the centre line in dots view and on
                          // their value in curve view, inset like the curve
                          // (inline top overrides the top-1/2 class).
                          ...(valueRange
                            ? {
                                top: `${LANE_CURVE_INSET_PX
                                  + valueToLaneY(point.value, valueRange, LANE_CURVE_HEIGHT_PX)}px`,
                              }
                            : {}),
                        }}
                      />
                    );
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => toggleLaneView(lane.id)}
                  aria-label={`${lane.label} lane curve view`}
                  aria-pressed={isCurve}
                  data-lane-view-toggle={lane.id}
                  className={`w-7 shrink-0 whitespace-nowrap rounded border border-surface-4 px-0.5 py-0.5 text-center text-[8px] leading-none transition ${
                    isCurve
                      ? 'bg-surface-3 text-text-primary'
                      : 'text-text-secondary hover:bg-white/10 hover:text-text-primary'
                  }`}
                >
                  curve
                </button>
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
          <span>frame {previewFrame ?? selectedPoint.frame}</span>
          <span>{selectedLane.formatValue(selectedPoint.value)}</span>
        </div>
      ) : (
        <p className="text-[10px] text-text-muted">
          Click a dot to select a keyframe; ←/→ steps between dots; drag moves in dots view; double-click a lane adds at that frame; Alt+click or Delete removes; Insert adds at the playhead.
        </p>
      )}
    </div>
  );
}
