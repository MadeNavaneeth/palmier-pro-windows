/**
 * The timeline's read-only keyframe lane stack (upstream #535-541 remainder).
 *
 * Rendered to static markup because the stack is a display surface: the
 * contract is which rows exist, what each announces, where its dots land, and
 * that it exposes no interactive element. The marquee row math it feeds is
 * pinned in `lib/timeline-lanes.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../../shared/types/project';
import { timelineLaneRowsForTrack } from '../../lib/timeline-lanes';
import { TimelineKeyframeLanes, TimelineLaneLabels } from './TimelineKeyframeLanes';

const VIEWPORT = { scrollFrame: 0, pixelsPerFrame: 2 };

function clipWith(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    assetId: 'asset-1',
    label: 'Clip A',
    startFrame: 10,
    durationFrames: 50,
    ...overrides,
  } as Clip;
}

const rowsFor = (clip: Clip) => timelineLaneRowsForTrack([clip], new Set([clip.id]));

const renderLanes = (clip: Clip): string =>
  renderToStaticMarkup(
    React.createElement(TimelineKeyframeLanes, { rows: rowsFor(clip), viewport: VIEWPORT }),
  );

describe('TimelineKeyframeLanes', () => {
  it('renders nothing for a clip without keyframe tracks', () => {
    expect(renderLanes(clipWith({}))).toBe('');
  });

  it('renders one read-only lane per active track with an accessible summary', () => {
    const html = renderLanes(clipWith({
      motionX: [{ frame: 10, value: 0 }, { frame: 60, value: 100 }],
    }));

    expect(html).toContain('data-timeline-keyframe-lanes');
    expect(html).toContain('data-timeline-lane="clip-1:x"');
    expect(html).toContain('aria-label="Keyframes for Clip A X"');
    expect(html).toContain('role="img"');
    expect(html).toContain('data-timeline-lane-dot="x:10"');
    expect(html).toContain('data-timeline-lane-dot="x:60"');
    // Read-only: no focusable or clickable targets, and no pointer surface.
    expect(html).not.toContain('<button');
    expect(html).toContain('pointer-events-none');
  });

  it('aligns the lane to the clip range in timeline pixels', () => {
    // startFrame 10 at 2 px/frame with scroll 0 -> left 20; 50 frames -> 100 px.
    const html = renderLanes(clipWith({
      motionX: [{ frame: 10, value: 0 }, { frame: 60, value: 100 }],
    }));
    expect(html).toContain('left:20px');
    expect(html).toContain('width:100px');
    // The dots use the Inspector's fraction inside that shared range.
    expect(html).toContain('left:0%');
    expect(html).toContain('left:100%');
  });

  it('normalizes each dot vertically by its own lane value range', () => {
    const html = renderLanes(clipWith({
      motionX: [{ frame: 10, value: 0 }, { frame: 60, value: 100 }],
    }));
    // Minimum value sits at the bottom inset, maximum at the top inset.
    expect(html).toContain('top:16px');
    expect(html).toContain('top:4px');
  });

  it('renders one row per active track across motion, opacity and volume', () => {
    const html = renderLanes(clipWith({
      motionRot: [{ frame: 10, value: 0 }, { frame: 20, value: 45 }],
      opacityTrack: [{ frame: 10, value: 0 }, { frame: 20, value: 1 }],
      volumeDb: [{ frame: 10, value: -6 }, { frame: 20, value: 0 }],
    }));
    expect((html.match(/data-timeline-lane="/g) ?? []).length).toBe(3);
    expect(html).toContain('aria-label="Keyframes for Clip A Rotation"');
    expect(html).toContain('aria-label="Keyframes for Clip A Opacity"');
    expect(html).toContain('aria-label="Keyframes for Clip A Volume"');
  });
});

describe('TimelineLaneLabels', () => {
  it('renders one header row per lane, in the same order, with a full title', () => {
    const rows = rowsFor(clipWith({
      motionX: [{ frame: 10, value: 0 }],
      opacityTrack: [{ frame: 10, value: 0 }, { frame: 20, value: 1 }],
    }));
    const html = renderToStaticMarkup(React.createElement(TimelineLaneLabels, { rows }));

    expect((html.match(/data-timeline-lane-label="/g) ?? []).length).toBe(2);
    expect(html).toContain('data-timeline-lane-label="clip-1:x"');
    expect(html).toContain('data-timeline-lane-label="clip-1:opacity"');
    expect(html).toContain('title="Clip A · X"');
    expect(html).toContain('title="Clip A · Opacity"');
  });

  it('renders nothing without rows', () => {
    expect(renderToStaticMarkup(React.createElement(TimelineLaneLabels, { rows: [] }))).toBe('');
  });
});
