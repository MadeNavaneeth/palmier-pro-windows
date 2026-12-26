/**
 * SettingsPanel rendering through the localization catalogs (upstream PR #431).
 *
 * The panel, its MCP / media-generation / skills sections, and every
 * error fallback authored in this file moved from literals to t() keys.
 * English must render byte-identically to the pre-localization copy for
 * each provider shape, and an explicit locale must localize the keys that
 * have upstream translations (Model/Save/Cancel/Done) while the
 * Windows-authored copy falls back to English.
 *
 * The panel reads visibility and the selected provider from the AI store
 * and its language from the UI store. Both stores initialize at import
 * time and React's server renderer reads that initial snapshot, so a test
 * cannot switch providers through setState; tiny hook stand-ins make the
 * inputs the test's own, the same approach TitleBar.test.ts and
 * CommandPalette.test.ts use for their stores.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const aiState = vi.hoisted(() => ({
  showSettings: true,
  providerId: 'anthropic',
  isConfigured: false,
}));

const uiState = vi.hoisted(() => ({
  languagePreference: 'system' as string,
}));

vi.mock('../../store/ai', () => {
  const useAiStore = Object.assign(
    (selector: (state: typeof aiState) => unknown) => selector(aiState),
    {
      getState: () => aiState,
      setState: (
        partial:
          | Partial<typeof aiState>
          | ((state: typeof aiState) => Partial<typeof aiState>),
      ) => {
        Object.assign(aiState, typeof partial === 'function' ? partial(aiState) : partial);
      },
    },
  );
  return { useAiStore };
});

vi.mock('../../store/ui', () => {
  const useUiStore = Object.assign(
    (selector: (state: typeof uiState) => unknown) => selector(uiState),
    {
      getState: () => uiState,
      setState: (
        partial:
          | Partial<typeof uiState>
          | ((state: typeof uiState) => Partial<typeof uiState>),
      ) => {
        Object.assign(uiState, typeof partial === 'function' ? partial(uiState) : partial);
      },
    },
  );
  return { useUiStore };
});

const { SettingsPanel } = await import('./SettingsPanel');

// 'system' resolves through the host navigator.languages; pin it to English
// so the golden render does not inherit a French host locale.
const originalNavigator = (globalThis as unknown as { navigator?: unknown }).navigator;

beforeEach(() => {
  aiState.showSettings = true;
  aiState.providerId = 'anthropic';
  aiState.isConfigured = false;
  uiState.languagePreference = 'system';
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
  return renderToStaticMarkup(React.createElement(SettingsPanel));
}

describe('SettingsPanel in English', () => {
  it('renders the Anthropic shape identically to the pre-localization copy', () => {
    const html = renderPanel();
    expect(html).toContain('AI Settings');
    expect(html).toContain('>Provider<');
    expect(html).toContain('>API base URL (optional)<');
    expect(html).toContain('placeholder="Leave blank for the default Anthropic API"');
    expect(html).toContain('Requests include your prompt and the project timeline structure.');
    expect(html).toContain('>Model<');
    expect(html).toContain('placeholder="claude-sonnet-4-20250514"');
    expect(html).toContain('Any model id the endpoint accepts.');
    expect(html).toContain('>API key<');
    expect(html).toContain('placeholder="sk-ant-..."');
    expect(html).toContain('Encrypted at rest via Windows DPAPI. Sent only to the endpoint above.');
    expect(html).toContain(
      // React static markup escapes the apostrophe; the rendered text is identical.
      "This endpoint is on the internet. Your prompts and the project&#x27;s timeline structure are sent to it when you use the assistant.",
    );
    expect(html).toContain('>External agents (MCP)<');
    expect(html).toContain('>Allow external MCP clients<');
    expect(html).toContain('Off. The endpoint listens on 127.0.0.1 with a generated bearer token.');
    expect(html).toContain('>Media generation<');
    expect(html).toContain(
      'Keys for generate_media — the assistant can create images, videos, and audio into your library. Encrypted at rest via Windows DPAPI.',
    );
    expect(html).toContain('Loading providers…');
    expect(html).toContain('>Agent skills<');
    expect(html).toContain(
      'Reusable editor workflows. The assistant sees only names and summaries; a full workflow loads only when it asks for it, and skill files are read as untrusted text that never runs on its own.',
    );
    expect(html).toContain('Loading skills…');
    expect(html).toContain('>Cancel<');
    expect(html).toContain('>Save<');
    expect(html).not.toContain('Codex binary path');
    expect(html).not.toContain('Model (optional)');
  });

  it('stays hidden while the panel is closed, as before', () => {
    aiState.showSettings = false;
    expect(renderPanel()).toBe('');
  });

  it('renders the Codex CLI shape with its binary-path copy', () => {
    aiState.providerId = 'codex-cli';
    const html = renderPanel();
    expect(html).toContain('>Codex binary path (optional)<');
    expect(html).toContain('placeholder="Leave blank to use PATH"');
    expect(html).toContain('Checking for the Codex CLI…');
    expect(html).toContain('>Model (optional)<');
    expect(html).toContain('Blank uses the model from your Codex config.');
    expect(html).not.toContain('API base URL');
    expect(html).not.toContain('>API key<');
  });

  it('renders the local-runtime API key shape', () => {
    aiState.providerId = 'ollama';
    const html = renderPanel();
    expect(html).toContain('>API key (optional)<');
    expect(html).toContain('Local runtimes usually ignore this. Leave it blank unless yours needs one.');
    expect(html).toContain('Requires a running local Ollama server. Pull a tool-capable model first, e.g. `ollama pull llama3.1`.');
  });

  it('renders the provider hint and the initial URL validation reason for a compatible profile', () => {
    aiState.providerId = 'openai';
    const html = renderPanel();
    // The initial blank base URL fails validation immediately, so the reason
    // renders through the message catalog (and hints render for presets that carry one).
    expect(html).toContain('Enter an API base URL.');
    aiState.providerId = 'groq';
    expect(renderPanel()).toContain('Free tier with rate limits — a good zero-cost option.');
  });
});

describe('SettingsPanel in an explicit locale', () => {
  it('localizes upstream-imported keys and falls back to English for the rest', () => {
    uiState.languagePreference = 'fr';
    aiState.isConfigured = true;
    const html = renderPanel();
    // Upstream-imported in every locale (#431 catalog at the recorded baseline).
    expect(html).toContain('>Modèle<');
    expect(html).toContain('>Enregistrer<');
    expect(html).toContain('>Terminé<');
    // Windows-authored copy has no upstream entry and falls back to English.
    expect(html).toContain('AI Settings');
    expect(html).toContain('>Provider<');
    expect(html).toContain('Any model id the endpoint accepts.');
  });

  it('keeps the registered provider hint and validation copy in English fallback', () => {
    uiState.languagePreference = 'fr';
    aiState.providerId = 'openai';
    const html = renderPanel();
    expect(html).toContain('>Enregistrer<');
    expect(html).toContain('Enter an API base URL.');
    aiState.providerId = 'lmstudio';
    expect(renderPanel()).toContain('Start the LM Studio local server first.');
  });
});
