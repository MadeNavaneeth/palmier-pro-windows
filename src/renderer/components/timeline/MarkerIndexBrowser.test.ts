/**
 * Rendered and unit coverage for the marker review browser (upstream #552).
 *
 * The pure helpers carry the behavior a static render cannot click through:
 * timeline ordering, search/status filtering, select-and-seek, and clamped
 * arrow-key row movement. The static markup pins which controls each row
 * offers (color, status, time, duration, comment, delete) and their labels.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditorController } from '../../../shared/editor/controller';
import type { TimelineMarker } from '../../../shared/editor/markers';
import { frameToTimecode, timecodeToFrame } from '../../../shared/utils/time';

const mockState = vi.hoisted(() => ({
  markers: [] as TimelineMarker[],
  selectedMarkerIds: new Set<string>(),
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({
      controller: { getMarkers: () => mockState.markers },
      getProjectFps: () => 30,
      project: {
        settings: { width: 1920, height: 1080 },
        updatedAt: 1,
        timeline: { markers: mockState.markers },
      },
      selectMarker: () => {},
      setPlayhead: () => {},
      deleteSelectedMarkers: () => true,
      updateMarker: () => true,
      clearMarkerSelection: () => {},
      selectedMarkerIds: mockState.selectedMarkerIds,
    }),
    { getState: () => ({ project: { updatedAt: 1 } }) },
  ),
}));

const { MarkerIndexBrowser, filterMarkerIndex, jumpToMarker, nameEditRestoresFocus, nextMarkerRowIndex } =
  await import('./MarkerIndexBrowser');

function marker(overrides: Partial<TimelineMarker>): TimelineMarker {
  return {
    id: 'm-1',
    name: 'Marker',
    startFrame: 0,
    durationFrames: 0,
    color: '#3b82f6',
    comment: '',
    status: 'open',
    ...overrides,
  };
}

function controllerMarkers(): TimelineMarker[] {
  const ctrl = new EditorController();
  ctrl.changeTimelineMarkers({ creates: [{ name: 'Intro', startFrame: 10, comment: 'pick', status: 'open' }] });
  ctrl.changeTimelineMarkers({ creates: [{ name: 'Review note', startFrame: 20, comment: 'needs fix', status: 'review' }] });
  ctrl.changeTimelineMarkers({ creates: [{ name: 'Outro', startFrame: 30, comment: 'done', status: 'resolved' }] });
  return ctrl.getMarkers();
}

describe('filterMarkerIndex (#552)', () => {
  it('sorts by start frame, then id', () => {
    const markers = controllerMarkers().reverse();
    expect(filterMarkerIndex(markers, '', null).map((m) => m.name))
      .toEqual(['Intro', 'Review note', 'Outro']);
  });

  it('filters by review status', () => {
    const filtered = filterMarkerIndex(controllerMarkers(), '', 'review');
    expect(filtered).toHaveLength(1);
    expect(filtered[0].name).toBe('Review note');
  });

  it('searches name and comment, case-insensitively and trimmed', () => {
    expect(filterMarkerIndex(controllerMarkers(), '  INTRO ', null).map((m) => m.name)).toEqual(['Intro']);
    expect(filterMarkerIndex(controllerMarkers(), 'needs', null).map((m) => m.name)).toEqual(['Review note']);
    expect(filterMarkerIndex(controllerMarkers(), 'nothing', null)).toEqual([]);
  });
});

describe('jumpToMarker', () => {
  it('selects the marker and seeks the playhead to its start', () => {
    const selected: string[] = [];
    const seeks: number[] = [];
    jumpToMarker(marker({ id: 'm-9', startFrame: 42 }), (id) => selected.push(id), (frame) => seeks.push(frame));
    expect(selected).toEqual(['m-9']);
    expect(seeks).toEqual([42]);
  });
});

describe('nextMarkerRowIndex', () => {
  it('moves by arrow keys and clamps at both ends', () => {
    expect(nextMarkerRowIndex(0, 'ArrowDown', 3)).toBe(1);
    expect(nextMarkerRowIndex(2, 'ArrowDown', 3)).toBe(2);
    expect(nextMarkerRowIndex(0, 'ArrowUp', 3)).toBe(0);
    expect(nextMarkerRowIndex(1, 'ArrowUp', 3)).toBe(0);
  });

  it('Home and End jump to the first and last rows', () => {
    expect(nextMarkerRowIndex(2, 'Home', 3)).toBe(0);
    expect(nextMarkerRowIndex(0, 'End', 3)).toBe(2);
  });
});

describe('MarkerIndexBrowser static markup', () => {
  it('renders rows in timeline order with time, duration, comment, and status controls', () => {
    mockState.markers = [
      marker({ id: 'b', name: 'Later', startFrame: 90, durationFrames: 45, comment: 'hold here', status: 'review' }),
      marker({ id: 'a', name: 'First', startFrame: 10 }),
    ];
    mockState.selectedMarkerIds = new Set(['a']);
    const html = renderToStaticMarkup(React.createElement(MarkerIndexBrowser));
    expect(html.indexOf('First')).toBeLessThan(html.indexOf('Later'));
    // Jump buttons carry the marker id for arrow-key focus movement.
    expect(html).toContain('data-marker-jump="a"');
    expect(html).toContain('data-marker-jump="b"');
    // Time shows the start timecode; duration shows seconds, dash when point.
    expect(html).toContain('value="00:00:00:10"');
    expect(html).toContain('aria-label="Duration in seconds for Later"');
    expect(html).toContain('value="1.5"');
    expect(html).toContain('placeholder="-"');
    // Comment field is always present with the stored text.
    expect(html).toContain('hold here');
    expect(html).toContain('aria-label="Comments for Later"');
    // Status dot and delete are labelled with the marker name.
    expect(html).toContain('aria-label="Status review for Later. Change status"');
    expect(html).toContain('aria-label="Delete Later"');
    // List semantics and the polite count for filter changes.
    expect(html).toContain('aria-label="Timeline markers"');
    expect(html).toContain('2 markers shown');
    expect(html).toContain('aria-label="Status filter"');
  });

  it('shows the add-a-marker empty state when there are no markers', () => {
    mockState.markers = [];
    const html = renderToStaticMarkup(React.createElement(MarkerIndexBrowser));
    expect(html).toContain('No markers');
    expect(html).toContain('Press M in the timeline to add a marker.');
  });
});

describe('nameEditRestoresFocus', () => {
  it('restores focus after Enter and Escape, but not after an ordinary blur', () => {
    // A Tab keydown ends the edit through blur; restoring focus to the jump
    // button there would override the user's Tab target.
    expect(nameEditRestoresFocus('enter')).toBe(true);
    expect(nameEditRestoresFocus('escape')).toBe(true);
    expect(nameEditRestoresFocus('blur')).toBe(false);
  });
});

describe('marker timecode display', () => {
  it('round-trips for marker display', () => {
    for (const frame of [0, 30, 90, 250] as const) {
      expect(timecodeToFrame(frameToTimecode(frame, 30), 30)).toBe(frame);
    }
  });
});
