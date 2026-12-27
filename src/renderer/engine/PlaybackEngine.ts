/**
 * PlaybackEngine — manages the requestAnimationFrame loop for real-time preview.
 *
 * Responsibilities:
 * - Advances the playhead at the project's frame rate
 * - Requests frame composition from the main process for each frame
 * - Handles J/K/L playback rates (reverse, pause, forward, 2x, 4x, 8x)
 * - Prefetches frames ahead of the playhead
 * - Syncs audio playback position (Phase 3.5)
 *
 * Runs entirely in the renderer process. Communicates with main via IPC
 * for frame decoding + composition.
 */

import { useTimelineStore } from '../store/timeline';
import { normalizePlaybackRate } from '../../shared/editor/playback-rate';
import { visibleTitleRasters } from './title-raster-cache';
import { visibleShapeRasters } from './shape-raster-cache';

export type PlaybackState = 'stopped' | 'playing' | 'seeking';

type CompositeIntent = { kind: 'frame'; frame: number } | { kind: 'mirror-refresh' };

/**
 * Largest frame gap the loop will try to make up. Anything longer is dropped
 * rather than replayed frame by frame.
 */
const MAX_CATCHUP_MS = 250;

/**
 * Consecutive composite failures before the engine says something.
 *
 * A single dropped frame under load is normal and must stay silent. A run of
 * them means the decoder or compositor is broken, which previously showed up
 * only as a frozen preview with nothing in the log to explain it (upstream #89).
 */
const COMPOSITE_FAILURE_REPORT_THRESHOLD = 30;

export class PlaybackEngine {
  private rafId: number = 0;
  private lastTimestamp: number = 0;
  private frameAccumulator: number = 0;
  private state: PlaybackState = 'stopped';
  private disposed = false;

  // Loop state (upstream #428)
  private loopEnabled = false;
  private loopStart = 0;
  private loopEnd = 0;
  private consecutiveCompositeFailures = 0;
  private hasReportedCompositeFailure = false;
  /**
   * The one composite currently outstanding to main, and the newest frame
   * requested while it was in flight (null = none queued). See
   * `requestComposite` for why playback coalesces through these instead of
   * issuing an IPC call per tick.
   */
  private compositeInFlight: Promise<void> | null = null;
  private pendingCompositeIntent: CompositeIntent | null = null;
  /** Per-tick observers (preview audio reconciliation, R2). */
  private tickListeners = new Set<(playhead: number) => void>();

  // ─── Playback health (R2 dropped-frame indicator) ─────────────────────────
  /** Composites that outlived their frame budget during playback. */
  private slowComposites = 0;
  /** Ticks where more than one frame was advanced at once (real drops). */
  private multiFrameTicks = 0;
  private lastTickAdvanced = 1;

  /** Snapshot for the UI's preview-health indicator. */
  getPlaybackHealth(): { slowComposites: number; multiFrameTicks: number } {
    return {
      slowComposites: this.slowComposites,
      multiFrameTicks: this.multiFrameTicks,
    };
  }

  resetPlaybackHealth(): void {
    this.slowComposites = 0;
    this.multiFrameTicks = 0;
    this.lastTickAdvanced = 1;
  }

  /** Subscribe to playhead movement during playback. Returns an unsubscribe. */
  addTickListener(listener: (playhead: number) => void): () => void {
    this.tickListeners.add(listener);
    return () => this.tickListeners.delete(listener);
  }

  // Prefetch lookahead (frames ahead of playhead to decode)
  private prefetchAhead = 15;

  constructor(private readonly mayDispatchPaused?: (frame: number) => boolean) {}

  start(): void {
    if (this.state === 'playing') return;
    this.state = 'playing';
    this.lastTimestamp = performance.now();
    this.frameAccumulator = 0;
    this.tick(this.lastTimestamp);
  }

