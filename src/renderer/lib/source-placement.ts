import type { MediaAsset, Project } from '../../shared/types/project';
import { assetDurationSeconds, secondsToProjectFrames } from '../../shared/media/source-time';

/** View-only identity; document switches can reuse both asset and track ids. */
export function sourcePlacementDocumentKey(project: Project, historyEpoch: number): string {
  return JSON.stringify([project.createdAt, historyEpoch]);
}

/** Mark identity includes actual source and its project-frame timebase.
 * Cosmetic media changes such as a rename do not invalidate a mark. */
export function sourcePlacementIdentity(
  project: Project, asset: MediaAsset | undefined, historyEpoch: number,
): string | null {
  if (!asset || (asset.type !== 'video' && asset.type !== 'audio')) return null;
  return JSON.stringify([
    sourcePlacementDocumentKey(project, historyEpoch), asset.id, asset.type, asset.path,
    asset.duration, asset.fps, asset.fileSize, asset.addedAt, project.settings.fps,
  ]);
}

export type SourcePlacementWindow =
  | { ok: true; source?: [number, number] }
  | { ok: false; reason: 'invalid-window' | 'unknown-duration' };

/** Parse an entire decimal field; parseFloat silently accepted a suffix. */
function seconds(text: string): number | null {
  const value = text.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Blank marks (or default zero In) mean the existing full-source workflow.
 * An explicit In alone uses the known end, an Out alone starts at zero.
 * Invalid explicit marks can never degrade to a destructive full placement. */
export function resolveSourcePlacementWindow(
  asset: Pick<MediaAsset, 'duration'>, fps: number, inText: string, outText: string,
): SourcePlacementWindow {
  const hasIn = inText.trim() !== '';
  const hasOut = outText.trim() !== '';
  const start = hasIn ? seconds(inText) : 0;
  if (start === null) return { ok: false, reason: 'invalid-window' };
  if (start === 0 && !hasOut) return { ok: true };
  const explicitEnd = hasOut ? seconds(outText) : undefined;
  if (explicitEnd === null) return { ok: false, reason: 'invalid-window' };
  const length = assetDurationSeconds(asset, fps);
  if (!(length > 0) || !Number.isSafeInteger(asset.duration) || !(fps > 0)) {
    return { ok: false, reason: 'unknown-duration' };
  }
  const end = Math.min(explicitEnd ?? length, length);
  // This is the controller's actual project-frame quantization. A mark
  // just below the end can round past the last readable source frame.
  const startFrame = secondsToProjectFrames(start, fps);
  const endFrame = secondsToProjectFrames(end, fps);
  if (start >= length || end <= start || startFrame >= asset.duration || endFrame <= startFrame) {
    return { ok: false, reason: 'invalid-window' };
  }
  return { ok: true, source: [start, end] };
}
