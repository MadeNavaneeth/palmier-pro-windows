/** The real Timeline/TimelineTrack handlers, with only the host focus endpoint adapted. */
import React from 'react';
import type * as JSXRuntime from 'react/jsx-runtime';
import type * as JSXDevRuntime from 'react/jsx-dev-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { Timeline } from './Timeline';
import { useTimelineStore } from '../store/timeline';

type LaneDown = (event: React.MouseEvent<HTMLDivElement>) => void;
const capture = vi.hoisted(() => ({
  lanes: undefined as { current: HTMLDivElement | null } | undefined,
  tabIndex: undefined as number | undefined,
  down: undefined as LaneDown | undefined,
  record(type: unknown, props: unknown) {
    if (type !== 'div' || !props || typeof props !== 'object') return;
    const p = props as Record<string, unknown>;
    // The lane stack contains the mapped track rows; toolbar popovers also have refs.
    if (p.className === 'relative' && p.ref && Array.isArray(p.children) && Array.isArray(p.children[0])) {
      this.lanes = p.ref as { current: HTMLDivElement | null };
      this.tabIndex = p.tabIndex as number | undefined;
    }
    if (typeof p['data-track-id'] === 'string' && typeof p.onMouseDown === 'function') {
      this.down = p.onMouseDown as LaneDown;
    }
  },
}));
vi.mock('react/jsx-runtime', async (original) => {
  const actual = await original<typeof JSXRuntime>();
  const wrap = (factory: typeof actual.jsx): typeof actual.jsx => (type, props, key) => {
    capture.record(type, props);
    return factory(type, props, key);
  };
  return { ...actual, jsx: wrap(actual.jsx), jsxs: wrap(actual.jsxs) };
});
vi.mock('react/jsx-dev-runtime', async (original) => {
  const actual = await original<typeof JSXDevRuntime>();
  return { ...actual, jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
    capture.record(args[0], args[1]);
    return actual.jsxDEV(...args);
  } };
});

afterEach(() => {
  useTimelineStore.getState().endMarquee();
  vi.unstubAllGlobals();
});

it('a primary empty-lane marquee claims keyboard focus without scrolling or adding a Tab stop', () => {
  renderToStaticMarkup(React.createElement(Timeline));
  expect(capture.lanes).toBeDefined();
  expect(capture.down).toBeTypeOf('function');
  const focus = vi.fn();
  capture.lanes!.current = { focus } as unknown as HTMLDivElement;
  const lane = {}, nestedControl = {};
  const preventDefault = vi.fn();
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const down = (button: number, target: object) => capture.down!({
    button, target, currentTarget: lane, preventDefault, shiftKey: false, clientX: 0, clientY: 0,
  } as unknown as React.MouseEvent<HTMLDivElement>);
  down(2, lane); // context click
  down(0, nestedControl); // a child such as an inline editor owns this event
  expect(focus).not.toHaveBeenCalled();
  expect(preventDefault).not.toHaveBeenCalled();
  down(0, lane);
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(capture.tabIndex).toBe(-1);
});
