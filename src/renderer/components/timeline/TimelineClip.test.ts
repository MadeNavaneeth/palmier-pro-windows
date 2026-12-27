/**
 * Rendered coverage for width-gated clip detail (#372 remainder).
 *
 * A 2 px clip must keep its rectangle (and selection ring) while dropping the
 * label, the badge row and the fade ramps; the same clip widened past each
 * threshold must bring each layer back. Rendered to static markup because the
 * contract is which markup exists at a given zoom, not the event behaviour -
 * hit-testing at narrow widths is pinned separately in
 * `lib/timeline-clip-hit.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../../shared/types/project';

const mockViewport = vi.hoisted(() => ({
  pixelsPerFrame: 1,
  scrollFrame: 0,
  minPxPerFrame: 0.5,
  maxPxPerFrame: 30,
}));

const mockSelection = vi.hoisted(() => ({ selected: new Set<string>() }));
const mockSlip = vi.hoisted(() => ({
  toolMode: 'pointer' as 'pointer' | 'trim',
  window: undefined as { clipId: string; inPoint: number; outPoint: number } | undefined,
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({
      viewport: mockViewport,
      selectedClipIds: mockSelection.selected,
      hoveredClipId: null,
      selectClip: () => {},
      setHoveredClip: () => {},
      startDrag: () => {},
      toolMode: mockSlip.toolMode,
      drag: { slip: mockSlip.window ? { plan: { status: 'ready', windows: [mockSlip.window] } } : undefined },
      getProjectFps: () => 30,
      project: { settings: { height: 1080 }, media: [] },
      offlinePaths: new Set<string>(),
      controller: { getSettingsSnapshot: () => null },
      setClipSpeed: () => {},
      setClipPan: () => {},
      duplicateSelected: () => {},
      nestSelected: () => {},
      flattenCompound: () => {},
      openCompoundClip: () => {},
      setTitleText: () => {},
    }),
    { getState: () => ({ getScopeTimeline: () => ({ clips: [] }) }) },
  ),
}));

vi.mock('../../store/media-panel', () => ({
  useMediaPanelStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({
      armedSwap: undefined,
      armMediaSwap: () => {},
      cancelMediaSwap: () => {},
      showSilenceSpans: false,
    }),
    { getState: () => ({ setNotice: () => {} }) },
  ),
}));

vi.mock('../../store/project', () => ({
  useProjectStore: { getState: () => ({ markDirty: () => {} }) },
}));

const { TimelineClip } = await import('./TimelineClip');

/** Only the fields this component reads during a static render matter. */
function clipWith(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    assetId: 'asset-1',
    type: 'video',
    trackId: 'track-1',
    startFrame: 0,
    durationFrames: 100,
    inPoint: 0,
    outPoint: 100,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0.5,
    anchorY: 0.5,
    volume: 1,
    muted: false,
    ...overrides,
  } as Clip;
}

/** Render at a clip width in px: pixelsPerFrame is 1, so width = duration. */
function render(width: number, overrides: Partial<Clip> = {}): string {
  mockViewport.pixelsPerFrame = 1;
  return renderToStaticMarkup(
    React.createElement(TimelineClip, { clip: clipWith({ durationFrames: width, ...overrides }) }),
  );
}

describe('TimelineClip slip preview', () => {
  it('shows the planned source window without moving the clip rect', () => {
    mockSlip.toolMode = 'trim';
    mockSlip.window = { clipId: 'clip-1', inPoint: 30, outPoint: 130 };
    try {
      const html = render(200, { startFrame: 50 });
      expect(html).toContain('data-slip-preview="true"');
      expect(html).toContain('left:50px;width:200px');
      expect(html).toContain('Source window: 00:00:01:00 to 00:00:04:10');
      expect(html).toContain('cursor-ew-resize');
    } finally {
      mockSlip.window = undefined;
      mockSlip.toolMode = 'pointer';
    }
    expect(render(200)).not.toContain('data-slip-preview');
  });
});

describe('TimelineClip narrow-width detail', () => {
  it('keeps the clip rect and selection but drops label, badges and fades at 2 px', () => {
    mockSelection.selected = new Set(['clip-1']);
    const html = render(2, { speed: 2, fadeInFrames: 10, fadeOutFrames: 8 });
    expect(html).toContain('data-clip-id="clip-1"');
    expect(html).toContain('ring-2'); // selection styling survives
    expect(html).not.toContain('asset-1'); // no label text
    expect(html).not.toContain('text-2xs'); // no label/timecode spans
    expect(html).not.toContain('Speed 2×'); // no badge row
    expect(html).not.toContain('linear-gradient'); // no fade ramp
    mockSelection.selected = new Set();
  });

  it('restores badges and fades above the 16 px floor, label still hidden at 20 px', () => {
    const html = render(20, { speed: 2, fadeInFrames: 10 });
    expect(html).toContain('data-clip-id="clip-1"');
    expect(html).toContain('Speed 2×');
    expect(html).toContain('linear-gradient');
    expect(html).not.toContain('asset-1');
  });

  it('renders the label above 40 px and the timecode above 80 px', () => {
    const labelOnly = render(41);
    expect(labelOnly).toContain('asset-1');
    expect(labelOnly).not.toContain('00:00:01:11');

    const both = render(81);
    expect(both).toContain('asset-1');
    expect(both).toContain('00:00:02:21');
  });

  it('renders a title as a wrapped, clamped paragraph with its full text as the accessible name', () => {
    const text = 'A much longer title that wraps across the clip width instead of being cut off';
    const html = render(200, { type: 'title', text });
    expect(html).toContain('whitespace-pre-wrap');
    expect(html).toContain('break-words');
    expect(html).toContain('-webkit-line-clamp:2');
    expect(html).toContain(text);
    expect(html).toContain('aria-label="' + text + '"');
    expect(html).toContain('title="' + text + '"');
    // No one-line label bar and no duration line under the paragraph.
    expect(html).not.toContain('truncate');
    expect(html).not.toContain('00:00:06:20');
  });

  it('hides the title paragraph at and below the label gate but keeps the clip', () => {
    for (const width of [2, 40]) {
      const html = render(width, { type: 'title', text: 'ParagraphTitleText' });
      expect(html, `width=${width}`).toContain('data-clip-id="clip-1"');
      expect(html, `width=${width}`).not.toContain('ParagraphTitleText');
      expect(html, `width=${width}`).not.toContain('whitespace-pre-wrap');
    }
    const shown = render(41, { type: 'title', text: 'ParagraphTitleText' });
    expect(shown).toContain('ParagraphTitleText');
    expect(shown).toContain('whitespace-pre-wrap');
  });

  it('falls back to the asset id for a title with no text, still wrapped', () => {
    const html = render(100, { type: 'title' });
    expect(html).toContain('asset-1');
    expect(html).toContain('whitespace-pre-wrap');
  });

  it('keeps the one-line label plus duration for non-title clips', () => {
    const html = render(200);
    expect(html).toContain('asset-1');
    expect(html).toContain('truncate');
    expect(html).toContain('00:00:06:20');
    expect(html).not.toContain('whitespace-pre-wrap');
  });
});
