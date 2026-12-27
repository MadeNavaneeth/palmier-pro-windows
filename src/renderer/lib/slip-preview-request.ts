import type { TimelineState } from '../store/timeline';
import type { SlipSourceFrameDraft } from '../../shared/media/slip-preview-ipc';
import { slipPreviewTarget, slipSourceIdentityMaterial } from '../../shared/media/slip-preview';

export interface SlipViewerIntent {
  /** Unique to a local gesture, never sent over IPC or persisted. */
  gestureId: symbol;
  key: string;
  request: SlipSourceFrameDraft;
  /** Internal equality material only; never sent over IPC or written to the DOM. */
  sourceIdentityMaterial: string;
}

/** Re-read the controller too: a silent adoption may precede React's update. */
export function slipViewerIntent(state: Pick<TimelineState, 'drag' | 'controller'>): SlipViewerIntent | null {
  const { drag, controller } = state;
  const slip = drag.slip;
  if (drag.mode !== 'slip' || !drag.clipId || !slip) return null;
  const project = controller.getProject();
  if (controller.getHistoryEpoch() !== slip.historyEpoch
    || controller.getActiveTimelineId() !== slip.scopeId
    || controller.getClips() !== slip.clips || controller.getTracks() !== slip.tracks
    || controller.getMedia() !== slip.media || project.settings.fps !== slip.fps
    || !Number.isFinite(slip.fps) || slip.fps <= 0) return null;
  const target = slipPreviewTarget(drag.clipId, !drag.singleHalf, slip.clips, slip.media, slip.plan);
  if (!target) return null;
  const clip = slip.clips.find(candidate => candidate.id === target.clipId);
  const asset = slip.media.find(candidate => candidate.id === target.assetId);
  if (!clip || !asset) return null;
  const request: SlipSourceFrameDraft = {
    scopeId: slip.scopeId, ...target,
    projectCreatedAt: project.createdAt, projectUpdatedAt: project.updatedAt, projectFps: slip.fps,
  };
  const sourceIdentityMaterial = slipSourceIdentityMaterial(slip.scopeId, clip, asset, slip.fps);
  return { gestureId: slip.gestureId, key: JSON.stringify([request, sourceIdentityMaterial]), request, sourceIdentityMaterial };
}

export function sameSlipViewerIntent(a: SlipViewerIntent | null, b: SlipViewerIntent | null): boolean {
  return a === null || b === null ? a === b : a.gestureId === b.gestureId && a.key === b.key;
}
