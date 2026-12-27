/**
 * Raw two-up viewer source selection (upstream #301).
 * Source frame indices stay in the project's timebase, including retimed clips.
 */
import type { Clip, Frame, MediaAsset } from '../types/project';
import type { SlipPlanResult } from '../editor/slip';
import { MAX_FRAME } from '../utils/safe-number';
import {
  assetDurationSeconds, clampSourceSeconds, effectiveSpeed, isSourceSeekable,
  projectFramesToSeconds, type ClipSourceWindow,
} from './source-time';

export interface SlipPreviewFrames {
  firstSourceFrame: Frame;
  lastSourceFrame: Frame;
}

export interface SlipPreviewTarget extends SlipPreviewFrames {
  clipId: string;
  assetId: string;
}

function validFrame(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_FRAME;
}

/**
 * Upstream shows first/last frames of the consumed SOURCE span, not the
 * last sampled timeline frame at speed != 1, nor a stale stored outPoint.
 * Validate both the consumed span and actual visible source clock.
 */
export function slipPreviewFrames(
  clip: ClipSourceWindow, first: Frame, sourceDuration: Frame,
): SlipPreviewFrames | null {
  if (!validFrame(first) || !validFrame(sourceDuration) || sourceDuration === 0
    || !validFrame(clip.inPoint) || !validFrame(clip.outPoint) || clip.outPoint <= clip.inPoint
    || clip.outPoint > sourceDuration
    || !validFrame(clip.durationFrames) || clip.durationFrames === 0) return null;

  const speed = effectiveSpeed(clip.speed);
  const consumed = Math.round(clip.durationFrames * speed);
  const lastOffset = (clip.durationFrames - 1) * speed;
  const last = first + Math.max(0, consumed - 1);
  const span = Math.max(clip.outPoint - clip.inPoint, consumed, Math.floor(lastOffset) + 1);
  if (!validFrame(span) || span > sourceDuration - clip.inPoint || span > sourceDuration - first
    || clip.inPoint + lastOffset >= sourceDuration || first + lastOffset >= sourceDuration
    || !validFrame(last) || last >= sourceDuration) return null;
  return { firstSourceFrame: first, lastSourceFrame: last };
}

/** The lead video, or the first timed visual linked to an audio lead. */
export function slipPreviewTarget(
  leadId: string, propagateToLinked: boolean, clips: readonly Clip[],
  media: readonly MediaAsset[], plan: SlipPlanResult,
): SlipPreviewTarget | null {
  if (plan.status === 'refused') return null;
  const leads = clips.filter(clip => clip.id === leadId);
  if (leads.length !== 1) return null;
  const lead = leads[0];

  function visualAsset(clip: Clip): MediaAsset | undefined {
    if (clip.type !== 'video' && clip.type !== 'generated') return;
    const matches = media.filter(asset => asset.id === clip.assetId);
    return matches.length === 1 && matches[0].type === 'video' ? matches[0] : undefined;
  }

  let display = lead;
  if (lead.type === 'audio') {
    if (!propagateToLinked || !lead.linkGroupId) return null;
    const partner = clips.find(clip => clip.linkGroupId === lead.linkGroupId && visualAsset(clip));
    if (!partner) return null;
    display = partner;
  }
  const asset = visualAsset(display);
  if (!asset || clips.filter(clip => clip.id === display.id).length !== 1) return null;

  // Ready plans omit members whose source shift rounded to zero. No-op
  // plans also show the existing source window: the two-up is live from
  // mouse-down, even before any pointer displacement.
  const window = plan.status === 'ready' ? plan.windows.find(w => w.clipId === display.id) : undefined;
  const frames = slipPreviewFrames(display, window?.inPoint ?? display.inPoint, asset.duration);
  return frames ? { clipId: display.id, assetId: asset.id, ...frames } : null;
}

/**
 * Canonical source identity for mirror consistency. This material stays
 * internal: only the digest crosses IPC. It is not an access permission.
 * The path is exact, not case/slash-normalized or derived from a URL.
 */
export function slipSourceIdentityMaterial(
  scopeId: string | null, clip: Clip, asset: MediaAsset, projectFps: number,
): string {
  return JSON.stringify([
    scopeId, clip.id, clip.type, clip.trackId, clip.assetId, clip.linkGroupId,
    clip.startFrame, clip.inPoint, clip.outPoint, clip.durationFrames, effectiveSpeed(clip.speed),
    asset.id, asset.type, asset.path, asset.duration, asset.fps,
    asset.width, asset.height, asset.fileSize, asset.addedAt, projectFps,
  ]);
}

/** Browser-compatible SHA-256 of the source identity; no new dependency. */
export async function hashSlipSourceIdentity(material: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The existing preview seek contract, with strict positive known duration. */
export function slipPreviewSeekSeconds(
  frame: Frame, asset: Pick<MediaAsset, 'duration' | 'fps'>, projectFps: number,
): number | null {
  if (!validFrame(frame) || !validFrame(asset.duration) || frame >= asset.duration
    || !Number.isFinite(projectFps) || projectFps <= 0) return null;
  const duration = assetDurationSeconds(asset, projectFps);
  const seconds = projectFramesToSeconds(frame, projectFps);
  if (!Number.isFinite(duration) || duration <= 0 || !isSourceSeekable(seconds, duration)) return null;

  const seek = clampSourceSeconds(seconds, duration, asset.fps);
  // FFmpeg receives four decimal places. Do not round an otherwise valid
  // sub-frame seek onto the source's exclusive end.
  return isSourceSeekable(Number(seek.toFixed(4)), duration) ? seek : null;
}
