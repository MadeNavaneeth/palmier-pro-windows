/**
 * Docked generation panel (upstream PR #559): Generate is a flat strip
 * under the media grid, not a floating modal card over it. The media grid
 * lives in MediaBin's scroll area above this panel and stays visible and
 * scrollable while the panel is open; the panel's top divider carries the
 * resize handle (the workspace Divider pattern), and the prompt well uses
 * the larger radius. The view is a pure function of the controller lifted
 * into MediaBin (`useGeneratePanel`), so switching media tabs — which
 * unmounts this view — remounts it over the surviving in-flight state:
 * the preservation case below renders one running controller twice and
 * expects the progress + cancel control both times. The height clamp
 * behind open/reset/resize is pinned in GeneratePanel.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GENERATE_PANEL_DEFAULT_HEIGHT,
  type GeneratePanelController,
} from './GeneratePanel';

// The hook reads the library for reference-image choices; the view never
// calls it, and the stand-in only keeps the module import inert.
vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) =>
    selector({ project: { media: [] } }),
}));

const { GeneratePanel } = await import('./GeneratePanel');

/** Idle controller; per-test overrides paint the state under test. */
function generation(overrides: Partial<GeneratePanelController> = {}): GeneratePanelController {
  return {
    providers: [],
    type: 'image',
    onTypeChange: () => {},
    prompt: '',
    onPromptChange: () => {},
    referenceId: '',
    onReferenceChange: () => {},
    referenceChoices: [],
    providerId: '',
    onProviderChange: () => {},
    modelId: '',
    onModelChange: () => {},
    modelGroups: [],
    selectedCapabilities: undefined,
    durationSeconds: 5,
    onDurationChange: () => {},
    running: false,
    progressPercent: 0,
    progressMessage: '',
    error: '',
    canSubmit: false,
    remoteCancellationUnavailable: false,
    requestedHeight: GENERATE_PANEL_DEFAULT_HEIGHT,
    onRequestedHeightChange: () => {},
    onSubmit: async () => {},
    onCancel: async () => {},
    ...overrides,
  };
}

function renderPanel(controller: GeneratePanelController = generation()): string {
  return renderToStaticMarkup(
    React.createElement(GeneratePanel, { generation: controller, onClose: () => {} }),
  );
}

describe('GeneratePanel docking (upstream PR #559)', () => {
  it('renders as a docked strip, not a floating modal', () => {
    const html = renderPanel();

    expect(html).toContain('data-generate-panel');
    expect(html).toContain('data-tour-anchor="generation-panel"');
    expect(html).not.toContain('fixed inset-0');
    expect(html).not.toContain('aria-modal');
    expect(html).not.toContain('role="dialog"');
    // Flat strip on the panel surface, separated from the grid by its top
    // divider, at the default docked height (unclamped while the container
    // height is still unknown, before the ResizeObserver's first measure).
    expect(html).toContain('border-t border-white/10');
    expect(html).toContain('bg-surface-1');
    expect(html).toContain(`height:${GENERATE_PANEL_DEFAULT_HEIGHT}px`);
  });

  it('carries the divider resize handle with the sibling splitter semantics', () => {
    const html = renderPanel();

    expect(html).toContain('data-generate-resize-handle');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="horizontal"');
    expect(html).toContain('aria-label="Resize generation panel"');
    expect(html).toContain('cursor-row-resize');
    // Keyboard-operable separator: tab stop plus ARIA value triplet
    // (container height unknown in static markup, so the fallback bound
    // and the default height are what render).
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-valuemin="160"');
    expect(html).toContain('aria-valuemax="480"');
    expect(html).toContain('aria-valuenow="320"');
  });

  it('renders the requested height from the surviving controller (remount)', () => {
    // The requested height lives in MediaBin's controller, not the view,
    // so a tab-switch remount keeps the user's resized height instead of
    // resetting to the default; the view still applies its clamp.
    const resized = generation({ requestedHeight: 200 });

    const first = renderPanel(resized);
    const remounted = renderPanel(resized);

    expect(first).toContain('height:200px');
    expect(remounted).toContain('height:200px');
    expect(remounted).toContain('aria-valuenow="200"');
  });

  it('keeps the generation form intact inside the docked panel', () => {
    const html = renderPanel();

    expect(html).toContain('AI Generate');
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('Describe what to generate');
    // Prompt well radius (upstream PR #559: xl -> lg on the docked panel).
    expect(html).toContain('resize-none rounded-lg');
    expect(html).toContain('>Generate</button>');
    expect(html).not.toContain('Cancel Generation');
  });

  it('restores an in-flight generation when the view remounts (tab switch)', () => {
    // MediaBin owns the controller above its tab switch, so leaving and
    // returning to the Media tab remounts this view over the same
    // running state: draft prompt, progress and the cancel control must
    // all come back, and the placeholder submit must not reappear.
    const running = generation({
      running: true,
      prompt: 'a lighthouse at dawn',
      progressPercent: 42,
      progressMessage: 'Generating…',
    });

    const first = renderPanel(running);
    const remounted = renderPanel(running);

    for (const html of [first, remounted]) {
      expect(html).toContain('a lighthouse at dawn');
      expect(html).toContain('Generating…');
      expect(html).toContain('42%');
      expect(html).toContain('Cancel Generation');
      expect(html).not.toContain('>Generate</button>');
    }
    expect(remounted).toBe(first);
  });
});