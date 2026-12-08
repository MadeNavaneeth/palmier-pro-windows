/**
 * The timeline's editable keyframe lane stack (upstream #535-541 remainder).
 *
 * Rendered to static markup: the contract is which rows exist, what each
 * announces, where its dots land, and that the dots are now focusable edit
 * targets with the Inspector's labels and shortcuts. Gesture behaviour is
 * event-level and shares the Inspector's planning and writer rules in
 * `lib/keyframe-lane-edit.ts`; the geometry it maps through is pinned in
 * `lib/timeline-lanes.test.ts` and `lib/keyframe-lane.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../../shared/types/project';
import { timelineLaneRowsForTrack } from '../../lib/timeline-lanes';
import { TimelineKeyframeLanes, TimelineLaneLabels } from './TimelineKeyframeLanes';

// The lanes read the editor controller from the timeline store for commits.
// Static markup never fires a gesture, so a stub is enough to make the
// component renderable outside a whole seeded project.
vi.mock('../../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) => selector({
    // Insert-at-playhead reads the same scope playhead the Inspector does.
    getScopeTimeline: () => ({ playheadFrame: 35, clips: [] }),
    controller: {
      setClipOpacityTrack: () => true,
      applyClipProperties: () => ({ changedClipIds: [], skippedClipIds: [] }),
    },
  }),
}));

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

const renderLanes = (clip: Clip, locked = false): string =>
  renderToStaticMarkup(
    React.createElement(TimelineKeyframeLanes, {
      rows: rowsFor(clip),
      viewport: VIEWPORT,
      locked,
    }),
  );

describe('TimelineKeyframeLanes', () => {
  it('renders nothing for a clip without keyframe tracks', () => {
    expect(renderLanes(clipWith({}))).toBe('');
  });

  it('renders one editable lane per active track as a labelled group', () => {
    const html = renderLanes(clipWith({
      motionX: [{ frame: 10, value: 0 }, { frame: 60, value: 100 }],
    }));

    expect(html).toContain('data-timeline-keyframe-lanes');
    expect(html).toContain('data-timeline-lane="clip-1:x"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="X keyframe lane for Clip A"');
    expect(html).toContain('data-timeline-lane-dot="x:10"');
    expect(html).toContain('data-timeline-lane-dot="x:60"');
    // The stack is interactive now: the read-only pointer-events-none wrapper
    // is gone and the lane teaches the add gesture.
    expect(html).not.toContain('pointer-events-none select-none');
    expect(html).toContain('data-lane-add-hint');
    expect(html).toContain('Double-click to add a keyframe at the clicked frame');
  });

  it('renders each dot as a focusable button with the Inspector semantics', () => {
    const html = renderLanes(clipWith({
      motionX: [{ frame: 10, value: 0 }, { frame: 60, value: 100 }],
    }));

    expect((html.match(/<button/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-label="X keyframe at frame 10, 0 px"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-keyshortcuts="Delete Backspace Insert"');
    expect(html).toContain('press Insert to add a keyframe at the playhead');
    expect(html).toContain('Insert adds at the playhead');
    expect(html).toContain('Insert on a selected dot adds a keyframe at the playhead');
    expect(html).toContain('Alt+click or press Delete to remove this keyframe');
    expect(html).toContain('Alt+click or Delete to remove');
    expect(html).not.toContain('data-dragging');
  });

  it('keeps a locked track readable but inert', () => {
    const clip = clipWith({
      motionX: [{ frame: 10, value: 0 }, { frame: 60, value: 100 }],
    });
    const html = renderLanes(clip, true);

    // The lane and its dots still render and announce, but no gesture may
    // write: the track lock is enforced here, not only on the clip row.
    expect(html).toContain('data-timeline-lane="clip-1:x"');
    expect(html).toContain('data-timeline-lane-dot="x:10"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('opacity-50');
    expect(html).toContain('Track locked');
    // Unlocked markup carries no inert marker.
    expect(renderLanes(clip)).not.toContain('aria-disabled');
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
    expect(html).toContain('aria-label="Rotation keyframe lane for Clip A"');
    expect(html).toContain('aria-label="Opacity keyframe lane for Clip A"');
    expect(html).toContain('aria-label="Volume keyframe lane for Clip A"');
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
