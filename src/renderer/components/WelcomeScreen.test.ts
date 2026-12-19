/**
 * WelcomeScreen localization: the welcome shell renders through t() with
 * byte-identical English, and each message carries the lang of the catalog
 * that actually supplied it. New Project / Open Project are upstream keys with
 * imported translations; the subtitle, recents line and attribution fragments
 * are Windows-authored and fall back to English.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const projectState = vi.hoisted(() => ({ createNew: vi.fn(), openExisting: vi.fn() }));
const uiState = vi.hoisted(() => ({ languagePreference: 'system' as string }));

vi.mock('../store/project', () => {
  const useProjectStore = (selector?: (state: typeof projectState) => unknown) =>
    selector ? selector(projectState) : projectState;
  useProjectStore.getState = () => projectState;
  return { useProjectStore };
});

vi.mock('../store/ui', () => {
  const useUiStore = (selector: (state: typeof uiState) => unknown) => selector(uiState);
  useUiStore.getState = () => uiState;
  return { useUiStore };
});

const { WelcomeScreen } = await import('./WelcomeScreen');

function render(): string {
  return renderToStaticMarkup(React.createElement(WelcomeScreen));
}

beforeEach(() => {
  uiState.languagePreference = 'system';
});

describe('WelcomeScreen localization', () => {
  it('renders the English source byte-identically', () => {
    const html = render();
    expect(html).toContain('>Palmier Pro<');
    expect(html).toContain('AI-native video editor for Windows');
    expect(html).toContain('>New Project<');
    expect(html).toContain('>Open Project<');
    expect(html).toContain('Recent projects will appear here');
    expect(html).toContain('A derivative of');
    expect(html).toContain('>Palmier Pro</span> <span lang="en">by Palmier, Inc. (GPL-3.0)</span>');
  });

  it('translates upstream keys and marks English fallback as English', () => {
    uiState.languagePreference = 'de';
    const html = render();
    expect(html).toMatch(/<button[^>]*lang="de"[^>]*>Neues Projekt<\/button>/);
    expect(html).toMatch(/<button[^>]*lang="de"[^>]*>Projekt öffnen<\/button>/);
    expect(html).toMatch(/<p[^>]*lang="en"[^>]*>AI-native video editor for Windows<\/p>/);
  });
});
