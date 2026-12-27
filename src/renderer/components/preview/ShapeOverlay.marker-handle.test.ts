/** Exercise the actual rendered overlay's handle callbacks against the live
 * store/controller, without a browser dependency. React renders the chrome;
 * only the server snapshot selector and DOM rect/capture boundary are adapted.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as TimelineModule from '../../store/timeline';
import type * as JSXRuntime from 'react/jsx-runtime';
import type * as JSXDevRuntime from 'react/jsx-dev-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTimelineStore, type TimelineState } from '../../store/timeline';
import { dispatchShortcut } from '../../lib/shortcut-dispatcher';
import { boxCorners, effectiveBox, rotateHandlePoint, ROTATE_OFFSET_SCREEN_PX, type ProjectPoint } from '../../lib/shape-overlay';
import { ShapeOverlay } from './ShapeOverlay';

const captured = vi.hoisted(() => ({
  props: null as unknown,
  record(type: unknown, props: unknown) {
    if (type === 'div' && typeof props === 'object' && props !== null
      && (props as Record<string, unknown>)['data-shape-overlay'] === '') this.props = props;
  },
}));

// Zustand's server snapshot uses the initial project. For the static
// render only, read the actual live store fixture; all imperative methods
// and their real state/controller/history remain untouched.
vi.mock('../../store/timeline', async (importOriginal) => {
  const actual = await importOriginal<typeof TimelineModule>();
  const liveHook = Object.assign(
    (selector: (state: TimelineState) => unknown) => selector(actual.useTimelineStore.getState()),
    actual.useTimelineStore,
  );
  return { ...actual, useTimelineStore: liveHook };
});
vi.mock('react/jsx-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof JSXRuntime>();
  const wrap = (factory: typeof actual.jsx): typeof actual.jsx => (type, props, key) => {
    captured.record(type, props);
    return factory(type, props, key);
  };
  return { ...actual, jsx: wrap(actual.jsx), jsxs: wrap(actual.jsxs) };
});
vi.mock('react/jsx-dev-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof JSXDevRuntime>();
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
      captured.record(args[0], args[1]);
      return actual.jsxDEV(...args);
    },
  };
});

interface OverlayCallbacks {
  ref: { current: unknown };
  onPointerDown(event: unknown): void;
  onPointerMove(event: unknown): void;
  onPointerUp(event: unknown): void;
}

describe('shape preview resize and rotate hits retire a prior marker target', () => {
  it.each(['resize', 'rotate'] as const)('targets the shape after an actual %s handle press and one committed gesture', mode => {
    const state = useTimelineStore.getState();
    const controller = state.controller;
    state.resetProject();
    state.setPlayhead(0);
    const shapeId = state.addShapeAtPlayhead('rect');
    const markerId = state.addMarkerAtPlayhead()!;
    state.selectClip(shapeId);
    state.selectMarker(markerId, true); // actual additive ruler selection
    const selected = useTimelineStore.getState().selectedClipIds;
    expect(selected).toEqual(new Set([shapeId]));
    expect(useTimelineStore.getState().selectedMarkerIds).toEqual(new Set([markerId]));

    const clip = controller.getClips().find(item => item.id === shapeId)!;
    const box = effectiveBox(clip, controller.getPlayhead());
    const { width, height } = controller.getProject().settings;
    captured.props = null;
    const html = renderToStaticMarkup(React.createElement(ShapeOverlay, {
      width, height, displayWidth: width, displayHeight: height,
    }));
    expect(html).toContain('data-shape-chrome=""');
    expect(captured.props).toBeTruthy();
    const callbacks = captured.props as OverlayCallbacks;
    // The same measured rect and pointer capture APIs supplied by a browser.
    let heldPointer: number | undefined;
    const element = {
      style: { cursor: '' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
      focus() {},
      setPointerCapture(id: number) { heldPointer = id; },
      hasPointerCapture(id: number) { return heldPointer === id; },
      releasePointerCapture() { heldPointer = undefined; },
    };
    callbacks.ref.current = element;
    const origin = mode === 'resize' ? boxCorners(box).se : rotateHandlePoint(box, ROTATE_OFFSET_SCREEN_PX);
    const target = { x: origin.x + 30, y: origin.y + 25 };
    const event = (point: ProjectPoint) => ({
      button: 0, pointerId: 1, clientX: point.x, clientY: point.y,
      currentTarget: element,
    });
    const history = controller.getHistorySnapshot().length;
    const before = controller.getProject();
    callbacks.onPointerDown(event(origin));
    const selectedAtPress = useTimelineStore.getState().selectedClipIds;
    const markersAtPress = useTimelineStore.getState().selectedMarkerIds;
    expect(controller.getProject()).toBe(before);
    expect(controller.getHistorySnapshot()).toHaveLength(history);
    callbacks.onPointerMove(event(target));
    callbacks.onPointerUp(event(target));
    const moved = controller.getClips().find(item => item.id === shapeId)!;
    expect(mode === 'resize' ? moved.width !== clip.width || moved.height !== clip.height : moved.rotation !== clip.rotation).toBe(true);
    expect(controller.getHistorySnapshot()).toHaveLength(history + 1);
    expect(heldPointer).toBeUndefined();

    // Actual keyboard-dispatch deletion must act on the recent shape hit.
    // Assert after executing the gesture so the old branch visibly fails
    // by deleting the marker rather than simply missing a callback.
    dispatchShortcut('deleteSelected');
    expect(controller.getClips().some(item => item.id === shapeId)).toBe(false);
    expect(controller.getMarkers().some(item => item.id === markerId)).toBe(true);
    expect(controller.getHistorySnapshot()).toHaveLength(history + 2);
    expect(selectedAtPress).toBe(selected);
    expect(markersAtPress.size).toBe(0);
    useTimelineStore.getState().undo();
    expect(controller.getClips().some(item => item.id === shapeId)).toBe(true);
    expect(controller.getMarkers().some(item => item.id === markerId)).toBe(true);
  });
});
