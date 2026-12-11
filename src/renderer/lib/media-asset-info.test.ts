import { describe, expect, it } from 'vitest';
import type { MediaAsset } from '../../shared/types/project';
import {
  formatFileSize,
  mediaAssetInfoRows,
  mediaAssetProvenance,
} from './media-asset-info';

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

describe('mediaAssetInfoRows', () => {
  it('lists the probed fields in upstream popover order', () => {
    const rows = mediaAssetInfoRows(VIDEO, 30);
    expect(rows.map((r) => r.label)).toEqual([
      'Type',
      'Dimensions',
      'FPS',
      'Duration',
      'Video codec',
      'Audio codec',
      'Size',
      'Path',
    ]);
    expect(rows[0].value).toBe('Video');
    expect(rows[1].value).toContain('1920');
    expect(rows[1].value).toContain('1080');
    expect(rows[2].value).toBe('29.97 fps');
    // 2750 frames at 30 fps is 91 whole seconds.
    expect(rows[3].value).toBe('1m 31s');
    expect(rows[4].value).toBe('h264');
    expect(rows[5].value).toBe('aac');
    expect(rows[6].value).toBe('1.5 MB');
    expect(rows[7].value).toBe('C:/library/clips/harbour.mp4');
  });

  it('omits Duration for images even when a duration is stored', () => {
    const rows = mediaAssetInfoRows(
      { ...VIDEO, type: 'image', duration: 300, codec: undefined, audioCodec: undefined },
      30,
    );
    expect(rows.map((r) => r.label)).not.toContain('Duration');
    expect(rows[0].value).toBe('Image');
  });

  it('omits Dimensions for audio assets', () => {
    const rows = mediaAssetInfoRows({ ...VIDEO, type: 'audio', codec: undefined }, 30);
    expect(rows.map((r) => r.label)).not.toContain('Dimensions');
    expect(rows.map((r) => r.label)).toContain('Duration');
    expect(rows.map((r) => r.label)).toContain('Audio codec');
    expect(rows.map((r) => r.label)).not.toContain('Video codec');
  });

  it('keeps only Type and Path when nothing else was probed', () => {
    const rows = mediaAssetInfoRows(
      {
        id: 'asset-2',
        path: 'C:/library/clips/unknown.mp4',
        filename: 'unknown.mp4',
        type: 'video',
        duration: 0,
        fileSize: 0,
        addedAt: '2026-01-01T00:00:00.000Z',
      },
      30,
    );
    expect(rows).toEqual([
      { label: 'Type', value: 'Video' },
      { label: 'Path', value: 'C:/library/clips/unknown.mp4' },
    ]);
  });

  it('drops whole-number fps decimals and skips a zero project fps', () => {
    expect(mediaAssetInfoRows({ ...VIDEO, fps: 30 }, 30)[2].value).toBe('30 fps');
    const noRate = mediaAssetInfoRows(VIDEO, 0);
    expect(noRate.map((r) => r.label)).not.toContain('Duration');
  });
});

describe('formatFileSize', () => {
  it('formats each magnitude the panel can show', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(12288)).toBe('12 KB');
    expect(formatFileSize(1572864)).toBe('1.5 MB');
    expect(formatFileSize(2147483648)).toBe('2.0 GB');
  });
});

describe('mediaAssetProvenance', () => {
  it('returns null for an imported asset', () => {
    expect(mediaAssetProvenance(VIDEO)).toBeNull();
  });

  it('carries provider, model, cost and the reference file name', () => {
    const provenance = mediaAssetProvenance({
      ...VIDEO,
      generatedBy: {
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        costCredits: 12.5,
        referenceImagePath: 'C:/library/stills/harbour-dusk.png',
      },
    });
    expect(provenance).toEqual({
      modelLine: 'fal / fal-ai/flux/dev',
      costCredits: 12.5,
      referenceName: 'harbour-dusk.png',
      referencePath: 'C:/library/stills/harbour-dusk.png',
    });
  });

  it('omits a blank reference and a missing cost', () => {
    const provenance = mediaAssetProvenance({
      ...VIDEO,
      generatedBy: { provider: 'fal', model: 'fal-ai/flux/dev', referenceImagePath: '   ' },
    });
    expect(provenance).toEqual({ modelLine: 'fal / fal-ai/flux/dev' });
  });
});
