import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SlipTwoUpPanel } from './SlipTwoUp';
import type { SlipViewerIntent } from '../../lib/slip-preview-request';
import type { SlipViewerPair } from '../../lib/slip-preview-queue';

vi.mock('../../store/ui', () => ({
  useUiStore: (selector: (state: { languagePreference: string }) => unknown) =>
    selector({ languagePreference: 'fr' }),
}));

function pair(first: number, gestureId = Symbol()): SlipViewerPair {
  const request = {
    scopeId: null, clipId: 'v', assetId: 'a', projectCreatedAt: 'create', projectUpdatedAt: 'edit',
    projectFps: 30, firstSourceFrame: first, lastSourceFrame: first + 99,
  };
  const sourceIdentityMaterial = 'synthetic-source-material';
  const intent: SlipViewerIntent = { gestureId, key: JSON.stringify([request, sourceIdentityMaterial]), request, sourceIdentityMaterial };
  return {
    intent, result: {
      status: 'ready', firstSourceFrame: first, lastSourceFrame: first + 99,
      first: { width: 2, height: 1, rgba: new Uint8Array(8) }, last: null,
    },
  };
}

describe('two-up renderer layout', () => {
  it('renders both non-interactive panes over the scaled viewer, with honest old-frame labels while loading', () => {
    const old = pair(20);
    const next = pair(60, old.intent.gestureId);
    const html = renderToStaticMarkup(React.createElement(SlipTwoUpPanel, {
      view: { intent: next.intent, status: 'loading', displayed: old }, displayWidth: 480, displayHeight: 270,
    }));
    expect(html).toContain('aria-label="Slip preview"');
    expect(html).toContain('lang="en"');
    expect(html).toContain('data-slip-two-up="true"');
    expect(html).toContain('pointer-events-none');
    expect(html).toContain('width:480px;height:270px');
    expect(html).toContain('data-slip-pane="start"');
    expect(html).toContain('data-slip-pane="end"');
    expect(html).toContain('00:00:00:20');
    expect(html).toContain('00:00:03:29');
    expect(html).not.toContain('00:00:02:00');
    expect(html).toContain('Updating preview…');
  });

  it('shows an unavailable pane instead of reusing unrelated pixels; suppresses zero-sized viewers', () => {
    const shown = pair(20);
    const props = { view: { intent: shown.intent, status: 'ready' as const, displayed: shown }, displayWidth: 240, displayHeight: 135 };
    const html = renderToStaticMarkup(React.createElement(SlipTwoUpPanel, props));
    expect(html).toContain('Preview unavailable');
    expect(html).toContain('<canvas');
    expect(renderToStaticMarkup(React.createElement(SlipTwoUpPanel, { ...props, displayWidth: 0 }))).toBe('');
  });
});
