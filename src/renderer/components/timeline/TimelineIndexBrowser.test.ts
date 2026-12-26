/**
 * Static coverage for the timeline Index surface (upstream #504 / #552).
 *
 * The Index owns compact Transcript / Markers mode tabs. Markers is the
 * implemented review browser; Transcript lists the timeline's placed
 * caption clips (see TranscriptIndexBrowser.test.ts) and keeps the honest
 * empty state pointing at the Captions tab when none exist.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TimelineMarker } from '../../../shared/editor/markers';

const mockState = vi.hoisted(() => ({
  markers: [] as TimelineMarker[],
}));

vi.mock('../../store/timeline', () => ({
  useTimelineStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({
      controller: { getMarkers: () => mockState.markers },
      getScopeTimeline: () => ({ tracks: [], clips: [], playheadFrame: 0 }),
      getProjectFps: () => 30,
      selectClip: () => {},
      deselectAll: () => {},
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
      selectedMarkerIds: new Set<string>(),
    }),
    { getState: () => ({ project: { updatedAt: 1 } }) },
  ),
}));

const { TimelineIndexBrowser, timelineIndexModeForKey } = await import('./TimelineIndexBrowser');

describe('TimelineIndexBrowser (#504/#552)', () => {
  it('opens on the Markers mode with the marker review list', () => {
    mockState.markers = [{
      id: 'm-1', name: 'Opening beat', startFrame: 15, durationFrames: 0,
      color: '#3b82f6', comment: '', status: 'open',
    }];
    const html = renderToStaticMarkup(React.createElement(TimelineIndexBrowser));
    expect(html).toContain('role="tablist"');
    expect(html).toContain('>Transcript<');
    expect(html).toContain('>Markers<');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('id="timeline-index-tab-markers"');
    expect(html).toContain('aria-controls="timeline-index-panel-markers"');
    expect(html).toContain('id="timeline-index-panel-markers"');
    expect(html).toContain('aria-labelledby="timeline-index-tab-markers"');
    expect(html).toContain('Opening beat');
    expect(html).toContain('aria-label="Timeline markers"');
  });

  it('maps tablist navigation keys to modes and ignores other keys', () => {
    // The handler stops propagation for exactly the keys this helper accepts,
    // so Home/arrows cannot also reach the global playhead shortcuts.
    expect(timelineIndexModeForKey('ArrowLeft')).toBe('transcript');
    expect(timelineIndexModeForKey('Home')).toBe('transcript');
    expect(timelineIndexModeForKey('ArrowRight')).toBe('markers');
    expect(timelineIndexModeForKey('End')).toBe('markers');
    expect(timelineIndexModeForKey('Enter')).toBeNull();
    expect(timelineIndexModeForKey('a')).toBeNull();
  });

  it('does not offer a transcript browser when there is no transcript', () => {
    mockState.markers = [];
    const html = renderToStaticMarkup(React.createElement(TimelineIndexBrowser));
    // Markers mode is the default; its empty state is the only panel shown.
    expect(html).toContain('Press M in the timeline to add a marker.');
    expect(html).not.toContain('No transcript to browse yet');
  });
});
