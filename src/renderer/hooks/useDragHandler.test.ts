import { describe, expect, it } from 'vitest';
import { bindTimelineDragEvents } from './useDragHandler';
import { useTimelineStore as store } from '../store/timeline';

class DragTarget extends EventTarget {
  nextId = 1;
  frames = new Map<number, FrameRequestCallback>();
  requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = this.nextId++;
    this.frames.set(id, callback);
    return id;
  };
  cancelAnimationFrame = (id: number) => { this.frames.delete(id); };
  emit(type: string, props: Record<string, unknown> = {}) {
    this.dispatchEvent(Object.assign(new Event(type), props));
  }
  flush() {
    const callbacks = [...this.frames.values()];
    this.frames.clear();
    for (const callback of callbacks) callback(0);
  }
}

function seed() {
  const state = store.getState();
  state.resetProject();
  state.setZoom(4);
  state.setToolMode('trim');
  const { controller } = state;
  controller.addMedia({
    id: 'v', path: '/test/v.mp4', filename: 'v.mp4', type: 'video', duration: 300,
    fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  const clipId = controller.addClip({ assetId: 'v', trackId: 'v1', startFrame: 100, durationFrames: 100 });
  controller.trimClip(clipId, 30, 130);
  const target = new DragTarget();
  const detach = bindTimelineDragEvents(target);
  return { state, controller, clipId, target, detach };
}

describe('global slip drag listeners', () => {
  it('commits the actual final pointer even when mouseup arrives before the queued RAF', () => {
    const { state, controller, clipId, target, detach } = seed();
    try {
      state.startDrag('slip', clipId, 200, 100);
      target.emit('mousemove', { clientX: 240 });
      target.flush();
      target.emit('mousemove', { clientX: 280 });
      expect(target.frames.size).toBe(1);
      target.emit('mouseup', { clientX: 252, button: 0 });
      expect(target.frames.size).toBe(0);
      expect(controller.getClips()[0].inPoint).toBe(17);
      expect(store.getState().drag.mode).toBe('none');
    } finally { detach(); }
  });

  it('cancels a slip if the next move shows the left button was released outside the window', () => {
    const { state, controller, clipId, target, detach } = seed();
    const before = controller.getProject();
    try {
      state.startDrag('slip', clipId, 200, 100);
      target.emit('mousemove', { clientX: 240, buttons: 1 });
      target.flush();
      target.emit('mousemove', { clientX: 260, buttons: 0 });
      expect(store.getState().drag.mode).toBe('none');
      target.emit('mouseup', { clientX: 260, button: 0 });
      expect(controller.getProject()).toBe(before);
    } finally { detach(); }
  });

  it('ignores cancelled RAF callbacks and cancels slip on Escape, blur and detach', () => {
    const { state, controller, clipId, target, detach } = seed();
    const before = controller.getProject();
    try {
      state.startDrag('slip', clipId, 200, 100);
      target.emit('mousemove', { clientX: 240 });
      const stale = [...target.frames.values()][0];
      state.cancelDrag();
      state.startDrag('slip', clipId, 200, 100);
      target.frames.clear(); // the old callback has already left the scheduler queue
      target.emit('mousemove', { clientX: 260 });
      stale(0);
      expect(store.getState().drag.slip?.plan.status).toBe('noop');
      expect(target.frames.size).toBe(1);
      target.flush();
      expect(store.getState().drag.slip?.plan.status).toBe('ready');
      target.emit('mousemove', { clientX: 280 });
      let workspaceEscape = 0;
      target.addEventListener('keydown', () => { workspaceEscape++; });
      target.emit('keydown', { key: 'Escape' });
      expect(workspaceEscape).toBe(0);
      expect(store.getState().toolMode).toBe('pointer');
      expect(target.frames.size).toBe(0);
      expect(store.getState().drag.mode).toBe('none');

      state.setToolMode('trim');
      state.startDrag('slip', clipId, 200, 100);
      target.emit('mousemove', { clientX: 240 });
      target.emit('blur');
      expect(store.getState().toolMode).toBe('trim');
      expect(store.getState().drag.mode).toBe('none');
      expect(target.frames.size).toBe(0);
      state.startDrag('slip', clipId, 200, 100);
      target.emit('mousemove', { clientX: 240 });
      detach();
      expect(store.getState().drag.mode).toBe('none');
      expect(target.frames.size).toBe(0);
      expect(controller.getProject()).toBe(before);
    } finally { detach(); }
  });
});
