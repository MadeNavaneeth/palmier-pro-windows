/**
 * MediaBin panel localization (stacked on the #188 foundation).
 *
 * English must render byte-identically to the pre-localization copy for
 * the panel fields rendered here. An explicit stored locale localizes
 * the keys that have upstream translations (Close gaps, Default,
 * Preview) while Windows-authored copy with no upstream entry (the
 * close-gaps hint, the audio-track label) falls back to English. The
 * catalog block pins which MediaBin keys were imported verbatim into
 * every locale and which deliberately exist only in English for now;
 * nothing here is machine-translated.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES, translate } from '../../shared/localization/localization';
import { MESSAGES, MESSAGE_KEYS } from '../../shared/localization/messages';
import { formatImportSummary } from './MediaBin';
import type { AudioTrackChoice } from '../lib/audio-track-picker';

const LANGUAGE_STORAGE_KEY = 'palmier.ui.language';

let backing: Map<string, string>;

function installWindow(): void {
  const stub = {
    localStorage: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
    },
  };
  (globalThis as unknown as { window?: unknown }).window = stub;
}

function removeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
}

beforeEach(() => {
  backing = new Map();
  installWindow();
  vi.resetModules();
});

afterEach(() => {
  removeWindow();
  vi.resetModules();
});

/** Seed a stored locale, then load MediaBin fresh around it and render. */
async function renderWithStoredLocale(
  locale: string,
  load: () => Promise<unknown>,
  props: Record<string, unknown> = {},
): Promise<string> {
  backing.set(LANGUAGE_STORAGE_KEY, locale);
  vi.resetModules();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const component = (await load()) as React.ComponentType<Record<string, unknown>>;
  return renderToStaticMarkup(React.createElement(component, props));
}

const MULTI_TRACKS: AudioTrackChoice[] = [
  { trackIndex: 0, streamIndex: 1, streamId: '0x1', codec: 'aac', channels: 2, language: 'en' },
  { trackIndex: 1, streamIndex: 3, streamId: '0x3', codec: 'ac3', channels: 6 },
];

describe('MediaBin fields in English (golden)', () => {
  it('renders the close-gaps field byte-identically at 0', async () => {
    const html = await renderWithStoredLocale('en', async () => {
      const { CaptionCloseGapField } = await import('./MediaBin');
      return CaptionCloseGapField;
    }, { value: 0, onChange: () => {}, disabled: false });

    expect(html).toContain('Close gaps');
    expect(html).toContain('aria-label="Close gaps in seconds"');
    expect(html).toContain('aria-valuetext="0 seconds, off. Gaps stay exact"');
    expect(html).toContain('Off. Gaps stay exact.');
    expect(html).toContain('0 s');
  });

  it('renders the audio-track field and preview toggle byte-identically', async () => {
    const trackHtml = await renderWithStoredLocale('en', async () => {
      const { CaptionAudioTrackField } = await import('./MediaBin');
      return CaptionAudioTrackField;
    }, { tracks: MULTI_TRACKS, value: '', onChange: () => {}, disabled: false });
    expect(trackHtml).toContain('Audio track');
    expect(trackHtml).toContain('aria-label="Audio track"');
    expect(trackHtml).toContain('>Default</option>');
    expect(trackHtml).toContain('Track 0 - aac, 2 ch, en');

    const previewHtml = await renderWithStoredLocale('en', async () => {
      const { CaptionPreviewToggle } = await import('./MediaBin');
      return CaptionPreviewToggle;
    }, { value: true, onChange: () => {}, disabled: false });
    expect(previewHtml).toContain('>Preview</span>');
    expect(previewHtml).toContain('aria-label="Preview captions over the timeline footage"');
    expect(previewHtml).toContain('title="Preview captions over the timeline footage"');
  });
});

describe('MediaBin fields in an explicit locale', () => {
  it('localizes Close gaps in French and falls back for en-only copy', async () => {
    const html = await renderWithStoredLocale('fr', async () => {
      const { CaptionCloseGapField } = await import('./MediaBin');
      return CaptionCloseGapField;
    }, { value: 0, onChange: () => {}, disabled: false });

    // Imported upstream key: French value from the upstream catalog.
    expect(html).toContain('Combler les écarts');
    expect(html).not.toContain('>Close gaps<');
    // No upstream entry: English fallback, byte-identical.
    expect(html).toContain('aria-label="Close gaps in seconds"');
    expect(html).toContain('aria-valuetext="0 seconds, off. Gaps stay exact"');
    expect(html).toContain('Off. Gaps stay exact.');
  });

  it('localizes Default and Preview in French, keeps en-only labels English', async () => {
    const trackHtml = await renderWithStoredLocale('fr', async () => {
      const { CaptionAudioTrackField } = await import('./MediaBin');
      return CaptionAudioTrackField;
    }, { tracks: MULTI_TRACKS, value: '', onChange: () => {}, disabled: false });
    expect(trackHtml).toContain('>Par défaut</option>');
    expect(trackHtml).toContain('Audio track');

    const previewHtml = await renderWithStoredLocale('fr', async () => {
      const { CaptionPreviewToggle } = await import('./MediaBin');
      return CaptionPreviewToggle;
    }, { value: false, onChange: () => {}, disabled: false });
    expect(previewHtml).toContain('>Aperçu</span>');
    expect(previewHtml).toContain('aria-label="Preview captions over the timeline footage"');
  });
});

describe('MediaBin catalog keys', () => {
  const importedKeys = [
    'Media', 'Index', 'Captions', 'Audio', 'Import', 'Search', 'Library',
    'Cancel', 'Delete', 'Rename', 'Preview', 'Remove', 'Default',
    'Close gaps', 'Transcribing…', 'Downloading…', 'Source',
  ] as const;

  it('imports the upstream media-bin chrome keys in every locale', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of importedKeys) {
        expect(MESSAGES[locale][key], locale + ' ' + key).toBeTruthy();
      }
    }
    expect(translate(MESSAGES, 'fr', 'Close gaps')).toBe('Combler les écarts');
    expect(translate(MESSAGES, 'fr', 'Preview')).toBe('Aperçu');
    expect(translate(MESSAGES, 'fr', 'Default')).toBe('Par défaut');
    expect(translate(MESSAGES, 'fr', 'Captions')).toBe('Sous-titres');
  });

  it('keeps Windows-authored MediaBin copy en-only with English fallback', () => {
    for (const key of ['Generate captions', 'Audio track', 'Close gaps in seconds', '{count} items'] as const) {
      expect(MESSAGE_KEYS).toContain(key);
      expect(MESSAGES.fr[key], key).toBeUndefined();
      expect(translate(MESSAGES, 'fr', key, { count: 3 }), key).toBe(
        key === '{count} items' ? '3 items' : key,
      );
    }
  });

  it('keeps the import counts line byte-identical through a French-bound t', () => {
    const counts = { placedClips: 1, titles: 0, tracksCreated: 2, skippedOffline: 0 };
    const frenchT = (key: (typeof MESSAGE_KEYS)[number], params?: Record<string, string | number>) =>
      translate(MESSAGES, 'fr', key, params);
    expect(formatImportSummary(counts, 1, frenchT)).toBe(
      'Imported: 1 clip, 0 titles, 2 tracks, 1 offline.',
    );
    expect(formatImportSummary(counts, 1)).toBe(
      'Imported: 1 clip, 0 titles, 2 tracks, 1 offline.',
    );
  });
});