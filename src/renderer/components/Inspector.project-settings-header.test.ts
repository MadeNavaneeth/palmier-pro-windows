/**
 * The no-selection Inspector header (upstream PR #526): a clapperboard
 * "Project Settings" header with the project duration at the right, over one
 * Canvas group holding the resolution, frame rate, and aspect ratio controls.
 *
 * Rendered to static markup because the contract is the header shape, which
 * fields the group carries, and which selection branch shows which header;
 * the settings writes themselves are pinned by the stores they already flow
 * through. The branch tests render the whole Inspector with no-selection
 * and title-clip fixtures, so they assert what a user sees in each branch
 * rather than where the JSX sits in the source.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Clip } from '../../shared/types/project';

// The Inspector and the Canvas group read selection, settings, and the
// controller from the timeline store. A stand-in keeps the module import
// inert and makes the clips, selection, and settings the test's input.
const state = vi.hoisted(() => ({
  clips: [] as Clip[],
  selectedIds: new Set<string>(),
}));

vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) => selector({
    getScopeTimeline: () => ({ clips: state.clips, playheadFrame: 0 }),
    selectedClipIds: state.selectedIds,
    marqueeAnchorIds: null,
    project: {
      settings: { width: 1920, height: 1080, fps: 30 },
      timeline: { clips: state.clips },
      media: [],
    },
    applyProjectSettings: () => {},
    controller: { applyClipProperties: () => {} },
    setClipBlendMode: () => {},
    setClipOpacity: () => {},
    setClipFade: () => {},
    setClipTransition: () => {},
    removeSilenceForClip: async () => ({ removed: 0 }),
  }),
}));

// The project store is mocked for the same reason: its real zustand hook
// serves the initial state to a server render, so the rendered Name row
// would not show the fixture name.
vi.mock('../store/project', () => {
  const projectState = {
    name: 'My Project',
    filePath: null,
    markDirty: () => {},
    setName: () => {},
  };
  const useProjectStore = Object.assign(
    (selector: (state: typeof projectState) => unknown) => selector(projectState),
    { getState: () => projectState },
  );
  return { useProjectStore };
});

vi.mock('../store/grade-presets', () => ({
  useGradePresetsStore: (selector: (state: unknown) => unknown) => selector({
    presets: [],
    save: async () => null,
    remove: async () => false,
  }),
}));

const { Inspector, ProjectSettingsHeader, ProjectSettingsSection } = await import('./Inspector');

/** Only the fields the selected-clip Inspector reads matter here. */
function titleClip(): Clip {
  return {
    id: 'clip-1',
    type: 'title',
    label: 'Title 1',
    startFrame: 0,
    durationFrames: 90,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    blendMode: 'normal',
    text: 'Hello',
  } as Clip;
}

const renderInspector = () => renderToStaticMarkup(React.createElement(Inspector));

beforeEach(() => {
  state.clips = [];
  state.selectedIds = new Set<string>();
});

describe('Inspector Project Settings header (upstream #526)', () => {
  it('renders the clapperboard title with the duration at the right', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProjectSettingsHeader, { durationLabel: '12.3 s' }),
    );

    expect(html).toContain('data-project-settings-header');
    expect(html).toContain('<svg');
    expect(html).toContain('Project Settings');
    expect(html).toContain('12.3 s');
    // The duration follows the title in markup and is pushed to the right.
    expect(html.indexOf('Project Settings')).toBeLessThan(html.indexOf('12.3 s'));
    expect(html).toContain('ml-auto');
    expect(html).toContain('tabular-nums');
  });

  it('groups the project fields under one Canvas heading', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ProjectSettingsSection,
        null,
        React.createElement('div', null, 'Name ', React.createElement('span', null, 'My Project')),
      ),
    );

    expect(html).toContain('Canvas');
    expect(html).not.toContain('>Settings<');
    expect(html).toContain('My Project');
    expect(html).toContain('Resolution');
    expect(html).toContain('1920');
    expect(html).toContain('1080');
    expect(html).toContain('id="project-quality"');
    expect(html).toContain('Frame Rate');
    expect(html).toContain('id="project-fps"');
    expect(html).toContain('Aspect Ratio');
    expect(html).toContain('id="project-aspect"');
    // Upstream Canvas order: Resolution, Frame Rate, Aspect Ratio, with the
    // preserved Name row ahead of them.
    const nameIndex = html.indexOf('My Project');
    const resolutionIndex = html.indexOf('Resolution');
    const frameRateIndex = html.indexOf('Frame Rate');
    const aspectIndex = html.indexOf('Aspect Ratio');
    expect(nameIndex).toBeLessThan(resolutionIndex);
    expect(resolutionIndex).toBeLessThan(frameRateIndex);
    expect(frameRateIndex).toBeLessThan(aspectIndex);
  });

  it('shows the Project Settings header only with no selection', () => {
    const html = renderInspector();

    expect(html).toContain('data-project-settings-header');
    expect(html).toContain('Project Settings');
    // The no-selection duration sits in the header (empty timeline: 0.0 s),
    // and the preserved project Name row is inside Canvas.
    expect(html).toContain('0.0 s');
    expect(html.indexOf('Project Settings')).toBeLessThan(html.indexOf('Canvas'));
    expect(html).toContain('My Project');
    expect(html).toContain('id="project-quality"');
    expect(html).toContain('id="project-fps"');
    expect(html).toContain('id="project-aspect"');
    // The separate Project/Settings blocks and the clip header are gone here.
    expect(html).not.toContain('>Project<');
    expect(html).not.toContain('>Settings<');
    expect(html).not.toContain('>Inspector</h2>');
  });

  it('keeps the clip-selected Inspector header and hides Project Settings', () => {
    state.clips = [titleClip()];
    state.selectedIds = new Set(['clip-1']);

    const html = renderInspector();

    expect(html).toContain('>Inspector</h2>');
    expect(html).toContain('capitalize');
    expect(html).toContain('>title<');
    expect(html).toContain('Title 1');
    expect(html).not.toContain('data-project-settings-header');
    expect(html).not.toContain('Project Settings');
  });
});
