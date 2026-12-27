import { create } from 'zustand';
import { useTimelineStore } from './timeline';
import { useProjectStore } from './project';
import { hasHardMainHistoryFailure } from './main-history-authority';
import { createTimecodeIntentRunner, timecodeSyncRequest, type TimecodeIntentState,
  type TimecodeSyncNoticeState } from '../lib/timecode-sync-intent';

export const useTimecodeSyncStore = create<{ notice: TimecodeSyncNoticeState }>(() => ({
  notice: { kind: 'idle' },
}));

function readIntent(): TimecodeIntentState {
  const state = useTimelineStore.getState();
  const project = useProjectStore.getState();
  return {
    documentVerified: project.isLoaded && !project.sessionIdentityUnverified
      && !hasHardMainHistoryFailure(state.controller),
    filePath: project.filePath, documentName: project.name,
    localDocumentRevision: project.documentSwitchRevision,
    controller: state.controller, scopeTimelineId: state.activeTimelineId,
    selectedClipIds: state.selectedClipIds,
    gestureActive: state.isGestureFrameStaged()
      || (state.drag.mode !== 'none' && state.drag.mode !== 'playhead'),
  };
}

const runner = createTimecodeIntentRunner({
  read: readIntent,
  subscribe: listener => {
    const stopTimeline = useTimelineStore.subscribe(listener);
    const stopProject = useProjectStore.subscribe(listener);
    return () => { stopTimeline(); stopProject(); };
  },
  // Lazy import avoids mounting/initializing editor transport from clip render.
  flush: async () => {
    const { flushTimecodeEditorSync } = await import('../hooks/useEditorSync');
    return flushTimecodeEditorSync();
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
