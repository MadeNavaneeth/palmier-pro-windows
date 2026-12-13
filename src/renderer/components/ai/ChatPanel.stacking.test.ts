/**
 * Agent chat stacking (upstream PR #558, layout half).
 *
 * Upstream removed the overlay stack that drew the message list under the
 * floating tab bar: the tab bar became a sibling above the list, so
 * messages clip at the bar instead of scrolling through it into the
 * titlebar, and the compensating top inset went away with the overlay.
 *
 * This port's panel already had that shape — the header is a sibling
 * above the scroll area in a column flex, with no absolute positioning
 * anywhere in the panel — so nothing in ChatPanel changed for #558. What
 * is pinned here is the contract, so a future restyle cannot quietly
 * reintroduce an overlay list that scrolls under its own header.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

type MockMessage = { role: string; content: string };

const state = vi.hoisted(() => ({
  current: {
    messages: [
      { role: 'user', content: 'first message' },
      { role: 'assistant', content: 'second message' },
    ] as MockMessage[],
    isStreaming: false,
    isConfigured: true,
    sendMessage: () => {},
    cancelStream: () => {},
    clearHistory: () => {},
    plan: [] as never[],
  },
}));

vi.mock('../../store/ai', () => {
  const useAiStore = Object.assign(
    (selector?: (s: typeof state.current) => unknown) =>
      selector ? selector(state.current) : state.current,
    { setState: () => {} },
  );
  return { useAiStore };
});

const { ChatPanel } = await import('./ChatPanel');

function render(): string {
  return renderToStaticMarkup(React.createElement(ChatPanel));
}

/**
 * Returns the [start, end] offsets of the element opening at `openIndex`,
 * counting nested `<div>` tags so a message can be proven to sit inside the
 * scroll box rather than merely after its opening tag.
 */
function elementRange(html: string, openIndex: number): { start: number; end: number } {
  const tag = /<\/?div\b/g;
  tag.lastIndex = openIndex;
  let depth = 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    if (match[0] === '</div') depth -= 1;
    else depth += 1;
    if (depth === 0) return { start: openIndex, end: match.index };
  }
  throw new Error('unbalanced <div> in rendered markup');
}

afterEach(() => {
  state.current.isConfigured = true;
  state.current.messages = [
    { role: 'user', content: 'first message' },
    { role: 'assistant', content: 'second message' },
  ];
});

describe('Agent chat stacking (upstream PR #558)', () => {
  it('stacks the header above the message list instead of overlaying it', () => {
    const html = render();

    const header = html.indexOf('panel-header');
    const firstMessage = html.indexOf('first message');
    expect(header).toBeGreaterThanOrEqual(0);
    expect(firstMessage).toBeGreaterThan(header);

    // The list scrolls in its own box between the header and the composer:
    // a sibling in the column flex, never an absolutely positioned layer.
    // The scroll box itself opens after the header, and both messages are
    // descendants of it rather than merely later in the markup.
    const scrollBoxClass = html.indexOf('min-h-0 flex-1 space-y-3 overflow-y-auto p-3');
    const scrollBox = elementRange(html, html.lastIndexOf('<div', scrollBoxClass));
    expect(scrollBox.start).toBeGreaterThan(header);
    expect(firstMessage).toBeGreaterThan(scrollBox.start);
    expect(firstMessage).toBeLessThan(scrollBox.end);
    expect(html.indexOf('second message')).toBeLessThan(scrollBox.end);

    // The composer (the prompt textarea) is outside the scroll box, so it
    // cannot scroll away with the transcript.
    const composer = html.indexOf('Ask Palmier Agent');
    expect(composer).toBeGreaterThan(scrollBox.end);
    expect(html).not.toContain('absolute');
  });

  it('keeps the same stacking when the provider is not configured', () => {
    state.current.isConfigured = false;
    const html = render();

    expect(html.indexOf('Connect a provider')).toBeGreaterThan(html.indexOf('panel-header'));
    expect(html).not.toContain('absolute');
  });
});
