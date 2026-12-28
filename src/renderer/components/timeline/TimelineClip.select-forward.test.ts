/** Render the real clip and invoke its actual menu callbacks without a DOM. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as ReactModule from 'react';
import type * as TimelineModule from '../../store/timeline';
import type * as JSXRuntime from 'react/jsx-runtime';
import type * as JSXDevRuntime from 'react/jsx-dev-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTimelineStore, type TimelineState } from '../../store/timeline';
import { TimelineClip } from './TimelineClip';
import { carriesAuthoredChange } from '../../../shared/editor/controller';

type MenuPosition = { x: number; y: number };
const capture = vi.hoisted(() => ({
  nextNullStateIsMenu: false,
  menu: null as MenuPosition | null,
  context: null as ((event: React.MouseEvent) => void) | null,
  actions: new Map<string, () => void>(),
  record(type: unknown, props: unknown) {
    if (typeof props !== 'object' || props === null) return;
    const p = props as Record<string, unknown>;
    if (type === 'div' && typeof p['data-clip-id'] === 'string'
      && typeof p.onContextMenu === 'function') {
      this.context = p.onContextMenu as (event: React.MouseEvent) => void;
    }
    if (type === 'button' && p.role === 'menuitem' && typeof p.children === 'string'
      && typeof p.onClick === 'function') {
      this.actions.set(p.children, p.onClick as () => void);
    }
  },
}));

// The server renderer reads Zustand's initial snapshot by default; read the
// fixture's live state instead, leaving every real action/controller intact.
vi.mock('../../store/timeline', async (importOriginal) => {
  const actual = await importOriginal<typeof TimelineModule>();
  const liveHook = Object.assign(
    (selector: (state: TimelineState) => unknown) => selector(actual.useTimelineStore.getState()),
    actual.useTimelineStore,
  );
  return { ...actual, useTimelineStore: liveHook };
});

// A static render can't re-render in response to a browser event. The first
// null-initialized useState in TimelineClip is its menu position. Preserve its
// value between our two renders, while all other React state stays real.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  const useState = ((initial?: unknown) => {
    const pair = actual.useState(initial);
    if (capture.nextNullStateIsMenu && initial === null) {
      capture.nextNullStateIsMenu = false;
      return [capture.menu, (value: MenuPosition | null) => { capture.menu = value; }];
    }
    return pair;
  }) as typeof actual.useState;
  return { ...actual, useState };
});

vi.mock('react/jsx-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof JSXRuntime>();
  const wrap = (factory: typeof actual.jsx): typeof actual.jsx => (type, props, key) => {
    capture.record(type, props);
    return factory(type, props, key);
  };
  return { ...actual, jsx: wrap(actual.jsx), jsxs: wrap(actual.jsxs) };
});
vi.mock('react/jsx-dev-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof JSXDevRuntime>();
  return {
    ...actual,
    jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
      capture.record(args[0], args[1]);
      return actual.jsxDEV(...args);
    },
  };
});

const state = () => useTimelineStore.getState();
const controller = state().controller;
let prior: string, clicked: string, after: string, otherAfter: string, marker: string;

beforeEach(() => {
  state().cancelDrag();
  state().resetProject();
  state().scrollTo(0);
  controller.addMedia({
    id: 'menu-video', path: '/synthetic/menu.mp4', filename: 'menu.mp4',
    type: 'video', duration: 500, fileSize: 1, addedAt: '2026-12-27T00:00:00Z',
  });
  const other = controller.addTrack('video', 'Other video');
  const add = (trackId: string, startFrame: number) => controller.addClip({
    assetId: 'menu-video', trackId, startFrame, durationFrames: 10,
  });
  prior = add('v1', 0);
  clicked = add('v1', 30);
  after = add('v1', 70);
  otherAfter = add(other, 60);
  state().setPlayhead(5);
  marker = state().addMarkerAtPlayhead()!;
  state().selectClip(prior);
  state().selectClip(clicked, true);
  state().selectMarker(marker, true);
  controller.setMarkedRange(3, 17);
  capture.menu = null;
  capture.context = null;
  capture.actions.clear();
});

function renderClicked() {
  capture.nextNullStateIsMenu = true;
  capture.actions.clear();
  const clip = controller.getClips().find(item => item.id === clicked)!;
  const html = renderToStaticMarkup(React.createElement(TimelineClip, { clip }));
  expect(capture.nextNullStateIsMenu).toBe(false);
  return html;
}

describe('Select Forward from an actual TimelineClip context menu', () => {
  it.each([
    ['Select Forward on Track', false],
    ['Select Forward on All Tracks', true],
  ] as const)('anchors %s to the clicked member, not the earlier selected member', (label, allTracks) => {
    const selected = state().selectedClipIds;
    const before = controller.getProject(), undo = controller.getHistorySnapshot();
    const epoch = controller.getHistoryEpoch(), revision = controller.getHistoryRevision();
    expect(renderClicked()).not.toContain(label);
    expect(capture.context).toBeTruthy();
    let prevented = false, stopped = false;
    capture.context!({
      clientX: 100, clientY: 80,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    } as React.MouseEvent);
    expect(prevented && stopped).toBe(true);
    expect(capture.menu).toEqual({ x: 100, y: 80 });
    expect(state().selectedClipIds).toBe(selected); // right-click preserves the group
    expect(state().selectedClipIds).toEqual(new Set([prior, clicked]));
    expect(renderClicked()).toContain(label);
    expect(capture.actions.has(label)).toBe(true);
    capture.actions.get(label)!();
    expect(capture.menu).toBeNull();
    expect(state().selectedClipIds).toEqual(new Set([clicked, after, ...(allTracks ? [otherAfter] : [])]));
    expect(state().selectedMarkerIds.size).toBe(0);
    expect(controller.getTimeline().inFrame).toBeUndefined();
    expect(controller.getTimeline().outFrame).toBeUndefined();
    expect(controller.getMarkers().some(item => item.id === marker)).toBe(true);
    expect(carriesAuthoredChange(before, controller.getProject())).toBe(false);
    expect(controller.getHistorySnapshot()).toEqual(undo);
    expect(controller.getHistoryRevision()).toBe(revision);
    expect(controller.getHistoryEpoch()).toBe(epoch);
  });
});
