import React from 'react';
import { useActiveLocale, useTranslation } from '../../lib/localization';
import { MESSAGES, type MessageKey } from '../../../shared/localization/messages';
import { resolveMessageLocale } from '../../../shared/localization/localization';
import { useTimecodeSyncStore, cancelTimecodeSync, dismissTimecodeSyncNotice } from '../../store/timecode-sync';
import type { TimecodeSyncNoticeState } from '../../lib/timecode-sync-intent';

type ErrorCode = Extract<TimecodeSyncNoticeState, { kind: 'error' }>['code'];
const ERROR_TEXT: Record<ErrorCode, MessageKey> = {
  'invalid-request': 'Select a reference and at least one different linked unit.',
  'no-targets': 'Select a reference and at least one different linked unit.',
  'linked-reference': 'Select a reference and at least one different linked unit.',
  'no-session': 'The timeline, selection, or source changed. Try synchronizing again.',
  'invalid-scope': 'The timeline, selection, or source changed. Try synchronizing again.',
  'clip-not-found': 'The timeline, selection, or source changed. Try synchronizing again.',
  stale: 'The timeline, selection, or source changed. Try synchronizing again.',
  'missing-clock': 'Could not verify source timecode and duration for every linked media clip.',
  'unverified-source': 'Could not verify source timecode and duration for every linked media clip.',
  'ambiguous-clock': 'Select clips with unambiguous verified source timecode.',
  'invalid-project': 'A linked clip has an invalid source window or timeline position.',
  'invalid-source': 'A linked clip has an invalid source window or timeline position.',
  'speed-mismatch': 'Clock carriers must have the same constant playback speed.',
  'track-locked': 'Synchronization would move a clip on a locked track.',
  collision: 'Synchronization would overlap another clip on the same track.',
  'invalid-placement': 'Synchronization would exceed the timeline frame range.',
  busy: 'Another timecode synchronization is already running.',
  cancelled: 'Source timecode synchronization was cancelled.',
  'mirror-failed': 'Could not sync the latest timeline edits. Try synchronizing again.',
  'adoption-unconfirmed': 'Timecode synchronization was not confirmed in this window. Check the timeline before retrying.',
  failed: 'Could not synchronize clips by source timecode.',
};

export function TimecodeSyncNotice() {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  const notice = useTimecodeSyncStore(state => state.notice);
  if (notice.kind === 'idle') return null;
  const busy = notice.kind !== 'error' && notice.kind !== 'success';
  const messageKey: MessageKey = notice.kind === 'error' ? ERROR_TEXT[notice.code] ?? ERROR_TEXT.failed
    : notice.kind === 'success' ? (
      !notice.changed ? 'Clips already aligned by source timecode.'
        : notice.shiftedFrames > 0 ? 'Moved {count} timeline clips by source timecode; the whole group shifted {frames} frames right.'
          : 'Moved {count} timeline clips by source timecode.'
    ) : notice.kind === 'preparing' ? 'Reading source timecodes…'
      : notice.kind === 'finalizing' ? 'Applying timecode synchronization…'
      : notice.kind === 'adopting' ? 'Waiting for the synchronized timeline…'
      : 'Cancelling timecode synchronization…';
  const message = t(messageKey, notice.kind === 'success'
    ? { count: notice.count, frames: notice.shiftedFrames } : undefined);
  return (
    <div data-timecode-sync-status data-state={notice.kind}
      role={notice.kind === 'error' ? 'alert' : 'status'} aria-live="polite"
      className={`flex shrink-0 items-center justify-between gap-2 px-2 py-1 text-[11px] ${
        notice.kind === 'error' ? 'bg-amber-900/30 text-amber-200' : 'bg-surface-2 text-text-secondary'}`}>
      <span lang={messageLang(messageKey)}>{message}</span>
      {notice.kind === 'preparing' ? (
        <button className="shrink-0 rounded px-2 py-1 hover:bg-white/10" lang={messageLang('Cancel')} onClick={cancelTimecodeSync}>{t('Cancel')}</button>
      ) : !busy ? (
        <button className="shrink-0 rounded px-2 py-1 hover:bg-white/10" lang={messageLang('Close')} onClick={dismissTimecodeSyncNotice}>{t('Close')}</button>
      ) : null}
    </div>
  );
}
