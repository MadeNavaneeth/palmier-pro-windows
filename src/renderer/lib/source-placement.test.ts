import { describe, expect, it } from 'vitest';
import { createEmptyProject, type MediaAsset } from '../../shared/types/project';
import { sourcePlacementIdentity, resolveSourcePlacementWindow } from './source-placement';

function asset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id: 'video', type: 'video', path: 'C:/source/video.mp4', filename: 'video.mp4',
    duration: 300, fps: 60, fileSize: 10, addedAt: '2026-12-27T00:00:00Z',
    ...overrides,
  };
}

describe('source placement marks', () => {
  it('uses blank/default marks for full source, including unknown length', () => {
    for (const duration of [0, 300]) {
      expect(resolveSourcePlacementWindow({ duration }, 30, '0', '')).toEqual({ ok: true });
      expect(resolveSourcePlacementWindow({ duration }, 30, '', ' ')).toEqual({ ok: true });
    }
  });

  it('handles either one-sided mark and clamps Out to the known project-timebase length', () => {
    const media = asset(); // native fps 60, project fps 30; length is 10s
    expect(resolveSourcePlacementWindow(media, 30, '2', '')).toEqual({ ok: true, source: [2, 10] });
    expect(resolveSourcePlacementWindow(media, 30, '', '3')).toEqual({ ok: true, source: [0, 3] });
    expect(resolveSourcePlacementWindow(media, 30, '2', '12')).toEqual({ ok: true, source: [2, 10] });
    expect(resolveSourcePlacementWindow(media, 30, ' 1.25 ', '3.5')).toEqual({ ok: true, source: [1.25, 3.5] });
  });

  it('refuses invalid explicit ranges rather than choosing a whole clip or an out-of-bounds frame', () => {
    for (const [inSec, outSec] of [
      ['3', '2'], ['-1', '2'], ['1garbage', '2'], ['NaN', ''],
      ['0', '0'], ['Infinity', ''], ['10', ''], ['0x1', '2'],
      ['9.99', '10'], ['1.001', '1.002'],
    ]) {
      expect(resolveSourcePlacementWindow(asset(), 30, inSec, outSec))
        .toEqual({ ok: false, reason: 'invalid-window' });
    }
    expect(resolveSourcePlacementWindow(asset({ duration: 0 }), 30, '1', ''))
      .toEqual({ ok: false, reason: 'unknown-duration' });
    expect(resolveSourcePlacementWindow(asset({ duration: 0 }), 30, '', '2'))
      .toEqual({ ok: false, reason: 'unknown-duration' });
  });

  it('pins source marks to document, asset, path and timebase, not a cosmetic rename', () => {
    const project = createEmptyProject();
    const original = asset();
    const key = sourcePlacementIdentity(project, original, 3);
    expect(key).not.toBeNull();
    expect(sourcePlacementIdentity(project, asset({ filename: 'Renamed.mp4' }), 3)).toBe(key);
    for (const changed of [
      asset({ id: 'other' }), asset({ path: 'C:/replacement.mp4' }),
      asset({ duration: 301 }), asset({ fps: 30 }), asset({ fileSize: 11 }),
      asset({ addedAt: '2026-12-28T00:00:00Z' }),
    ]) expect(sourcePlacementIdentity(project, changed, 3)).not.toBe(key);
    expect(sourcePlacementIdentity(project, original, 4)).not.toBe(key);
    expect(sourcePlacementIdentity({ ...project, settings: { ...project.settings, fps: 24 } }, original, 3)).not.toBe(key);
    expect(sourcePlacementIdentity(project, asset({ type: 'image' }), 3)).toBeNull();
  });
});
