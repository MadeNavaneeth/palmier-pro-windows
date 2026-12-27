/** Same-fiber hook update regression; deliberately not a DOM/media playback test. */
import { expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { SourcePlaceStrip } from './MediaBin';
import { useTimelineStore } from '../store/timeline';
import { useMediaPanelStore } from '../store/media-panel';
import { useUiStore } from '../store/ui';
import { createEmptyProject } from '../../shared/types/project';

it('keeps source placement hook order stable across media selection changes', async () => {
  const beforeProject = useTimelineStore.getState().project;
  const beforeSelection = useMediaPanelStore.getState().selection;
  const beforeLocale = useUiStore.getState().languagePreference;
  // The client reconciler needs an event target even though our harness
  // commits no DOM. Render real SourcePlaceStrip JSX separately as markup.
  const doc = {
    nodeType: 9, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    activeElement: null, body: {}, documentElement: {}, defaultView: null as unknown,
  };
  const win = { document: doc, HTMLIFrameElement: class {} };
  doc.defaultView = win;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const container = {
    nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as HTMLElement;
  const errors: string[] = [];
  const root = createRoot(container, { onUncaughtError: (err) => { errors.push(String(err)); } });
  const project = createEmptyProject();
  project.media = ([['v', 'video'], ['a', 'audio'], ['i', 'image']] as const).map(([id, type]) => ({
    id, type, path: `C:/fixture/${id}`, filename: id, duration: 60, fileSize: 1,
    addedAt: new Date().toISOString(),
  }));
  useTimelineStore.setState({ project });
  useUiStore.setState({ languagePreference: 'en' });
  useMediaPanelStore.getState().adoptSelectionIds([]);
  let rendered: ReturnType<typeof SourcePlaceStrip> = null;
  function Harness() {
    // Invoke the component within a real client fiber to check the hooks
    // during updates, but do not commit media DOM in this Node test.
    rendered = SourcePlaceStrip();
    return null;
  }
  function expectMarkup(showStrip: boolean, showVideo: boolean): void {
    expect(errors).toEqual([]);
    const html = rendered === null ? '' : renderToStaticMarkup(rendered);
    expect(html.includes('data-source-place-strip')).toBe(showStrip);
    expect(html.includes('data-source-monitor')).toBe(showVideo);
    if (showStrip) {
      expect(html).toContain('aria-label="Placement mode"');
      expect(html).toContain('aria-label="Target track"');
    }
  }
  try {
    flushSync(() => root.render(React.createElement(Harness)));
    expectMarkup(false, false);
    const cases = [
      { ids: ['v'], strip: true, video: true },
      { ids: ['a'], strip: true, video: false },
      { ids: ['i'], strip: false, video: false },
      { ids: ['v', 'a'], strip: false, video: false },
      { ids: [], strip: false, video: false },
      { ids: ['v'], strip: true, video: true },
    ];
    for (const { ids, strip, video } of cases) {
      flushSync(() => {
        useMediaPanelStore.getState().adoptSelectionIds(ids);
        root.render(React.createElement(Harness));
      });
      expectMarkup(strip, video);
    }
  } finally {
    flushSync(() => root.unmount());
    useTimelineStore.setState({ project: beforeProject });
    useMediaPanelStore.setState({ selection: beforeSelection });
    useUiStore.setState({ languagePreference: beforeLocale });
    // Drain React's callback before restoring the Node environment.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.unstubAllGlobals();
  }
});
