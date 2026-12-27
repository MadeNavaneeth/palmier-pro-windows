/**
 * Source-only two-up requests (#301). This is not a filesystem API: the
 * sender's existing session project resolves the clip and local media path.
 * No speculative project writes, compositing, or preview:frame broadcast.
 */
import path from 'path';
import { lstat } from 'fs/promises';
import { createHash } from 'crypto';
import type { DecodeRequest, DecodedFrame, FrameDecoder } from './frame-decoder';
import type { PreviewRequestContext } from './preview-compositor';
import type { SessionSender } from '../sessions';
import { MAX_SLIP_FRAME_SIDE } from './slip-frame';
import { fileKindOf } from '../../shared/media/file-kind';
import { slipPreviewFrames, slipPreviewSeekSeconds, slipSourceIdentityMaterial } from '../../shared/media/slip-preview';
import type { SlipSourceFrameRequest, SlipSourceFrameResult, SlipSourceImage } from '../../shared/media/slip-preview-ipc';
import { MAX_COMPOUND_DEPTH, timelineBreadcrumbs, timelineInScope } from '../../shared/editor/compound';
import { MAX_FRAME } from '../../shared/utils/safe-number';

const MAX_ACTIVE_SESSIONS = 2;
const requestKeys = [
  'scopeId', 'clipId', 'assetId', 'projectCreatedAt', 'projectUpdatedAt',
  'projectFps', 'firstSourceFrame', 'lastSourceFrame', 'sourceIdentity',
] as const;

type Resolver = (sender: SessionSender) => PreviewRequestContext | null;
interface Dependencies {
  /** A regular file's current identity, or null for missing/links/devices. */
  fileStamp: (assetPath: string) => Promise<string | null>;
  readFrame: (request: DecodeRequest) => Promise<DecodedFrame | null>;
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0');
}

function validFrame(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_FRAME;
}

export function narrowSlipSourceFrameRequest(raw: unknown): SlipSourceFrameRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== requestKeys.length || requestKeys.some(key => !Object.hasOwn(value, key))) return null;
  if ((value.scopeId !== null && !validText(value.scopeId))
    || !validText(value.clipId) || !validText(value.assetId)
    || !validText(value.projectCreatedAt) || !validText(value.projectUpdatedAt)
    || typeof value.projectFps !== 'number' || !Number.isFinite(value.projectFps) || value.projectFps <= 0
    || !validFrame(value.firstSourceFrame) || !validFrame(value.lastSourceFrame)
    || value.firstSourceFrame > value.lastSourceFrame
    || typeof value.sourceIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceIdentity)) return null;
  return {
    scopeId: value.scopeId, clipId: value.clipId, assetId: value.assetId,
    projectCreatedAt: value.projectCreatedAt, projectUpdatedAt: value.projectUpdatedAt,
    projectFps: value.projectFps,
    firstSourceFrame: value.firstSourceFrame, lastSourceFrame: value.lastSourceFrame,
    sourceIdentity: value.sourceIdentity,
  };
}

/** Match local video import syntax; reject protocols, UNC/device namespaces
 * and Win32 current-drive roots/alternate streams. This is a lexical guard;
 * lstat/file stamps are separate and not a filesystem authorization broker. */
