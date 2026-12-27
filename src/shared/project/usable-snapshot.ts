import type { Project } from '../types/project';

/**
 * Shared core shape for live renderer authority and normalized prepared
 * documents. Not a global file schema or edit-time caps: optional legacy
 * features and unknown fields remain untouched.
 */
export function isUsableProjectSnapshot(value: unknown): value is Project {
  // Only yield for structurally usable live peer snapshots. This is a
  // narrow precondition for changing settlement, not a global file validator.
  const record = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const positive = (v: unknown): boolean => finite(v) && v > 0;
  const nonnegative = (v: unknown): boolean => finite(v) && v >= 0;
  const named = (v: Record<string, unknown>): boolean =>
    typeof v.id === 'string' && typeof v.name === 'string';
  const records = (v: unknown, check: (item: Record<string, unknown>) => boolean): boolean =>
    Array.isArray(v) && v.every(item => record(item) && check(item));
  const clip = (v: Record<string, unknown>): boolean =>
    typeof v.id === 'string' && typeof v.assetId === 'string'
    && typeof v.trackId === 'string' && typeof v.type === 'string'
    && nonnegative(v.startFrame) && nonnegative(v.durationFrames)
    && nonnegative(v.inPoint) && nonnegative(v.outPoint);
  const track = (v: Record<string, unknown>): boolean =>
    named(v) && typeof v.type === 'string' && finite(v.order);
  const asset = (v: Record<string, unknown>): boolean =>
    typeof v.id === 'string' && typeof v.path === 'string' && typeof v.filename === 'string'
    && typeof v.type === 'string' && nonnegative(v.duration);
  const marker = (v: Record<string, unknown>): boolean =>
    named(v) && nonnegative(v.startFrame) && nonnegative(v.durationFrames)
    && typeof v.color === 'string' && typeof v.comment === 'string';
  const timeline = (v: unknown): boolean =>
    record(v) && records(v.clips, clip) && records(v.tracks, track)
    && (v.markers === undefined || records(v.markers, marker))
    && nonnegative(v.playheadFrame);
  if (!record(value) || !finite(value.version)) return false;
  const peer = value;
  if (typeof peer.name !== 'string' || typeof peer.createdAt !== 'string'
    || typeof peer.updatedAt !== 'string' || !record(peer.settings)
    || !positive(peer.settings.width) || !positive(peer.settings.height)
    || !positive(peer.settings.fps) || !positive(peer.settings.sampleRate)
    || typeof peer.settings.backgroundColor !== 'string'
    || !records(peer.media, asset) || !timeline(peer.timeline)
    || (peer.mediaFolders !== undefined && !records(peer.mediaFolders, named))
    || (peer.timelines !== undefined
      && (!record(peer.timelines) || !Object.values(peer.timelines).every(timeline)))) return false;
  return true;
}
