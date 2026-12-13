/**
 * Cross-window media-selection adoption (PR #491 follow-up).
 *
 * The bridge is a factory rather than only a hook, so its guard is testable
 * without a DOM (the same split as createEditorSync). Pinned here: a local
 * change is published exactly once, an adopted selection is never echoed
 * back, and a boot pull that resolves after the user made and cleared a
 * selection does not restore the remembered one over the clear.
 */
import { describe, expect, it } from 'vitest';
import { createMediaSelectionSync } from './useMediaSelectionSync';

function harness(initial: readonly string[] = []) {
  let selectedIds = [...initial];
  const listeners = new Set<() => void>();
  const published: string[][] = [];
  let resolvePull: ((payload: unknown) => void) | null = null;
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const sync = createMediaSelectionSync({
    getSelectedIds: () => selectedIds,
    adoptIds: (ids) => {
      selectedIds = [...ids];
      notify();
    },
    publish: async (ids) => {
      published.push(ids);
    },
    pull: () =>
      new Promise((resolve) => {
        resolvePull = resolve;
      }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listen: () => () => {},
  });

  return {
    sync,
    published,
    select(ids: readonly string[]) {
      selectedIds = [...ids];
      notify();
    },
    selected: () => selectedIds,
    async settlePull(payload: unknown) {
      resolvePull?.(payload);
      // Let the pull's then handler run.
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe('media selection sync bridge', () => {
  it('publishes local selection changes once each', () => {
    const h = harness();

    h.select(['a']);
    // A repeated store notification for the same selection is not news.
    h.select(['a']);
    h.select([]);

    expect(h.published).toEqual([['a'], []]);
  });

  it('adopts the remembered selection when nothing changed before the pull resolves', async () => {
    const h = harness();

    await h.settlePull(['b']);

    expect(h.selected()).toEqual(['b']);
    // Adopting is not an echo: the adopted ids are not published back.
    expect(h.published).toEqual([]);
  });

  it('keeps a select-then-clear round trip over a stale boot pull', async () => {
    const h = harness();

    h.select(['a']);
    h.select([]);
    await h.settlePull(['b']);

    expect(h.selected()).toEqual([]);
  });

  it('ignores a malformed pull payload', async () => {
    const h = harness(['a']);

    await h.settlePull(['b', 7]);

    expect(h.selected()).toEqual(['a']);
  });
});
