import { isPreviewFrameStamp, type PreviewFrameStamp, type ScopePaintReport } from '../../shared/preview/histogram-wire';

export const PREVIEW_SCOPE_INTERVAL_MS = 100;
type Timer = ReturnType<typeof setTimeout>;
interface ScopeClock {
  now(): number;
  set(fn: () => void, delay: number): Timer;
  clear(timer: Timer): void;
}
const systemClock: ScopeClock = {
  now: () => performance.now(), set: (fn, delay) => setTimeout(fn, delay), clear: timer => clearTimeout(timer),
};

/** One in-flight paint report, newest trailing sample, priority scoped clear. */
export class PreviewScopeReporter {
  private pending: PreviewFrameStamp | null = null;
  private pendingClear = 0;
  private highestSeen = 0;
  private clearedThrough = 0;
  private lastPaintReportAt = -Infinity;
  private timer: Timer | undefined;
  private inFlight = false;
  private closed = false;

  constructor(private readonly send: (report: ScopePaintReport) => Promise<unknown>,
    private readonly clock: ScopeClock = systemClock) {}

  painted(stamp: PreviewFrameStamp): void {
    if (this.closed || !isPreviewFrameStamp(stamp) || stamp.generation <= this.highestSeen) return;
    this.highestSeen = stamp.generation;
    this.pending = stamp;
    this.pump();
  }

  /** Clear only through a known paint generation; never erase a later paint. */
  clear(throughGeneration = this.highestSeen): void {
    if (!this.closed) this.queueClear(throughGeneration);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = null;
    this.cancelTimer();
    // A current in-flight report can still settle; send a scoped final clear
    // after it, allowing a newer mounted viewer's generation to survive.
    this.queueClear(this.highestSeen);
  }

  private queueClear(generation: number): void {
    if (!Number.isSafeInteger(generation) || generation <= this.clearedThrough) return;
    this.clearedThrough = generation;
    this.highestSeen = Math.max(this.highestSeen, generation);
    if (this.pending && this.pending.generation <= generation) this.pending = null;
    this.pendingClear = Math.max(this.pendingClear, generation);
    this.cancelTimer();
    this.pump();
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) this.clock.clear(this.timer);
    this.timer = undefined;
  }

  private pump(): void {
    if (this.inFlight) return;
    if (this.pendingClear > 0) {
      const throughGeneration = this.pendingClear;
      this.pendingClear = 0;
      this.dispatch({ kind: 'clear', throughGeneration });
      return;
    }
    if (this.closed || !this.pending) return;
    const now = this.clock.now();
    const wait = Math.max(0, PREVIEW_SCOPE_INTERVAL_MS - (now - this.lastPaintReportAt));
    if (wait > 0) {
      if (this.timer === undefined) this.timer = this.clock.set(() => { this.timer = undefined; this.pump(); }, wait);
      return;
    }
    this.cancelTimer();
    const stamp = this.pending;
    this.pending = null;
    this.lastPaintReportAt = now;
    this.dispatch({ kind: 'painted', stamp });
  }

  private dispatch(report: ScopePaintReport): void {
    this.inFlight = true;
    const settled = () => { this.inFlight = false; this.pump(); };
    try { void this.send(report).then(settled, settled); }
    catch { settled(); } // missing/closed IPC never breaks the paint loop
  }
}
