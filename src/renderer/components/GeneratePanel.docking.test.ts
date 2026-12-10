/**
 * Docked generation panel (upstream PR #559): Generate is a flat strip
 * under the media grid, not a floating modal card over it. The media grid
 * lives in MediaBin's scroll area above this panel and stays visible and
 * scrollable while the panel is open; the panel's top divider carries the
 * resize handle (the workspace Divider pattern), and the prompt well uses
 * the larger radius. Rendered to static markup because no DOM harness
 * exists here; the height clamp behind the drag is pinned in
 * GeneratePanel.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GENERATE_PANEL_DEFAULT_HEIGHT } from './GeneratePanel';

// The panel reads the library for reference-image choices; the store
// stand-in only keeps the module import inert (effects never run here).
vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) =>
    selector({ project: { media: [] } }),
}));

const { GeneratePanel } = await import('./GeneratePanel');

function renderPanel(): string {
  return renderToStaticMarkup(
    React.createElement(GeneratePanel, {
      projectFps: 30,
      onClose: () => {},
      onImported: () => {},
    }),
  );
}

describe('GeneratePanel docking (upstream PR #559)', () => {
  it('renders as a docked strip, not a floating modal', () => {
    const html = renderPanel();

    expect(html).toContain('data-generate-panel');
    expect(html).not.toContain('fixed inset-0');
    expect(html).not.toContain('aria-modal');
    expect(html).not.toContain('role="dialog"');
    // Flat strip on the panel surface, separated from the grid by its top
    // divider, at the default docked height.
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
  });

  it('keeps the generation form intact inside the docked panel', () => {
    const html = renderPanel();

    expect(html).toContain('AI Generate');
    expect(html).toContain('aria-label="Close"');
    expect(html).toContain('Describe what to generate');
    // Prompt well radius (upstream PR #559: xl -> lg on the docked panel).
    expect(html).toContain('resize-none rounded-lg');
    expect(html).toContain('>Generate</button>');
  });
});
