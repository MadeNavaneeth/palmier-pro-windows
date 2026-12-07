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
 * clamp. Dots stay rendered and selectable on the curve. The view mode is
 * component-local (session only) and never touches project schema.
 *
 * Slice 4 adds keyframes from the lane. Double-clicking lane space adds a
 * point at the snapped frame with the track's evaluated value there
 * (`evaluateMotion`, including its clamp beyond the ends), so the curve passes
 * through the same value it did before the click instead of jumping. Alt+click
 * on a dot - or Delete/Backspace while it is focused - removes that point;
 * Insert adds at the playhead for keyboard users. Each edit is ONE undo entry
 * through the track's existing writer, and removing the last point deletes the
 * track field (the opacity writer, which requires two points, clears instead).
 *
 * Slice 5 adds dragging in curve view: pointerdown grabs the nearest dot in
 * two dimensions (frame->x and value->y) within the same grab radius as dots
 * view. Horizontal movement follows the dots-view rules exactly (snap to
 * whole frames, clamp between neighbours and the shared range, never swap);
 * vertical movement edits the grabbed point's value by inverting the curve's
 * y mapping from the pointer's delta since pointerdown - grabbing a dot
 * off-centre keeps that offset, and a horizontal-only drag leaves the value
 * exactly as it was - quantized to four decimals. The value range is the same
 * one the resting curve draws with, captured at drag start so the lane cannot
 * re-normalize under the pointer, with a flat track's window kept inside the
 * lane's domain (opacity 0..1, volume dB range, positive title text size); a
 * frame-only move keeps the point's current value, and the curve rescales from
 * the committed values on release. The preview is local (dot and
 * curve only), Escape or pointercancel drops it, and pointerup commits frame
 * and value as ONE undo entry through the track's existing writer.
 */

import React, { useEffect, useRef, useState } from 'react';
import { useTimelineStore } from '../store/timeline';
import { sanitizeMotion, type MotionTrack } from '../../shared/media/motion';
import { sanitizeVolumeKeyframes } from '../../shared/audio/volume-keyframes';
import {
  KEYFRAME_GRAB_RADIUS_PX,
  LANE_CURVE_HEIGHT_PX,
  LANE_CURVE_INSET_PX,
  LANE_ZOOM_STEPS,
  addKeyframeToTrack,
  clampKeyframeFrame,
  dragCurveKeyframeTarget,
  dragKeyframeInTrack,
  dragKeyframeTargetFrame,
  frameToLaneFraction,
  grabCurveKeyframeAt,
  grabKeyframeAtX,
  laneCurvePolyline,
  laneDragValueRange,
  laneRange,
  laneValueAtFrame,
  laneXToFrame,
  moveKeyframeInTrack,
  nearestKeyframeFrame,
  nearestKeyframeToX,
  nextLaneZoom,
  removeKeyframeFromTrack,
  stepKeyframeFrame,
  lanesForClip,
  valueToLaneY,
  type LaneSpec,
  type LaneValueRange,
} from '../lib/keyframe-lane';

/** Per-lane presentation, session-local: dots are the default view. */
type LaneView = 'dots' | 'curve';

interface LaneDrag {
  laneId: string;
  /** The pointer that owns the gesture; other pointers are ignored. */
  pointerId: number;
  /** Frame the grabbed dot had when the drag started; its identity. */
  fromFrame: number;
  /**
   * Pointer y inside the curve box at pointerdown. Vertical movement is
   * mapped from the delta against this, so grabbing a dot off-centre does
   * not snap its value. Unused (0) in dots view.
   */
  originY: number;
  /**
   * Whether the vertical axis ever produced a value change during this drag.
   * Sticky, and separate from value equality: after an undo the preview can
   * return to the pointerdown value while the user is still editing y.
   */
  valueMoved: boolean;
  /** Frame the pointer is over now, after snapping and clamping. */
  toFrame: number;
  /** Value the pointer is over now; equals the grabbed value in dots view. */
  toValue: number;
  /**
   * Value range captured at drag start for the y->value mapping. Null in dots
   * view, where the drag only moves the frame.
   */
  valueRange: LaneValueRange | null;
}

