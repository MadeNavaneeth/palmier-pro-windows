import { create } from 'zustand';
import { useTimelineStore } from './timeline';
import { createTimecodeIntentRunner, timecodeSyncRequest, type TimecodeIntentState,
  type TimecodeSyncNoticeState } from '../lib/timecode-sync-intent';

export const useTimecodeSyncStore = create<{ notice: TimecodeSyncNoticeState }>(() => ({
  notice: { kind: 'idle' },
}));

function readIntent(): TimecodeIntentState {
  const state = useTimelineStore.getState();
  return {
    controller: state.controller, scopeTimelineId: state.activeTimelineId,
    selectedClipIds: state.selectedClipIds,
    gestureActive: state.isGestureFrameStaged()
      || (state.drag.mode !== 'none' && state.drag.mode !== 'playhead'),
  };
}

const runner = createTimecodeIntentRunner({
  read: readIntent,
  subscribe: listener => useTimelineStore.subscribe(listener),
  // Lazy import avoids mounting/initializing editor transport from clip render.
  flush: async () => {
    const { flushPendingEditorSync } = await import('../hooks/useEditorSync');
    await flushPendingEditorSync();
  },
  prepare: request => window.palmier.editor.prepareTimecodeSync(request),
  finalize: ticket => window.palmier.editor.finalizeTimecodeSync(ticket),
  cancel: () => window.palmier.editor.cancelTimecodeSync(),
  notice: notice => useTimecodeSyncStore.setState({ notice }),
});

/** Called only when a clip context menu is open, not once for every rendered clip. */
export function canTimecodeSyncFrom(referenceClipId: string): boolean {
  return !runner.running() && timecodeSyncRequest(readIntent(), referenceClipId) !== null;
}

export function startTimecodeSync(referenceClipId: string): Promise<void> {
  return runner.start(referenceClipId);
}

export function cancelTimecodeSync(): void { runner.cancel(); }
export function dismissTimecodeSyncNotice(): void {
  if (!runner.running()) useTimecodeSyncStore.setState({ notice: { kind: 'idle' } });
}
