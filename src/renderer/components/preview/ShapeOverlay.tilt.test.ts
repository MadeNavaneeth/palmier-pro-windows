/**
 * Tilted-title selection outline on the preview overlay (#519).
 *
 * Rendered to static markup with a stand-in store: the contract is that a
 * selected tilted title strokes its projected quad (upstream
 * TransformOverlayView.tiltOverlay) with no shape handles, and an untilted
 * title draws nothing — today's behaviour for titles, unchanged. The
 * pointer hit path itself is pinned in lib/shape-overlay.test.ts.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip, Track } from '../../../shared/types/project';
import { titleClipTiltCorners } from '../../../shared/editor/title';

const mockState = vi.hoisted(() => ({
  activeTimelineId: null as string | null,
  selectedClipIds: new Set<string>(),
  project: { timeline: { tracks: [] as Track[], clips: [] as Clip[], playheadFrame: 0 } },
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: typeof mockState) => unknown) => selector(mockState),
    { getState: () => mockState },
  ),
  scopeTimelineOf: (project: unknown) => (project as { timeline: unknown }).timeline,
}));

const { ShapeOverlay } = await import('./ShapeOverlay');

const TRACK = { id: 'track-1', type: 'video', order: 0, locked: false, visible: true } as unknown as Track;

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

function seed(clip: Clip): void {
  mockState.selectedClipIds = new Set([clip.id]);
  mockState.project = {
    timeline: { tracks: [TRACK], clips: [clip], playheadFrame: 0 },
  };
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

describe('ShapeOverlay tilted title outline (#519)', () => {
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

  it('draws nothing for a selected untilted title (unchanged behaviour)', () => {
    seed(titleClip());
    expect(render()).not.toContain('<polygon');
  });

  it('draws nothing once the playhead leaves the tilted title', () => {
    const clip = titleClip({ titleTiltYDeg: 60 });
    seed(clip);
    mockState.project.timeline.playheadFrame = 200;
    expect(render()).not.toContain('<polygon');
  });
});
