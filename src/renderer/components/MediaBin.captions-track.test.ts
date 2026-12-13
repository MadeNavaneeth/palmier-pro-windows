/**
 * Captions audio-track picker rendering (upstream PR #429). No DOM harness
 * exists, so the presentational field is rendered to static markup: the
 * control must stay out of the way for single-stream assets, and a
 * multi-stream asset lists Default first plus one row per embedded stream.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CaptionAudioTrackField } from './MediaBin';
import type { AudioTrackChoice } from '../lib/audio-track-picker';

const MULTI: AudioTrackChoice[] = [
  { trackIndex: 0, streamIndex: 1, streamId: '0x1', codec: 'aac', channels: 2, language: 'en' },
  { trackIndex: 1, streamIndex: 3, streamId: '0x3', codec: 'ac3', channels: 6 },
];

const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

beforeEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages: ['en-US'], language: 'en-US' },
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    value: originalNavigator,
    configurable: true,
  });
});

function render(
  tracks: readonly AudioTrackChoice[],
  value = '',
  disabled = false,
): string {
  return renderToStaticMarkup(React.createElement(CaptionAudioTrackField, {
    tracks,
    value,
    onChange: () => {},
    disabled,
  }));
}

describe('CaptionAudioTrackField (#429)', () => {
  it('lists Default first, then every embedded audio stream', () => {
    const markup = render(MULTI);

    expect(markup).toContain('Audio track');
    expect(markup).toContain('data-caption-track');
    // Field's label is not associated with the select, so the control
    // carries its own accessible name.
    expect(markup).toContain('aria-label="Audio track"');
    expect(markup).toContain('>Default</option>');
    expect(markup).toContain('Track 0 - aac, 2 ch, en');
    expect(markup).toContain('Track 1 - ac3, 6 ch');
    // Omission is the default: no option is selected over Default.
    expect(markup).toMatch(/value=""[^>]*selected/);
  });

  it('marks the chosen stream as selected', () => {
    const markup = render(MULTI, '1');

    expect(markup).toMatch(/value="1"[^>]*selected/);
    expect(markup).not.toMatch(/value=""[^>]*selected/);
  });

  it('hides the control for a single-stream asset', () => {
    expect(render([{ trackIndex: 0, streamIndex: 1, codec: 'aac', channels: 2 }])).toBe('');
  });

  it('hides the control when the probe found no audio', () => {
    expect(render([])).toBe('');
  });

  it('follows the busy state of the panel', () => {
    expect(render(MULTI, '', true)).toContain('disabled=""');
    expect(render(MULTI, '', false)).not.toContain('disabled=""');
  });
});
