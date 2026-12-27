import type { Project } from '../../shared/types/project';
import { HISTOGRAM_BINS, type PreviewHistogram } from '../../shared/preview/histogram';
import { isPreviewFrameStamp, type PreviewFrameStamp, type PreviewHistogramEvent } from '../../shared/preview/histogram-wire';

export interface ScopeView { frameIndex: number; width: number; height: number; createdAt: string; updatedAt: string; }
export function scopeViewOfProject(project: Project): ScopeView {
  return { frameIndex: project.timeline.playheadFrame, width: project.settings.width,
    height: project.settings.height, createdAt: project.createdAt, updatedAt: project.updatedAt };
}
export function stampMatchesScopeView(s: PreviewFrameStamp, v: ScopeView): boolean {
  return s.frameIndex === v.frameIndex && s.width === v.width && s.height === v.height
    && s.createdAt === v.createdAt && s.updatedAt === v.updatedAt;
}
/** Paused pixels may land only for the current renderable view. The
 * scope stamp is optional: an explicitly requested, settled frame that
 * cannot produce a histogram can still be a valid preview. Playback keeps
 * its real-time frame/drop behavior. */
export function mayPaintPreviewFrame(
  isPlaying: boolean, canRender: boolean, pendingEpoch: number, currentEpoch: number,
  stamp: PreviewFrameStamp | null, view: ScopeView,
): boolean {
  return isPlaying || (canRender && pendingEpoch === currentEpoch
    && (stamp === null || stampMatchesScopeView(stamp, view)));
}

function isHistogram(value: unknown): value is PreviewHistogram {
  if (!value || typeof value !== 'object') return false;
  const channels = value as Record<string, unknown>;
  for (const key of ['y','r','g','b'] as const) {
    const bins = channels[key];
    if (!Array.isArray(bins) || bins.length !== HISTOGRAM_BINS) return false;
    for (let i = 0; i < HISTOGRAM_BINS; i++) {
      const v: unknown = bins[i];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return false;
    }
  }
  return true;
}
/** IPC event is unknown at the renderer boundary. Invalid/missing means no scope. */
export function readHistogramEvent(value: unknown): PreviewHistogramEvent {
  if (!value || typeof value !== 'object') return null;
  const event = value as Record<string, unknown>;
  if (!isPreviewFrameStamp(event.stamp) || (event.bins !== null && !isHistogram(event.bins))) return null;
  return { stamp: event.stamp, bins: event.bins };
}
