/**
 * Title selection and shape chrome on the preview overlay.
 *
 * Rendered with a stand-in store. Capture the real component's pointer
 * handler from JSX, rather than duplicating the body eligibility logic;
 * separate Electron smoke checks the browser's actual selection event.
 */
import type * as JSXRuntime from 'react/jsx-runtime';
import type * as JSXDevRuntime from 'react/jsx-dev-runtime';
import { describe, expect, it, vi } from 'vitest';
import React, { type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip, Track } from '../../../shared/types/project';
import { titleClipTiltCorners } from '../../../shared/editor/title';

type OverlayRoot = {
  ref: RefObject<HTMLDivElement | null>;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
};

const pointer = vi.hoisted(() => ({
  root: null as OverlayRoot | null,
  selectClip: vi.fn(),
  capture: vi.fn(),
  focus: vi.fn(),
  captureRoot(type: unknown, props: unknown) {
    if (type === 'div' && props && typeof props === 'object'
        && Object.hasOwn(props, 'data-shape-overlay')) {
      pointer.root = props as OverlayRoot;
    }
  },
}));

// Vitest development transforms use jsxDEV; the regular JSX runtime is also
// captured so this test remains independent of the TSX transform mode.
vi.mock('react/jsx-dev-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof JSXDevRuntime>();
  const jsxDEV: typeof actual.jsxDEV = (...args) => {
    pointer.captureRoot(args[0], args[1]);
    return actual.jsxDEV(...args);
  };
  return { ...actual, jsxDEV };
});

vi.mock('react/jsx-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof JSXRuntime>();
  const wrap = (make: typeof actual.jsx): typeof actual.jsx => (...args) => {
    pointer.captureRoot(args[0], args[1]);
    return make(...args);
  };
  return { ...actual, jsx: wrap(actual.jsx), jsxs: wrap(actual.jsxs) };
});

const mockState = vi.hoisted(() => ({
  activeTimelineId: null as string | null,
  selectedClipIds: new Set<string>(),
  project: { timeline: { tracks: [] as Track[], clips: [] as Clip[], playheadFrame: 0 } },
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: typeof mockState) => unknown) => selector(mockState),
    { getState: () => ({ ...mockState, selectClip: pointer.selectClip }) },
  ),
  scopeTimelineOf: (project: unknown) => (project as { timeline: unknown }).timeline,
}));

const { ShapeOverlay } = await import('./ShapeOverlay');

const TRACK = { id: 'track-1', type: 'video', order: 0, locked: false, visible: true } as unknown as Track;
const UPPER = { ...TRACK, id: 'track-2', order: 1 };

function titleClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'title-1',
    type: 'title',
    trackId: 'track-1',
    startFrame: 0,
    durationFrames: 90,
    inPoint: 0,
    outPoint: 0,
    x: 64,
    y: 72,
    width: 192,
    height: 36,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    anchorX: 0,
    anchorY: 0,
    opacity: 1,
    text: 'Hi',
    ...overrides,
  } as Clip;
}

function shapeClip(overrides: Partial<Clip> = {}): Clip {
  return titleClip({
    id: 'shape-1',
    type: 'shape',
    text: undefined,
    shapeKind: 'rect',
    shapeFillColor: '#ff0000ff',
    ...overrides,
  });
}

function seedTimeline(
  clips: Clip[],
  tracks: Track[] = [TRACK],
  selected: string[] = [],
  playheadFrame = 0,
): void {
  mockState.activeTimelineId = null;
  mockState.selectedClipIds = new Set(selected);
  mockState.project = { timeline: { tracks, clips, playheadFrame } };
  pointer.root = null;
  pointer.selectClip.mockClear();
  pointer.capture.mockClear();
  pointer.focus.mockClear();
}

function seed(clip: Clip): void {
  seedTimeline([clip], [TRACK], [clip.id]);
}

function render(): string {
  return renderToStaticMarkup(
    React.createElement(ShapeOverlay, {
      width: 320,
      height: 180,
      displayWidth: 320,
      displayHeight: 180,
    }),
  );
}

function press(x = 160, y = 90, button = 0): void {
  render();
  const root = pointer.root;
  if (!root) throw new Error('ShapeOverlay root was not captured');
  const target = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 180 }),
    setPointerCapture: pointer.capture,
    focus: pointer.focus,
  } as unknown as HTMLDivElement;
  root.ref.current = target;
  root.onPointerDown({
    clientX: x, clientY: y, button, pointerId: 1, currentTarget: target,
  } as ReactPointerEvent<HTMLDivElement>);
}

