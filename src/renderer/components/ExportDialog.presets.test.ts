/**
 * The name Save preset would store (`resolveNewExportPresetName`).
 *
 * Save/Delete preset buttons were deferred in v1 ("recall-only", 3f4662e):
 * `savePreset`/`deletePreset` existed with the generated
 * `My <FORMAT> <quality>` naming, but nothing rendered them. The name
 * decision is the part worth pinning — a typed name wins, the generated
 * name remains the blank-box fallback, and a name already taken is refused
 * (Save disabled) instead of silently overwriting the existing preset.
 *
 * Tested at this level because the panel itself renders through
 * `renderToStaticMarkup` in a node environment — there is no DOM and no
 * event dispatch, so the click -> save -> re-render path is unreachable
 * from a test. The decision Save is disabled on is the part that matters.
 */
import { describe, expect, it } from 'vitest';
import { resolveNewExportPresetName } from './ExportDialog';

describe('new export preset name', () => {
  it('uses the typed name, trimmed', () => {
    expect(resolveNewExportPresetName('  YouTube Shorts  ', 'mp4', 'normal', []))
      .toBe('YouTube Shorts');
  });

  it('falls back to the generated name when the box is blank', () => {
    expect(resolveNewExportPresetName('', 'mp4', 'normal', [])).toBe('My MP4 normal');
    expect(resolveNewExportPresetName('   ', 'webm', 'high', [])).toBe('My WEBM high');
  });

  it('refuses a typed name that is already taken, case-insensitively', () => {
    expect(resolveNewExportPresetName('youtube shorts', 'mp4', 'normal', ['YouTube Shorts']))
      .toBeNull();
    expect(resolveNewExportPresetName(' YouTube Shorts ', 'mp4', 'normal', ['youtube shorts']))
      .toBeNull();
  });

  it('refuses the generated fallback name once it is taken', () => {
    // Save stays disabled until a different name is typed — never a silent
    // second "My MP4 normal" and never an overwrite of the first.
    expect(resolveNewExportPresetName('', 'mp4', 'normal', ['My MP4 normal'])).toBeNull();
    expect(resolveNewExportPresetName('Archive copy', 'mp4', 'normal', ['My MP4 normal']))
      .toBe('Archive copy');
  });
});
