/**
 * Global mouse move/up listener for timeline drags. Read the live store at
 * each event, including mouse-up before React can render the latest gesture.
 */
import { useEffect } from 'react';
import { useTimelineStore, type DragState } from '../store/timeline';

type DragEventTarget = Pick<Window, 'addEventListener' | 'removeEventListener'
  | 'requestAnimationFrame' | 'cancelAnimationFrame'>;

/** The listener binding is also driven with a deterministic RAF in tests. */
export function bindTimelineDragEvents(target: DragEventTarget): () => void {
  let pending: { id: number; drag: DragState; x: number } | undefined;
  function cancelPending() {
    if (pending) target.cancelAnimationFrame(pending.id);
    pending = undefined;
  }

  const move = (event: MouseEvent) => {
    const { drag } = useTimelineStore.getState();
    if (drag.mode === 'none') { cancelPending(); return; }
    if (drag.mode === 'slip' && typeof event.buttons === 'number' && (event.buttons & 1) === 0) {
      cancelPending();
      useTimelineStore.getState().cancelDrag();
      return;
    }
    if (pending?.drag === drag) { pending.x = event.clientX; return; }
    cancelPending();
    const frame = { id: 0, drag, x: event.clientX };
    pending = frame;
    frame.id = target.requestAnimationFrame(() => {
      if (pending !== frame) return;
      pending = undefined;
      const live = useTimelineStore.getState();
      // A scope/project/tool change can cancel the gesture before this RAF
      // runs. Its old pointer must never update a replacement gesture.
      if (live.drag !== frame.drag) return;
      if (live.drag.mode === 'playhead') {
        const delta = Math.round((frame.x - drag.startX) / live.viewport.pixelsPerFrame);
        live.setPlayhead(Math.max(0, drag.startFrame + delta));
      } else {
        live.updateDrag(frame.x);
      }
    });
  };

  const up = (event: MouseEvent) => {
    const live = useTimelineStore.getState();
    if (live.drag.mode === 'none') return;
    if (live.drag.mode === 'slip' && event.button !== 0) return;
    cancelPending();
    // Slip's release is authoritative even if its last move was not painted.
    live.endDrag(live.drag.mode === 'slip' ? event.clientX : undefined);
  };

  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    const live = useTimelineStore.getState();
    if (live.drag.mode === 'none') return;
    cancelPending();
    const slip = live.drag.mode === 'slip';
    live.cancelDrag();
    if (slip) {
      // Consume the active gesture's Escape before workspace shortcuts can
      // also deselect or close a panel on the same keypress.
      event.preventDefault();
      event.stopImmediatePropagation();
      live.setToolMode('pointer');
    }
  };

  const blur = () => {
    const live = useTimelineStore.getState();
    if (live.drag.mode !== 'slip') return;
    cancelPending();
    live.cancelDrag();
  };

  target.addEventListener('mousemove', move);
  target.addEventListener('mouseup', up);
  target.addEventListener('keydown', key, true);
  target.addEventListener('blur', blur);
  return () => {
    target.removeEventListener('mousemove', move);
    target.removeEventListener('mouseup', up);
    target.removeEventListener('keydown', key, true);
    target.removeEventListener('blur', blur);
    cancelPending();
    if (useTimelineStore.getState().drag.mode === 'slip') useTimelineStore.getState().cancelDrag();
  };
}

export function useDragHandler() {
  const mode = useTimelineStore((s) => s.drag.mode);
  useEffect(() => bindTimelineDragEvents(window), []);

  useEffect(() => {
    if (mode === 'none') return;
    document.body.style.userSelect = 'none';
    document.body.style.cursor =
      mode === 'move' ? 'grabbing' :
      mode === 'trim-left' || mode === 'trim-right' ? 'col-resize' :
      mode === 'playhead' || mode === 'slip' ? 'ew-resize' : 'default';
    return () => {
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
  }, [mode]);
}
