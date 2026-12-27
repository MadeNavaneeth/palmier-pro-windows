/**
 * FrameDecoder — decodes video frames at specific source timestamps via FFmpeg.
 *
 * Uses `ffmpeg -ss <seconds> -i <input> -frames:v 1 -f rawvideo -pix_fmt rgba
 * pipe:1` to produce raw RGBA buffers, with an LRU cache and bounded decode
 * concurrency.
 *
 * Decode requests are addressed by SOURCE SECONDS, not by a frame index. The
 * caller converts timeline frames to source time through
 * `shared/media/source-time.ts`, so the decoder never has to guess whether an
 * index belongs to the project's frame space or the source's own (upstream #68).
 */

import { spawn } from 'child_process';
import {
  decodeSlipFrameArgs, MAX_SLIP_FRAME_SIDE, MAX_SLIP_PAM_BYTES, parseSlipPam,
  type SlipFramePixels,
} from './slip-frame';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface DecodedFrame {
  assetPath: string;
  /** Source offset this buffer was decoded at, in seconds. */
  sourceSeconds: number;
  width: number;
  height: number;
  /** Raw RGBA pixel data, exactly width * height * 4 bytes. */
  data: Buffer;
  decodedAt: number; // Date.now()
}

export interface DecodeRequest {
  assetPath: string;
  width: number;
  height: number;
  /** Offset into the source file, in seconds. */
  sourceSeconds: number;
  /** Internal-only bounded source preview; output uses actual display aspect. */
  fit?: 'contain';
  /** Internal file identity for transient contain dedupe across relinks. */
  sourceVersion?: string;
}

/** Per-frame decode budget. A seek that cannot be served is dropped, not retried. */
const DECODE_TIMEOUT_MS = 5000;

/**
 * FFmpeg arguments for one RGBA frame, testable without spawning a process.
 *
 * The scaler is bicubic, not the default bilinear: frames are decoded at the
 * clip's canvas rect and then upscaled by the GPU compositor whenever the
 * preview canvas exceeds the requested size, so a smoother filter here keeps
 * magnified previews free of the bilinear staircase texture (upstream #573).
 */
export function decodeVideoArgs(
  inputPath: string,
  timestampSec: number,
  width: number,
  height: number,
): string[] {
  return [
    '-nostdin',
    '-loglevel', 'error',
    // -ss before -i is an input seek: FFmpeg jumps to the nearest keyframe
    // instead of decoding the file from the start.
    '-ss', timestampSec.toFixed(4),
    '-i', inputPath,
    '-frames:v', '1',
    '-an',
    '-vf', `scale=${width}:${height}:flags=bicubic`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    'pipe:1',
  ];
}

/**
 * Cache/dedupe identity for a decode.
 *
 * The size is part of the key. Without it a frame decoded for a 1920x1080 canvas
 * would be handed back for a 1080x1920 request after a project-settings change,
 * and the compositor would submit a buffer whose length disagrees with the layer
 * it describes.
 */
export function decodeRequestKey(request: DecodeRequest): string {
  if (request.fit === 'contain') {
    return JSON.stringify([request.assetPath, request.width, request.height, 'pam', request.sourceVersion ?? null, request.sourceSeconds.toFixed(4)]);
  }
  const ms = Math.round(request.sourceSeconds * 1000);
  return `${request.assetPath}|${request.width}x${request.height}|${ms}`;
}

// ─── LRU Cache ───────────────────────────────────────────────────────────────

class FrameCache {
  private cache = new Map<string, DecodedFrame>();
  private maxSize: number;

  constructor(maxSize = 120) {
    this.maxSize = maxSize;
  }

  get(key: string): DecodedFrame | null {
    const frame = this.cache.get(key);
    if (!frame) return null;
    // Re-insert to mark most recently used; Map preserves insertion order.
    this.cache.delete(key);
    this.cache.set(key, frame);
    return frame;
  }

