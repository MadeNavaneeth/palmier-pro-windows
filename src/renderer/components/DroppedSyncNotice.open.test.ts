import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({
  openRefusal: null as { detail: string } | null,
  droppedSync: null,
  undoRefusal: null,
  clearOpenRefusal: vi.fn(), clearDroppedSync: vi.fn(), clearUndoRefusal: vi.fn(),
}));
const timeline = vi.hoisted(() => ({ rippleRefusal: null, clearRippleRefusal: vi.fn() }));
const ui = vi.hoisted(() => ({ languagePreference: 'de' }));
vi.mock('../store/project', () => ({ useProjectStore: (select: (s: typeof project) => unknown) => select(project) }));
vi.mock('../store/timeline', () => ({ useTimelineStore: (select: (s: typeof timeline) => unknown) => select(timeline) }));
vi.mock('../store/ui', () => ({ useUiStore: (select: (s: typeof ui) => unknown) => select(ui) }));
const { DroppedSyncNotice } = await import('./DroppedSyncNotice');
afterEach(() => { project.openRefusal = null; });
const render = () => renderToStaticMarkup(React.createElement(DroppedSyncNotice));

describe('app-level project open refusal', () => {
  it('renders a localized, dismissible status and escapes the refusal detail', () => {
    project.openRefusal = { detail: 'Reload before saving. <unsafe>' };
    const html = render();
    expect(html).toContain('role="status"');
    expect(html).toContain('data-open-refusal-notice');
    expect(html).toContain('type="button"');
    expect(html).toContain('<span lang="en">Could not open the project.</span>');
    expect(html).toContain('Reload before saving. &lt;unsafe&gt;');
    expect(html).not.toContain('<unsafe>');
  });
  it('renders no notice for cancellation and a generic notice for empty detail', () => {
    expect(render()).toBe('');
    project.openRefusal = { detail: '' };
    expect(render()).toContain('Could not open the project.');
  });
});
