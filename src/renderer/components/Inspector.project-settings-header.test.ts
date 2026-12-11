/**
 * The no-selection Inspector header (upstream PR #526): a clapperboard
 * "Project Settings" header with the project duration at the right, over one
 * Canvas group holding the resolution, frame rate, and aspect ratio controls.
 *
 * Rendered to static markup because the contract is the header shape and
 * which fields the group carries; the settings writes themselves are pinned
 * by the stores they already flow through. The branch placement (header only
 * with no selection, clip-selected header untouched) is checked against the
 * source, since rendering the whole Inspector needs a seeded project.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';

// The Canvas group reads the project settings and applies edits through the
// timeline store. A stand-in keeps the module import inert and makes the
// settings the test's input.
vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) => selector({
    project: { settings: { width: 1920, height: 1080, fps: 30 } },
    applyProjectSettings: () => {},
  }),
}));

vi.mock('../store/grade-presets', () => ({
  useGradePresetsStore: (selector: (state: unknown) => unknown) => selector({
    presets: [],
    save: async () => null,
    remove: async () => false,
  }),
}));

const { ProjectSettingsHeader, ProjectSettingsSection } = await import('./Inspector');

const source = readFileSync(new URL('./Inspector.tsx', import.meta.url), 'utf8');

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

  it('keeps the separate Project and Settings blocks out of every branch', () => {
    expect(source).not.toContain('title="Project"');
    expect(source).not.toContain('title="Settings"');
    expect(source).toContain('<InspectorSection title="Canvas">');
  });

  it('shows the header only in the no-selection branch', () => {
    const clipBranchIndex = source.indexOf('const isAudio');
    const headerIndex = source.indexOf('<ProjectSettingsHeader');
    expect(headerIndex).toBeGreaterThan(-1);
    expect(headerIndex).toBeLessThan(clipBranchIndex);
    expect(source.indexOf('<ProjectSettingsHeader', headerIndex + 1)).toBe(-1);
    // The duration in the header is the no-selection branch's own value.
    expect(source.slice(headerIndex, clipBranchIndex)).toContain('projectDurationFrames');
  });

  it('leaves the clip-selected header as it was', () => {
    expect(source).toContain('capitalize">{clip.type}');
    expect(source).toContain('>Inspector</h2>');
  });
});
