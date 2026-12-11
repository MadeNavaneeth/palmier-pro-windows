/**
 * Panel header bar height (upstream PR #526).
 *
 * Upstream raised `Layout.panelHeaderHeight` from 28 to
 * `AppTheme.IconSize.xl` (30pt, unchanged at upstream HEAD) for the shared
 * `panelHeaderBar()` behind the panel headers and the Preview/Timeline tab
 * rows. The Windows analogue of that one token is the `.panel-header`
 * class, used by the Chat, Inspector, Media placeholder, Preview and
 * Timeline header bars — so the height is pinned here against the real
 * stylesheet: 30px in the base block, and no theme block may silently
 * redeclare a different height for the same class.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('./index.css', import.meta.url)), 'utf8');

/** Every `.panel-header { ... }` block (base and `html.light`), bodies only. */
function panelHeaderBodies(): string[] {
  return [...css.matchAll(/\.panel-header\s*\{([^}]*)\}/g)].map((match) => match[1]);
}

describe('panel-header height (upstream #526: 28 -> IconSize.xl = 30)', () => {
  it('the base block declares height and min-height of 30px', () => {
    const bodies = panelHeaderBodies();
    expect(bodies.length).toBeGreaterThan(0);
    const withHeight = bodies.filter((body) => /height\s*:/.test(body));
    expect(withHeight).toHaveLength(1);
    expect(withHeight[0]).toMatch(/height:\s*30px;/);
    expect(withHeight[0]).toMatch(/min-height:\s*30px;/);
  });

  it('no `.panel-header` block declares any other height', () => {
    for (const body of panelHeaderBodies()) {
      for (const match of body.matchAll(/(min-height|height):\s*([^;]+);/g)) {
        expect(match[2].trim()).toBe('30px');
      }
    }
  });
});