export function isSlipLocalVideoPath(value: unknown, platform: NodeJS.Platform = process.platform): value is string {
  if (typeof value !== 'string' || value.includes('\0') || fileKindOf(value) !== 'video') return false;
  if (platform !== 'win32') return path.posix.isAbsolute(value) && !value.startsWith('//');

  const windows = value.replace(/\//g, '\\');
  // Accept only a fully qualified native drive, optionally with the long-drive
  // prefix. path.win32.isAbsolute also accepts '\foo', which is current-drive.
  const drivePath = windows.startsWith('\\\\?\\') ? windows.slice(4) : windows;
  if (!/^[a-z]:\\/i.test(drivePath)) return false;
  const tail = drivePath.slice(3);
  // A colon beyond the drive names an NTFS stream; invalid Win32 filename
  // punctuation/control bytes cannot describe an imported regular file.
  if (!tail || /[<>:"|?*\x00-\x1f]/.test(tail)) return false;
  const dosDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;
  // DOS device names remain reserved when followed by an extension, and
  // can occur in intermediate components too.
  return !tail.split('\\').some(part => dosDevice.test(part.split('.')[0].trimEnd()));
}

async function localFileStamp(assetPath: string): Promise<string | null> {
  const stat = await lstat(assetPath);
  if (!stat.isFile() || stat.size <= 0) return null;
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

interface Target {
  assetPath: string;
  firstSeconds: number;
  lastSeconds: number;
  identityMaterial: string;
  signature: string;
}

function resolveTarget(ctx: PreviewRequestContext, request: SlipSourceFrameRequest):
  { status: 'ok'; target: Target } | { status: 'stale' | 'unavailable' } {
  const { project } = ctx;
  if (project.createdAt !== request.projectCreatedAt || project.updatedAt !== request.projectUpdatedAt
    || project.settings.fps !== request.projectFps) return { status: 'stale' };

  // Dangling/orphan scopes must never silently fall back to the root. Explicit
  // own-key check also excludes inherited names in hand-edited project maps.
  if (request.scopeId !== null) {
    if (!Object.hasOwn(project.timelines ?? {}, request.scopeId)) return { status: 'unavailable' };
    const chain = timelineBreadcrumbs(project, request.scopeId);
    if (!chain || chain.length - 1 > MAX_COMPOUND_DEPTH) return { status: 'unavailable' };
  }
  const timeline = timelineInScope(project, request.scopeId);
  const clips = timeline.clips.filter(clip => clip.id === request.clipId);
  if (clips.length !== 1) return { status: 'unavailable' };
  const clip = clips[0];
  if ((clip.type !== 'video' && clip.type !== 'generated') || clip.assetId !== request.assetId) {
    return { status: 'unavailable' };
  }
  const tracks = timeline.tracks.filter(track => track.id === clip.trackId);
  if (tracks.length !== 1 || tracks[0].locked) return { status: 'unavailable' };
  const assets = project.media.filter(asset => asset.id === request.assetId);
  if (assets.length !== 1 || assets[0].type !== 'video' || !isSlipLocalVideoPath(assets[0].path)) {
    return { status: 'unavailable' };
  }
  const asset = assets[0];

  // Revalidate the whole proposed consumed source window in the session's
  // actual timebase. The renderer may not choose arbitrary seek bounds.
  const frames = slipPreviewFrames(clip, request.firstSourceFrame, asset.duration);
  if (!frames || frames.lastSourceFrame !== request.lastSourceFrame) return { status: 'unavailable' };

  const firstSeconds = slipPreviewSeekSeconds(frames.firstSourceFrame, asset, project.settings.fps);
  const lastSeconds = slipPreviewSeekSeconds(frames.lastSourceFrame, asset, project.settings.fps);
  if (firstSeconds === null || lastSeconds === null) return { status: 'unavailable' };
  const identityMaterial = slipSourceIdentityMaterial(request.scopeId, clip, asset, project.settings.fps);
  const signature = JSON.stringify([
    ctx.sessionId, project.createdAt, project.updatedAt, identityMaterial,
    frames.firstSourceFrame, frames.lastSourceFrame, firstSeconds, lastSeconds,
  ]);
  return { status: 'ok', target: { assetPath: asset.path, firstSeconds, lastSeconds, identityMaterial, signature } };
}

function safePixels(frame: DecodedFrame | null, target: Target, seconds: number): SlipSourceImage | null {
  if (!frame || frame.assetPath !== target.assetPath || !Number.isFinite(frame.sourceSeconds)
    || frame.sourceSeconds.toFixed(4) !== seconds.toFixed(4)
    || !Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height)
    || frame.width <= 0 || frame.height <= 0
    || frame.width > MAX_SLIP_FRAME_SIDE || frame.height > MAX_SLIP_FRAME_SIDE
    || !Buffer.isBuffer(frame.data) || frame.data.byteLength !== frame.width * frame.height * 4) return null;

  // A PAM subarray may share a Node Buffer pool. Do not expose unrelated
  // backing bytes across structured clone. Copy only this bounded payload
  // if the existing ArrayBuffer is not already exactly the RGBA span.
  const data = frame.data;
  const rgba = data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? new Uint8Array(data.buffer) : new Uint8Array(data);
  return { width: frame.width, height: frame.height, rgba };
}

/**
 * One active pair per session and at most two sessions globally. No queued
 * requests here: a busy renderer may retry its latest pointer position.
 * A separate lazy two-slot decoder never queues behind root playback or
 * caches pixels after the gesture. Wait for both sides even on rejection.
 */
export function createSlipSourceFrameHandler(resolve: Resolver, dependencies: Partial<Dependencies> = {}) {
  const active = new Set<string>();
  let decoderPromise: Promise<FrameDecoder> | undefined;
  const readFrame = dependencies.readFrame ?? (async (request: DecodeRequest) => {
    decoderPromise ??= import('./frame-decoder').then(({ FrameDecoder }) => new FrameDecoder({ cacheSize: 0, concurrency: 2 }));
    return (await decoderPromise).getFrame(request);
  });
  const fileStamp = dependencies.fileStamp ?? localFileStamp;

  return async (sender: SessionSender, raw: unknown): Promise<SlipSourceFrameResult> => {
    let sessionId: string | undefined;
    try {
      const request = narrowSlipSourceFrameRequest(raw);
      if (!request) return { status: 'invalid' };
      const context = resolve(sender);
      if (!context) return { status: 'unavailable' };
      if (active.has(context.sessionId) || active.size >= MAX_ACTIVE_SESSIONS) return { status: 'busy' };
      const attempt = resolveTarget(context, request);
      if (attempt.status !== 'ok') return { status: attempt.status };
      const target = attempt.target;
      // Matching IDs/timestamps are not enough when a relink or document
      // replacement reuses them. Compare the renderer's opaque digest with
      // the current session asset before touching that asset's filesystem.
      const identity = createHash('sha256').update(target.identityMaterial, 'utf8').digest('hex');
      if (identity !== request.sourceIdentity) return { status: 'stale' };
      sessionId = context.sessionId;
      active.add(sessionId);

      const stillCurrent = () => {
        const current = resolve(sender);
        if (!current || current.sessionId !== context.sessionId) return false;
        const live = resolveTarget(current, request);
        return live.status === 'ok' && live.target.signature === target.signature;
      };

      // Reserve the slot before filesystem I/O; even a slow offline volume
      // cannot trigger an unbounded number of probes.
      const stamp = await fileStamp(target.assetPath);
      if (!stillCurrent()) return { status: 'stale' };
      if (!stamp) return { status: 'unavailable' };

      const decode = (seconds: number) => Promise.resolve().then(() => readFrame({
        assetPath: target.assetPath, sourceSeconds: seconds,
        width: MAX_SLIP_FRAME_SIDE, height: MAX_SLIP_FRAME_SIDE, fit: 'contain', sourceVersion: stamp,
      }));
      const sameSeek = target.firstSeconds.toFixed(4) === target.lastSeconds.toFixed(4);
      const samples = await Promise.allSettled(sameSeek
        ? [decode(target.firstSeconds)]
        : [decode(target.firstSeconds), decode(target.lastSeconds)]);
      if (!stillCurrent()) return { status: 'stale' };
      // Do not reuse old file contents when the same path was replaced while
      // the decoder ran. (Ordinary OS stat is best-effort, not an access token.)
      const afterStamp = await fileStamp(target.assetPath);
      if (!stillCurrent() || stamp !== afterStamp) return { status: 'stale' };

      const first = samples[0].status === 'fulfilled'
        ? safePixels(samples[0].value, target, target.firstSeconds) : null;
      const second = samples[1];
      const last = sameSeek ? first : second?.status === 'fulfilled'
        ? safePixels(second.value, target, target.lastSeconds) : null;
      if (!first && !last) return { status: 'unavailable' };
      return {
        status: 'ready', firstSourceFrame: request.firstSourceFrame,
        lastSourceFrame: request.lastSourceFrame, first, last,
      };
    } catch {
      // Never return path-bearing fs/FFmpeg errors to the renderer.
      return { status: 'unavailable' };
    } finally {
      if (sessionId !== undefined) active.delete(sessionId);
    }
  };
}