describe('ShapeOverlay title selection outline', () => {
  it('strokes the projected quad for a selected tilted title, without handles', () => {
    const clip = titleClip({ titleTiltYDeg: 60 });
    seed(clip);
    const html = render();
    const corners = titleClipTiltCorners(clip, { width: 320, height: 180 });
    const points = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft]
      .map((p) => p.x + ',' + p.y).join(' ');
    expect(html).toContain('points="' + points + '"');
    expect(html).not.toContain('<rect');
  });

  it('shifts the outline by the slide offset mid-transition', () => {
    const clip = titleClip({
      titleTiltYDeg: 60,
      transitionIn: { type: 'slide', direction: 'left', frames: 10 },
    });
    seed(clip);
    mockState.project.timeline.playheadFrame = 5;
    const corners = titleClipTiltCorners(clip, { width: 320, height: 180 });
    const shifted = [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft]
      .map((p) => (p.x - 96) + ',' + p.y).join(' ');
    expect(render()).toContain('points="' + shifted + '"');
  });

  it('strokes the box for a selected untilted title, without shape handles', () => {
    seed(titleClip());
    const html = render();
    expect(html).toContain('points="64,72 256,72 256,108 64,108"');
    expect(html).not.toContain('<rect');
    expect(html).not.toContain('<circle');
  });

  it('draws nothing once the playhead leaves the tilted title', () => {
    const clip = titleClip({ titleTiltYDeg: 60 });
    seed(clip);
    mockState.project.timeline.playheadFrame = 90;
    expect(render()).not.toContain('<polygon');
  });

  it('selects an ordinary title without capture or focus, and ignores outside/non-primary presses', () => {
    seedTimeline([titleClip()]);
    press(20, 20);
    press(160, 90, 2);
    expect(pointer.selectClip).not.toHaveBeenCalled();
    press();
    expect(pointer.selectClip).toHaveBeenCalledExactlyOnceWith('title-1');
    expect(pointer.capture).not.toHaveBeenCalled();
    expect(pointer.focus).not.toHaveBeenCalled();
  });

  it('tests title and shape bodies together by track order and clip order', () => {
    const shape = shapeClip();
    for (const title of [titleClip({ trackId: UPPER.id }), titleClip({ trackId: UPPER.id, titleTiltYDeg: 60 })]) {
      seedTimeline([title, shape], [TRACK, UPPER]);
      press();
      expect(pointer.selectClip).toHaveBeenCalledExactlyOnceWith(title.id);
      expect(pointer.capture).not.toHaveBeenCalled();
    }

    for (const title of [titleClip(), titleClip({ titleTiltYDeg: 60 })]) {
      seedTimeline([shape, title]);
      press();
      expect(pointer.selectClip).toHaveBeenCalledExactlyOnceWith(title.id);
      expect(pointer.capture).not.toHaveBeenCalled();
    }

    seedTimeline([titleClip(), shapeClip({ trackId: UPPER.id })], [TRACK, UPPER]);
    press();
    expect(pointer.selectClip).toHaveBeenCalledExactlyOnceWith(shape.id);
    expect(pointer.capture).toHaveBeenCalledExactlyOnceWith(1);
    expect(pointer.focus).toHaveBeenCalledTimes(1);

    seedTimeline([titleClip(), shape]);
    press();
    expect(pointer.selectClip).toHaveBeenCalledExactlyOnceWith(shape.id);
    expect(pointer.capture).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not hit invisible, locked, zero-size, empty, transparent, inactive or non-solo ordinary titles', () => {
    for (const tracks of [
      [{ ...TRACK, visible: false }],
      [{ ...TRACK, locked: true }],
      [TRACK, { ...UPPER, soloed: true }],
    ]) {
      seedTimeline([titleClip()], tracks);
      press();
      expect(pointer.selectClip).not.toHaveBeenCalled();
    }
    for (const clip of [
      titleClip({ width: 0 }), titleClip({ height: 0 }), titleClip({ text: '' }),
      titleClip({ opacity: 0 }), titleClip({ startFrame: 1 }),
    ]) {
      seedTimeline([clip]);
      press();
      expect(pointer.selectClip).not.toHaveBeenCalled();
    }
    seedTimeline([titleClip()], [TRACK], [], 90);
    press();
    expect(pointer.selectClip).not.toHaveBeenCalled();
  });

  it('keeps shape chrome only when its selected shape is eligible under solo', () => {
    const shape = shapeClip();
    seedTimeline([shape], [TRACK, UPPER], [shape.id]);
    expect(render()).toContain('<rect');
    seedTimeline([shape], [TRACK, { ...UPPER, soloed: true }], [shape.id]);
    const hidden = render();
    expect(hidden).not.toContain('<polygon');
    expect(hidden).not.toContain('<rect');
    press(64, 72);
    expect(pointer.capture).not.toHaveBeenCalled();
  });
});