const dotKey = (laneId: string, frame: number) => `${laneId}:${frame}`;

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
  // During a drag the readout follows the preview frame and value.
  const previewing = selected && drag && drag.laneId === selected.laneId
    && drag.fromFrame === selected.frame;
  const previewFrame = previewing ? drag.toFrame : selected?.frame;
  const previewValue = previewing ? drag.toValue : undefined;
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
    // A drag's preview is expressed in the view it started in (a curve drag
    // carries a captured value range); switching views mid-gesture would keep
    // it moving under a different mapping and could commit the wrong axes.
    cancelDrag(laneId);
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
    valueRange: LaneValueRange | null,
  ) => {
    if (event.button !== 0 || event.altKey || dragRef.current) return;
    const dot = dotRefs.current.get(dotKey(lane.id, frame));
    const value = lane.track.find((point) => point.frame === frame)?.value;
    if (!dot || value === undefined) return;
    const laneRect = valueRange ? laneRefs.current.get(lane.id)?.getBoundingClientRect() : undefined;
    // Keep the dot focused (and any text unselected): the default action of a
    // pointerdown on the lane would blur it, and Escape/arrows need it.
    event.preventDefault();
    setDragState({
      laneId: lane.id,
      pointerId: event.pointerId,
      fromFrame: frame,
      originY: laneRect ? event.clientY - laneRect.top - LANE_CURVE_INSET_PX : 0,
      valueMoved: false,
      toFrame: frame,
      toValue: value,
      valueRange,
    });
    setSelected({ laneId: lane.id, frame });
    dot.focus();
    dot.setPointerCapture(event.pointerId);
  };

  const onLanePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    lane: LaneSpec,
  ) => {
    if (event.button !== 0 || event.altKey || dragRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    if (laneView(lane.id) === 'curve') {
      // Curve dots are placed by value as well as frame, so the grab radius
      // is measured in both axes; the range is captured here, once, and the
      // whole gesture maps against it.
      const valueRange = laneDragValueRange(lane.track, lane.valueBounds);
      const frame = grabCurveKeyframeAt(
        lane.track,
        x,
        event.clientY - rect.top,
        range,
        rect.width,
        valueRange,
      );
      if (frame !== undefined) startDrag(event, lane, frame, valueRange);
      return;
    }
    const frame = grabKeyframeAtX(
      lane.track,
      x,
      range,
      rect.width,
      KEYFRAME_GRAB_RADIUS_PX,
    );
    if (frame !== undefined) startDrag(event, lane, frame, null);
  };

  const onDotPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
    lane: LaneSpec,
  ) => {
    const current = dragRef.current;
    if (!current || current.laneId !== lane.id || current.pointerId !== event.pointerId) return;
    const rect = laneRefs.current.get(lane.id)?.getBoundingClientRect();
    if (!rect) return;
    const pointerX = event.clientX - rect.left;
    if (current.valueRange) {
      const target = dragCurveKeyframeTarget(
        lane.track,
        { frame: current.fromFrame, y: current.originY },
        pointerX,
        // The mapping lives in the curve box, inset inside the row.
        event.clientY - rect.top - LANE_CURVE_INSET_PX,
        range,
        rect.width,
        current.valueRange,
      );
      if (!target) return;
      const valueMoved = current.valueMoved || target.valueMoved;
      if (
        target.frame !== current.toFrame
        || target.value !== current.toValue
        || valueMoved !== current.valueMoved
      ) {
        setDragState({
          ...current,
          toFrame: target.frame,
          toValue: target.value,
          valueMoved,
        });
      }
      return;
    }
    const toFrame = dragKeyframeTargetFrame(
      lane.track,
      current.fromFrame,
      pointerX,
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
    if (!commit) return;
    if (current.valueRange) {
      // Curve drag: the preview value is already quantized and clamped by the
      // drag mapping, so it is committed as-is. With no vertical movement,
      // keep the point's CURRENT value: it can change under a held pointer
      // (undo), and a frame-only move must never restore the pointerdown
      // value or re-clamp a valid stored one. A point removed mid-drag has
      // nothing to commit.
      const source = lane.track.find((point) => point.frame === current.fromFrame);
      if (!source) return;
      const value = current.valueMoved ? current.toValue : source.value;
      const next = dragKeyframeInTrack(lane.track, current.fromFrame, toFrame, value);
      if (!next) return;
      suppressLaneClick.current = true;
      commitTrack(
        lane,
        next,
        toFrame === current.fromFrame
          ? `Edit ${lane.label} keyframe`
          : `Move ${lane.label} keyframe`,
      );
      setSelected({ laneId: lane.id, frame: toFrame });
      pendingFocus.current = { laneId: lane.id, frame: toFrame };
      return;
    }
    if (toFrame === current.fromFrame) return;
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
            // The resting curve uses the SAME mapping a drag captures: a flat
            // track has no span to normalize against, and widening only on
            // pointerdown would move the dot the moment the drag starts.
            const valueRange = isCurve
              ? laneDragValueRange(lane.track, lane.valueBounds)
              : undefined;
            // A live drag owns the lane's mapping: the range captured at drag
            // start (not the one just recomputed from the unmoved track) keeps
            // the dot under the pointer, and the previewed track redraws the
            // curve through it. Commit re-normalizes on the next render.
            const activeDrag = drag && drag.laneId === lane.id ? drag : null;
            const dragValueRange = activeDrag?.valueRange ?? undefined;
            const renderValueRange = dragValueRange ?? valueRange;
            const previewTrack = isCurve && activeDrag && dragValueRange
              ? dragKeyframeInTrack(
                  lane.track,
                  activeDrag.fromFrame,
                  activeDrag.toFrame,
                  activeDrag.toValue,
                )
              : undefined;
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
                  aria-description="Double-click empty lane space to add a keyframe at the clicked frame; Alt+click a keyframe dot to remove it; drag a dot to move it, and in curve view to edit its value."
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
                        points={laneCurvePolyline(previewTrack ?? lane.track, range, renderValueRange)}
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
                    const dragged = activeDrag?.fromFrame === point.frame;
                    const displayFrame = dragged ? activeDrag.toFrame : point.frame;
                    const displayValue = dragged ? activeDrag.toValue : point.value;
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
                          // A drag's trailing click is not a selection,
                          // in either view: the pointerdown already selected
                          // the dot, and the dot may have moved since.
                          // Keyboard activation (detail 0) still selects.
                          suppressLaneClick.current = false;
                          if (event.detail > 0) return;
                          if (isCurve) selectKeyframe(lane.id, point.frame);
                          else setSelected({ laneId: lane.id, frame: point.frame });
                        }}
                        onDoubleClick={(event) => {
                          // Double-click is an add gesture for empty lane
                          // space only; a dot must not bubble one to the lane.
                          event.stopPropagation();
                        }}
                        onPointerDown={(event) => {
                          if (event.altKey) return;
                          if (!isCurve) {
                            startDrag(event, lane, point.frame, null);
                            return;
                          }
                          // Overlapping curve dots stack in track order, so the
                          // button under the pointer may not be the nearest dot;
                          // re-run the same 2D hit test the lane uses.
                          const rect = laneRefs.current.get(lane.id)?.getBoundingClientRect();
                          if (!rect) return;
                          const valueRange = laneDragValueRange(lane.track, lane.valueBounds);
                          const frame = grabCurveKeyframeAt(
                            lane.track,
                            event.clientX - rect.left,
                            event.clientY - rect.top,
                            range,
                            rect.width,
                            valueRange,
                          ) ?? point.frame;
                          startDrag(event, lane, frame, valueRange);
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
                        title={`Frame ${displayFrame}: ${lane.formatValue(displayValue)} - Alt+click or Delete to remove`}
                        data-keyframe-dot={`${lane.id}:${point.frame}`}
                        data-dragging={dragged ? 'true' : undefined}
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
                          ...(renderValueRange
                            ? {
                                top: `${LANE_CURVE_INSET_PX
                                  + valueToLaneY(displayValue, renderValueRange, LANE_CURVE_HEIGHT_PX)}px`,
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
          <span>{selectedLane.formatValue(previewValue ?? selectedPoint.value)}</span>
        </div>
      ) : (
        <p className="text-[10px] text-text-muted">
          Click a dot to select a keyframe; ←/→ steps between dots; drag moves it (curve view also edits its value); double-click a lane adds at that frame; Alt+click or Delete removes; Insert adds at the playhead.
        </p>
      )}
    </div>
  );
}
