import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TimecodeSyncNoticeState } from '../../lib/timecode-sync-intent';

const mocked = vi.hoisted(() => ({ notice: { kind: 'idle' } as TimecodeSyncNoticeState }));
const mockLocale = vi.hoisted(() => ({ languagePreference: 'en' as 'en' | 'de' }));
vi.mock('../../store/ui', () => ({
  useUiStore: (select: (s: typeof mockLocale) => unknown) => select(mockLocale),
}));
vi.mock('../../store/timecode-sync', () => ({
  useTimecodeSyncStore: (selector: (state: { notice: TimecodeSyncNoticeState }) => unknown) => selector(mocked),
  cancelTimecodeSync: () => {},
  dismissTimecodeSyncNotice: () => {},
}));

const { TimecodeSyncNotice } = await import('./TimecodeSyncNotice');
function render(notice: TimecodeSyncNoticeState): string {
  mocked.notice = notice;
  return renderToStaticMarkup(React.createElement(TimecodeSyncNotice));
}

describe('timecode synchronization notice', () => {
  it('labels English fallback and preserves translated controls', () => {
    mockLocale.languagePreference = 'de';
    try {
      const html = render({ kind: 'preparing' });
      expect(html).toContain('<span lang="en">Reading source timecodes…</span>');
      expect(html).toMatch(/<button[^>]*lang="de"[^>]*>Abbrechen<\/button>/);
      const refused = render({ kind: 'error', code: 'track-locked' });
      expect(refused).toContain('role="alert"');
      expect(refused).toMatch(/<button[^>]*lang="de"[^>]*>Schließen<\/button>/);
    } finally { mockLocale.languagePreference = 'en'; }
  });
  it('gives a visible cancellable progress notice, then a noncancellable finalization/adoption state', () => {
    expect(render({ kind: 'idle' })).toBe('');
    const waiting = render({ kind: 'preparing' });
    expect(waiting).toContain('Reading source timecodes');
    expect(waiting).toContain('Cancel');
    const finalizing = render({ kind: 'finalizing' });
    expect(finalizing).toContain('Applying timecode synchronization');
    expect(finalizing).not.toContain('>Cancel<');
    expect(render({ kind: 'adopting' })).toContain('Waiting for the synchronized timeline');
  });
  it('renders localized refusal, unconfirmed adoption and distinct no-op versus applied receipts', () => {
    const lock = render({ kind: 'error', code: 'track-locked' });
    expect(lock).toContain('role="alert"');
    expect(lock).toContain('Synchronization would move a clip on a locked track.');
    expect(render({ kind: 'error', code: 'adoption-unconfirmed' }))
      .toContain('Timecode synchronization was not confirmed in this window.');
    expect(render({ kind: 'success', changed: false, count: 0, shiftedFrames: 0 }))
      .toContain('Clips already aligned by source timecode.');
    expect(render({ kind: 'success', changed: true, count: 2, shiftedFrames: 0 }))
      .toContain('Moved 2 timeline clips by source timecode.');
    expect(render({ kind: 'success', changed: true, count: 4, shiftedFrames: 10 }))
      .toContain('Moved 4 timeline clips by source timecode; the whole group shifted 10 frames right.');
    expect(render({ kind: 'success', changed: true, count: 2, shiftedFrames: 0 }))
      .toContain('data-state="success"');
  });
});
