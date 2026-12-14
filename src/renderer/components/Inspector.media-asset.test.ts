/**
 * The selected-media-asset panel (upstream PR #491) rendered to static
 * markup: the header names the file, the File section shows only probed
 * fields, and the Generated section appears only when the asset carries
 * generation provenance -- with the full reference path kept in its
 * tooltip. The Windows model has no generation prompt, aspect ratio or
 * reference list, so none of those are presented here.
 */

import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MediaAsset } from '../../shared/types/project';

vi.mock('../store/timeline', () => ({
  useTimelineStore: (selector: (state: unknown) => unknown) => selector({
    getScopeTimeline: () => ({ clips: [] }),
    project: { media: [], settings: { fps: 30 } },
  }),
}));

const { MediaAssetInfo } = await import('./Inspector');

const VIDEO: MediaAsset = {
  id: 'asset-1',
  path: 'C:/library/clips/harbour.mp4',
  filename: 'harbour.mp4',
  type: 'video',
  duration: 2750,
  width: 1920,
  height: 1080,
  fps: 29.97,
  codec: 'h264',
  audioCodec: 'aac',
  fileSize: 1572864,
  addedAt: '2026-01-01T00:00:00.000Z',
};

function render(media: MediaAsset): string {
  return renderToStaticMarkup(React.createElement(MediaAssetInfo, { asset: media, fps: 30 }));
}

describe('MediaAssetInfo (upstream PR #491 selection panel)', () => {
  it('shows the file header and probed rows for a video asset', () => {
    const html = render(VIDEO);
    expect(html).toContain('harbour.mp4');
    // Section and row labels render through t() (English byte-identical).
    expect(html).toContain('>File<');
    expect(html).toContain('Type');
    expect(html).toContain('Dimensions');
    expect(html).toContain('Video codec');
    expect(html).toContain('Audio codec');
    expect(html).toContain('Path');
    expect(html).toContain('1920');
    expect(html).toContain('1080');
    expect(html).toContain('29.97 fps');
    expect(html).toContain('1m 31s');
    expect(html).toContain('h264');
    expect(html).toContain('aac');
    expect(html).toContain('1.5 MB');
    // The full path stays reachable when the row truncates.
    expect(html).toContain('title="C:/library/clips/harbour.mp4"');
    expect(html).not.toContain('Generated');
  });

  it('adds the provenance the model carries for a generated asset', () => {
    const html = render({
      ...VIDEO,
      generatedBy: {
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        costCredits: 12.5,
        referenceImagePath: 'C:/library/stills/harbour-dusk.png',
      },
    });
    expect(html).toContain('Generated');
    expect(html).toContain('fal / fal-ai/flux/dev');
    expect(html).toContain('12.5 cr');
    expect(html).toContain('harbour-dusk.png');
    expect(html).toContain('title="C:/library/stills/harbour-dusk.png"');
  });

  it('shows no dimensions for an audio asset', () => {
    const html = render({ ...VIDEO, type: 'audio', codec: undefined, filename: 'harbour.wav' });
    expect(html).toContain('harbour.wav');
    expect(html).toContain('aac');
    expect(html).not.toContain('1920');
    expect(html).not.toContain('Generated');
  });
});