  set(key: string, frame: DecodedFrame): void {
    this.cache.delete(key);
    this.cache.set(key, frame);
    while (this.cache.size > this.maxSize) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

// ─── Frame Decoder ───────────────────────────────────────────────────────────

export class FrameDecoder {
  private cache: FrameCache;
  private pendingDecodes = new Map<string, Promise<DecodedFrame | null>>();
  private concurrency: number;
  private activeDecodes = 0;
  /** Waiters released as decode slots free up, instead of polling for one. */
  private slotWaiters: (() => void)[] = [];

  constructor(options?: { cacheSize?: number; concurrency?: number }) {
    this.cache = new FrameCache(options?.cacheSize ?? 120);
    this.concurrency = Math.max(1, options?.concurrency || 4);
  }

  /**
   * Get a decoded frame, from cache when possible.
   *
   * Returns null for an unusable request or a failed decode; callers skip the
   * layer rather than blocking the frame.
   */
  async getFrame(request: DecodeRequest): Promise<DecodedFrame | null> {
    if (!this.isValidRequest(request)) return null;

    const key = decodeRequestKey(request);
    const cached = this.cache.get(key);
    if (cached) return cached;

    // Coalesce identical in-flight decodes so a scrub burst spawns one process
    // per distinct frame instead of one per request.
    const pending = this.pendingDecodes.get(key);
    if (pending) return pending;

    const promise = this.decode(key, request);
    this.pendingDecodes.set(key, promise);
    try {
      return await promise;
    } finally {
      this.pendingDecodes.delete(key);
    }
  }

  /** Prefetch frames ahead of the playhead. Never rejects. */
  async prefetch(requests: DecodeRequest[]): Promise<void> {
    const pending = requests.filter(
      (request) => this.isValidRequest(request) && !this.cache.has(decodeRequestKey(request)),
    );
    // Concurrency is enforced inside decode(), so all requests can be issued at
    // once; a failure in one must not abandon the rest.
    await Promise.allSettled(pending.map((request) => this.getFrame(request)));
  }

  /** Clear the frame cache (e.g. on project switch). */
  clearCache(): void {
    this.cache.clear();
    this.pendingDecodes.clear();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  // ─── Internal ────────────────────────────────────────────────────────────

  private isValidRequest(request: DecodeRequest): boolean {
    return (
      typeof request.assetPath === 'string'
      && request.assetPath.length > 0
      && Number.isFinite(request.sourceSeconds)
      && request.sourceSeconds >= 0
      && Number.isInteger(request.width)
      && Number.isInteger(request.height)
      && request.width > 0
      && request.height > 0
      && (request.fit === undefined || (request.fit === 'contain'
        && request.width === MAX_SLIP_FRAME_SIDE && request.height === MAX_SLIP_FRAME_SIDE))
    );
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeDecodes < this.concurrency) {
      this.activeDecodes += 1;
      return;
    }
    // The releasing decode transfers its reserved slot directly to this waiter.
    await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
  }

  private releaseSlot(): void {
    const next = this.slotWaiters.shift();
    if (next) next();
    else this.activeDecodes -= 1;
  }

  private async decode(key: string, request: DecodeRequest): Promise<DecodedFrame | null> {
    await this.acquireSlot();
    try {
      const pixels = await this.runFfmpeg(request);
      if (!pixels) return null;

      const frame: DecodedFrame = {
        assetPath: request.assetPath,
        sourceSeconds: request.sourceSeconds,
        width: pixels.width,
        height: pixels.height,
        data: pixels.data,
        decodedAt: Date.now(),
      };
      this.cache.set(key, frame);
      return frame;
    } finally {
      this.releaseSlot();
    }
  }

  private runFfmpeg(request: DecodeRequest): Promise<SlipFramePixels | null> {
    const { assetPath, sourceSeconds, width, height } = request;
    const contain = request.fit === 'contain';
    return new Promise((resolve) => {
      const args = contain
        ? decodeSlipFrameArgs(assetPath, sourceSeconds)
        : decodeVideoArgs(assetPath, sourceSeconds, width, height);
      const proc = spawn('ffmpeg', args, {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });

      const chunks: Buffer[] = [];
      let totalSize = 0;
      const maxSize = contain ? MAX_SLIP_PAM_BYTES : width * height * 4;
      let settled = false;
      let killingContain = false;

      // The timer is cleared on every exit path. Leaving it armed kept a handle
      // alive per decode and fired a kill against an already-exited process.
      // A contain decode occupies a slot until the child actually closes.
      // kill() requests termination; it does not prove the process exited.
      function abortContain(): void {
        if (settled || killingContain) return;
        killingContain = true;
        chunks.length = 0;
        totalSize = 0;
        clearTimeout(timeout);
        try {
          proc.kill('SIGKILL');
        } catch {
          // Fail closed: do not free this slot while the child may be live.
        }
      }

      const timeout = setTimeout(() => {
        if (contain) abortContain();
        else {
          proc.kill('SIGKILL');
          finish(null);
        }
      }, DECODE_TIMEOUT_MS);

      function finish(result: SlipFramePixels | null): void {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      }

      proc.stdout.on('data', (chunk: Buffer) => {
        if (settled || killingContain) return;
        // Refuse excess before retaining it; an unexpected stream must not
        // undermine the fixed per-frame allocation boundary.
        if (chunk.length > maxSize - totalSize) {
          if (contain) abortContain();
          else {
            finish(null);
            proc.kill('SIGKILL');
          }
          return;
        }
        chunks.push(chunk);
        totalSize += chunk.length;
      });

      proc.on('close', (code) => {
        if (settled) return;
        if (killingContain || code !== 0 || (!contain && totalSize !== maxSize)) {
          finish(null);
          return;
        }
        const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalSize);
        finish(contain ? parseSlipPam(data) : { width, height, data });
      });

      proc.on('error', () => {
        // Spawn failure has no child to wait for. An error after a PID was
        // assigned may instead be a failed kill; keep the occupied slot.
        if (contain && proc.pid !== undefined) abortContain();
        else finish(null);
      });
    });
  }
}

// ─── Singleton for the main process ──────────────────────────────────────────

let decoderInstance: FrameDecoder | null = null;

export function getFrameDecoder(): FrameDecoder {
  if (!decoderInstance) {
    decoderInstance = new FrameDecoder({ cacheSize: 120, concurrency: 4 });
  }
  return decoderInstance;
}
