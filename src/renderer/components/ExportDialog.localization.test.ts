/**
 * ExportPanel rendering through the localization catalogs (upstream PR #431).
 *
 * English must render byte-identically to the pre-localization copy, and an
 * explicit locale must localize the keys that have upstream translations
 * (Export, Quality/Draft/Normal/High, Resolution, Duration, Cancel, Audio,
 * Export complete, Cancel Export) while the Windows-authored copy falls
 * back to English. Nothing here is machine-translated: non-English values
 * are imported verbatim from the upstream catalogs at the recorded
 * baseline, and keys with no upstream entry exist only in English.
 *
 * The panel reads its project from the timeline store and its language
 * from the UI store. Both stores initialize at import time, so tiny hook
 * stand-ins make the inputs the test's own, the same approach
 * SettingsPanel.test.ts uses for its stores.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SUPPORTED_LOCALES, translate } from '../../shared/localization/localization';
import { MESSAGES, MESSAGE_KEYS } from '../../shared/localization/messages';
import type { TranslateFn } from '../lib/localization';

const uiState = vi.hoisted(() => ({
  languagePreference: 'system' as string,
}));

const timelineState = vi.hoisted(() => ({
  project: {
    version: 2,
    name: 'Locale Fixture',
    settings: { width: 1920, height: 1080, fps: 30, sampleRate: 48000, backgroundColor: '#000000' },
    media: [],
    timeline: {
      tracks: [{ id: 'v1', name: 'Video 1', type: 'video', locked: false, visible: true, syncLocked: true, order: 0 }],
      clips: [],
      playheadFrame: 0,
      inFrame: undefined as number | undefined,
      outFrame: undefined as number | undefined,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  getProjectFps: () => 30,
  getProjectDuration: () => 300,
}));

vi.mock('../store/ui', () => {
  const useUiStore = Object.assign(
    (selector: (state: typeof uiState) => unknown) => selector(uiState),
    { getState: () => uiState },
  );
  return { useUiStore };
});

vi.mock('../store/timeline', () => {
  const useTimelineStore = Object.assign(
    (selector: (state: typeof timelineState) => unknown) => selector(timelineState),
    { getState: () => timelineState },
  );
  return { useTimelineStore };
});

const {
  ExportPanel,
  XmlExportReport,
  revealFailureMessage,
  resolveNewExportPresetName,
  summarizeXmlOmissions,
} = await import('./ExportDialog');

const frenchT: TranslateFn = (key, params) => translate(MESSAGES, 'fr', key, params);

// 'system' resolves through the host navigator.languages; pin it to English
// so the golden render does not inherit a French host locale.
const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

beforeEach(() => {
  uiState.languagePreference = 'system';
  timelineState.project.timeline.inFrame = undefined;
  timelineState.project.timeline.outFrame = undefined;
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

function renderPanel(): string {
  return renderToStaticMarkup(React.createElement(ExportPanel, { onClose: () => {} }));
}

describe('ExportPanel in English', () => {
  it('renders the setup view byte-identically to the pre-localization copy', () => {
    const html = renderPanel();
    expect(html).toContain('>Export<');
    // Translated elements carry lang metadata for their resolved locale.
    expect(html).toContain('lang="en">Export<');
    expect(html).toContain('title="Hide export panel"');
    expect(html).toContain('aria-label="Hide export panel"');
    expect(html).toContain('>Presets<');
    expect(html).toContain('Choose a preset…');
    expect(html).toContain('placeholder="Preset name"');
    expect(html).toContain('aria-label="Preset name"');
    expect(html).toContain('>Save preset<');
    expect(html).toContain('>Delete preset<');
    expect(html).toContain('Export project XML (Final Cut)…');
    expect(html).toContain('>Format<');
    expect(html).toContain('>MP4<');
    expect(html).toContain('>MOV<');
    expect(html).toContain('>WEBM<');
    expect(html).toContain('>AUDIO<');
    expect(html).toContain('>Quality<');
    expect(html).toContain('>Draft<');
    expect(html).toContain('>Normal<');
    expect(html).toContain('>High<');
    expect(html).toContain('CRF 20 · balanced quality and speed');
    expect(html).toContain('>HDR<');
    expect(html).toContain('Off (SDR · Rec.709 · 8-bit)');
    expect(html).toContain('HLG (BT.2020 · 10-bit)');
    expect(html).toContain('PQ / HDR10 (BT.2020 · 10-bit)');
    expect(html).toContain('>Resolution<');
    expect(html).toContain('1080p (1920×1080)');
    expect(html).toContain('Project size (1920×1080)');
    expect(html).toContain('>Duration<');
    expect(html).toContain('>Est. size<');
    expect(html).toContain('0:10');
    expect(html).toContain('>Cancel<');
  });

  it('renders the In/Out range label byte-identically when marks are set', () => {
    timelineState.project.timeline.inFrame = 0;
    timelineState.project.timeline.outFrame = 90;
    const html = renderPanel();
    expect(html).toContain('Export In/Out range only (0–90)');
  });
});

describe('ExportPanel in an explicit locale', () => {
  it('localizes upstream-imported keys and falls back to English for the rest', () => {
    uiState.languagePreference = 'fr';
    const html = renderPanel();
    // Upstream-imported in every locale (#431 catalog at the recorded baseline).
    expect(html).toContain('>Exporter<');
    expect(html).toContain('>Qualité<');
    expect(html).toContain('>Brouillon<');
    expect(html).toContain('>Élevé<');
    expect(html).toContain('>Résolution<');
    expect(html).toContain('>Durée<');
    expect(html).toContain('>Annuler<');
    expect(html).toContain('>AUDIO<');
    // Translated elements are marked with the active locale; en-only
    // fallbacks stay marked English, per element rather than panel-wide.
    expect(html).toContain('lang="fr">Exporter<');
    expect(html).toContain('lang="fr" class="block text-xs text-text-secondary mb-1.5">Qualité</label>');
    expect(html).toContain('lang="en" class="block text-xs text-text-secondary mb-1.5">Presets</label>');
    expect(html).not.toContain('>Quality<');
    expect(html).not.toContain('>Draft<');
    // Windows-authored copy has no upstream entry and falls back to English.
    expect(html).toContain('>Presets<');
    expect(html).toContain('Choose a preset…');
    expect(html).toContain('CRF 20 · balanced quality and speed');
    expect(html).toContain('Off (SDR · Rec.709 · 8-bit)');
    expect(html).toContain('Project size (1920×1080)');
    expect(html).toContain('>Est. size<');
  });
});

describe('ExportPanel renderer-owned helper strings', () => {
  it('keeps the reveal fallback and generated preset name byte-identical by default', () => {
    expect(revealFailureMessage({ success: false }))
      .toBe('Could not reveal the file in Explorer.');
    expect(revealFailureMessage({ success: false, error: 'File not found' }))
      .toBe('File not found');
    expect(resolveNewExportPresetName('', 'mp4', 'normal', [])).toBe('My MP4 normal');
    // En-only keys fall back to English under a French-bound translator.
    expect(revealFailureMessage({ success: false }, frenchT))
      .toBe('Could not reveal the file in Explorer.');
    expect(resolveNewExportPresetName('', 'mp4', 'normal', [], frenchT)).toBe('My MP4 normal');
  });

  it('renders the XML omission sentences byte-identically, with exporter notes verbatim', () => {
    const summary = summarizeXmlOmissions([
      'Clip "c1" carries color grade; FCPXML does not represent it.',
    ]);
    const english = renderToStaticMarkup(
      React.createElement(XmlExportReport, { note: 'Written to X:/out.fcpxml', summary }),
    );
    expect(english).toContain(
      'Final Cut XML cannot represent 1 of these across 1 item. The file was written without them.',
    );
    expect(english).toContain('color grade');
    // The exporter note rides as the row tooltip, reshaped nowhere.
    expect(english).toContain('Clip &quot;c1&quot; carries color grade; FCPXML does not represent it.');

    const french = renderToStaticMarkup(
      React.createElement(XmlExportReport, { note: 'Written to X:/out.fcpxml', summary, t: frenchT, lang: 'fr' }),
    );
    expect(french).toContain(
      'Final Cut XML cannot represent 1 of these across 1 item. The file was written without them.',
    );
    // The en-only sentence stays English-marked even under a French locale.
    expect(french).toContain('<p lang="en">Final Cut XML cannot represent');
  });
});

describe('ExportPanel catalog keys', () => {
  const importedKeys = [
    'Export', 'Audio', 'Quality', 'Draft', 'Normal', 'High', 'Resolution',
    'Duration', 'Cancel', 'Cancel Export', 'Export complete',
  ] as const;

  it('imports the upstream export chrome keys in every locale', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of importedKeys) {
        expect(MESSAGES[locale][key], locale + ' ' + key).toBeTruthy();
      }
    }
    expect(translate(MESSAGES, 'fr', 'Export')).toBe('Exporter');
    expect(translate(MESSAGES, 'fr', 'Quality')).toBe('Qualité');
    expect(translate(MESSAGES, 'fr', 'Draft')).toBe('Brouillon');
    expect(translate(MESSAGES, 'fr', 'High')).toBe('Élevé');
    expect(translate(MESSAGES, 'fr', 'Resolution')).toBe('Résolution');
    expect(translate(MESSAGES, 'fr', 'Duration')).toBe('Durée');
    expect(translate(MESSAGES, 'fr', 'Cancel')).toBe('Annuler');
    expect(translate(MESSAGES, 'fr', 'Cancel Export')).toBe('Annuler l’exportation');
    expect(translate(MESSAGES, 'fr', 'Export complete')).toBe('Exportation terminée');
    expect(translate(MESSAGES, 'fr', 'Audio')).toBe('Audio');
  });

  it('keeps Windows-authored ExportPanel copy en-only with English fallback', () => {
    const enOnly: Array<[string, Record<string, string | number> | undefined, string]> = [
      ['Presets', undefined, 'Presets'],
      ['Format', undefined, 'Format'],
      ['Software (x264)', undefined, 'Software (x264)'],
      ['Reveal in Explorer', undefined, 'Reveal in Explorer'],
      ['Exporting...', undefined, 'Exporting...'],
      ['Delete “{name}”', { name: 'Archive' }, 'Delete “Archive”'],
      ['Written to {path}', { path: 'X:/out.fcpxml' }, 'Written to X:/out.fcpxml'],
      ['Frame {frame} / {total}', { frame: 12, total: '?' }, 'Frame 12 / ?'],
      ['{fps} fps', { fps: '29.9' }, '29.9 fps'],
      ['ETA: {eta}', { eta: '0:12' }, 'ETA: 0:12'],
    ];
    for (const [key, params, expected] of enOnly) {
      expect(MESSAGE_KEYS).toContain(key);
      expect(MESSAGES.fr[key as (typeof MESSAGE_KEYS)[number]], key).toBeUndefined();
      expect(translate(MESSAGES, 'fr', key, params), key).toBe(expected);
    }
  });
});