  stop(): void {
    this.state = 'stopped';
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  seek(frame: number): void {
    const store = useTimelineStore.getState();
    store.setPlayhead(frame);
    for (const listener of this.tickListeners) listener(frame);
    // Detached on purpose: a seek must not block the caller on a decode.
    void this.requestComposite(frame);
  }

  /** Immediate root-surface render, without writing the playhead or mirror. */
  refreshRootFrame(): void {
    if (this.disposed || useTimelineStore.getState().isPlaying) return;
    void this.requestComposite(useTimelineStore.getState().project.timeline.playheadFrame);
  }

  /** An accepted mirror settled. Queue an optional redraw of the CURRENT
   * paused root frame, never the cursor of an older acknowledgement. */
  refreshAfterMirror(): void {
    if (this.mirrorRefreshFrame() === null) return;
    void this.queueComposite({ kind: 'mirror-refresh' });
  }

  private mirrorRefreshFrame(): number | null {
    const store = useTimelineStore.getState();
    if (this.disposed || store.isPlaying || store.isGestureFrameStaged()) return null;
    const frame = store.project.timeline.playheadFrame;
    return !this.mayDispatchPaused || this.mayDispatchPaused(frame) ? frame : null;
  }

  setLoopRange(enabled: boolean, start?: number, end?: number): void {
    this.loopEnabled = enabled;
    this.loopStart = start ?? 0;
    this.loopEnd = end ?? 0;
  }

    dispose(): void {
    this.stop();
    this.disposed = true;
  }

  isPlaying(): boolean {
    return this.state === 'playing';
  }

  // ─── Internal ────────────────────────────────────────────────────────────

  private tick = (timestamp: number): void => {
    if (this.disposed || this.state !== 'playing') return;

    const store = useTimelineStore.getState();
    const fps = store.getProjectFps();
    const rate = normalizePlaybackRate(store.playbackRate);
    const frameDuration = 1000 / fps; // ms per frame

    // Elapsed time, bounded. A backgrounded window, a long GC pause, or a
    // blocked main process can hand back a gap of many seconds; without the
    // bound the catch-up loop below would run thousands of iterations in one
    // frame and stall the renderer instead of dropping the missed time.
    const elapsed = Math.min(Math.max(0, timestamp - this.lastTimestamp), MAX_CATCHUP_MS);
    this.lastTimestamp = timestamp;

    // Accumulate sub-frame time. Slow rates (0.25x) advance a frame every few
    // ticks, which is exactly what the accumulator is for.
    this.frameAccumulator += elapsed * Math.abs(rate);

    // Advance by whole frames
    let advanced = false;
    let advancedCount = 0;
    let stopAfterTick = false;
    while (this.frameAccumulator >= frameDuration) {
      this.frameAccumulator -= frameDuration;
      const current = store.getPlayhead();
      const direction = rate >= 0 ? 1 : -1;
      const next = current + direction;
      const hasActiveLoop = this.loopEnabled && this.loopEnd > this.loopStart;

      // Check the marked range before the project bounds.  A reverse loop with
      // an in point at zero must wrap here, rather than being mistaken for
      // playback that has reached the start of the project.
      if (hasActiveLoop) {
        if (direction > 0 && next >= this.loopEnd) {
          store.setPlayhead(this.loopStart);
          advanced = true;
          advancedCount += 1;
          continue;
        }
        if (direction < 0 && next <= this.loopStart) {
          // The out point is exclusive in forward playback, so the last frame
          // in the reverse direction is one before it.
          store.setPlayhead(this.loopEnd - 1);
          advanced = true;
          advancedCount += 1;
          continue;
        }
      }

      // Bounds check. With loop mode off, a marked range is ignored and normal
      // project playback stops at its end (legacy preview semantics).
      if (next < 0) {
        store.setPlayhead(0);
        advanced = true;
        advancedCount += 1;
        stopAfterTick = true;
        break;
      }

      const duration = store.getProjectDuration();
      if (next >= duration) {
        store.setPlayhead(duration);
        advanced = true;
        advancedCount += 1;
        stopAfterTick = true;
        break;
      }

      store.setPlayhead(next);
      advanced = true;
      advancedCount += 1;
    }

    // Health: a tick that advanced more than one frame means the composite
    // pipeline did not keep up with the clock (dropped frames, R2).
    if (advanced && advancedCount > 1) this.multiFrameTicks += 1;

    // Request composite for current frame. Detached on purpose: the loop must
    // keep the clock moving whether or not this frame arrives in time.
    if (advanced) {
      const playhead = store.getPlayhead();
      void this.requestComposite(playhead);
      void this.requestPrefetch(playhead, rate >= 0 ? 1 : -1);
      for (const listener of this.tickListeners) listener(store.getPlayhead());
    }

    if (stopAfterTick) {
      // Notify the final boundary frame before stopping so the preview does
      // not retain a stale composite.
      this.stop();
      useTimelineStore.setState({ isPlaying: false });
      return;
    }

    this.rafId = requestAnimationFrame(this.tick);
  };

  /**
   * Ask the main process to composite one frame, coalesced to one in flight.
   *
   * The tick loop issues this detached every advanced tick, so without
   * coalescing a composite slower than the frame interval queues one IPC
   * (and one input-buffer copy + native dispatch) per tick behind the
   * compositor's serialized GPU work. Each queued completion then arrives
   * already superseded by a newer main-side request and is discarded by
   * main's freshness gate — under sustained load no frame ever publishes
   * and playback appears frozen even though the compositor is busy.
   *
   * So while a composite is outstanding, requests collapse to the newest
   * intent only (`pendingCompositeIntent`, replaced wholesale); when the
   * in-flight composite lands, the newest queued frame dispatches next.
   * Every completion is therefore the newest *dispatched* work and main's
   * freshness gate lets it publish. A seek during flight lands in the same
   * pending slot, so it dispatches as soon as the current composite
   * finishes — one composite of latency, never queued behind obsolete
   * frames. Intermediates are dropped, which is the same trade the tick
   * loop already makes (detached on purpose, clock keeps moving).
   *
   * This layer, not the compositor, owns the coalescing: it is the only
   * issuer of preview composites at frame rate, and main's gate can only
   * drop work after the IPC + decode + copy have already been paid for.
   * (Main still checks currency before its own native dispatch, which
   * covers the non-playback issuers.)
   */
  private requestComposite(frame: number): Promise<void> {
    return this.queueComposite({ kind: 'frame', frame });
  }

  private queueComposite(intent: CompositeIntent): Promise<void> {
    if (this.compositeInFlight) {
      // A valid queued explicit current-frame request will use the accepted
      // mirror when dispatched; do not downgrade it to an optional redraw.
      if (intent.kind === 'mirror-refresh'
        && this.pendingCompositeIntent?.kind === 'frame'
        && this.pendingCompositeIntent.frame === this.mirrorRefreshFrame()) {
        return this.compositeInFlight;
      }
      this.pendingCompositeIntent = intent;
      return this.compositeInFlight;
    }
    const drain = async (): Promise<void> => {
      let current = intent;
      for (;;) {
        // An acknowledgement can wait behind a real renderer request.
        // Recheck root cursor, playback, staging and editorial authority
        // when it actually dispatches, not only on enqueue.
        const frame = current.kind === 'frame' ? current.frame : this.mirrorRefreshFrame();
        if (frame !== null) await this.dispatchComposite(frame);
        const pending = this.pendingCompositeIntent;
        this.pendingCompositeIntent = null;
        if (pending === null || this.disposed) break;
        current = pending;
      }
    };
    this.compositeInFlight = drain().finally(() => {
      this.compositeInFlight = null;
    });
    return this.compositeInFlight;
  }

  /**
   * Composite exactly one frame now (the coalescing loop above decides
   * when, and never calls this while another dispatch is outstanding).
   *
   * A miss is non-fatal — dropping a frame is better than stalling the clock —
   * but a sustained run of misses is a real fault and is reported once rather
   * than discarded silently (#89).
   */
  private async dispatchComposite(frame: number): Promise<void> {
    const store = useTimelineStore.getState();
    if (!store.isPlaying && this.mayDispatchPaused && !this.mayDispatchPaused(frame)) return;
    const startedAt = this.state === 'playing' ? performance.now() : null;
    try {
      // Title and shape clips have no decodable media asset, so only the
      // renderer's canvas engine can produce their pixels; rasterize
      // whichever are visible at this frame and hand the buffers to the
      // main-process compositor alongside the frame index (#title-preview
      // parity; shapes ride the same payload keyed by clip id).
      const titles = [
        ...visibleTitleRasters(store.project, frame),
        ...visibleShapeRasters(store.project, frame),
      ];
      // IPC call to main process which runs frame decode + Rust compositor
      await window.palmier.preview.compositeFrame(frame, titles);
      this.consecutiveCompositeFailures = 0;
      this.hasReportedCompositeFailure = false;
      if (startedAt !== null) {
        const frameBudgetMs = 1000 / Math.max(1, store.getProjectFps() * Math.abs(normalizePlaybackRate(store.playbackRate)));
        if (performance.now() - startedAt > frameBudgetMs) {
          this.slowComposites += 1;
        }
      }
    } catch (err) {
      this.consecutiveCompositeFailures += 1;
      if (
        this.consecutiveCompositeFailures >= COMPOSITE_FAILURE_REPORT_THRESHOLD
        && !this.hasReportedCompositeFailure
      ) {
        // Reported once per outage, so a broken compositor is diagnosable
        // without flooding the console at frame rate.
        this.hasReportedCompositeFailure = true;
        console.error(
          `[PlaybackEngine] ${this.consecutiveCompositeFailures} consecutive frame `
          + 'composite failures. Preview is not updating.',
          err,
        );
      }
    }
  }

  /**
   * Warm the decoder ahead of the playhead.
   *
   * Failures are genuinely ignorable: a prefetch miss only costs the decode
   * being redone when the frame is actually needed.
   */
  private async requestPrefetch(currentFrame: number, direction: number): Promise<void> {
    try {
      const frames: number[] = [];
      for (let i = 1; i <= this.prefetchAhead; i++) {
        frames.push(currentFrame + i * direction);
      }
      await window.palmier.preview.prefetch(frames.filter((f) => f >= 0));
    } catch {
      // Ignorable by design: the frame is decoded on demand if this missed.
    }
  }
}

// ─── Singleton ───────────────────────────────────────────────────────────────

let engineInstance: PlaybackEngine | null = null;

export function getPlaybackEngine(): PlaybackEngine {
  if (!engineInstance) {
    engineInstance = new PlaybackEngine();
  }
  return engineInstance;
}
