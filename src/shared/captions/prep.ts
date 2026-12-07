/**
 * Caption preparation coordination (upstream PR #372 slice).
 *
 * Caption prep is the long path from "transcribe this asset" to "place the
 * planned cues": engine resolution, transcription (seconds to minutes), cue
 * planning, then placement. The inputs are snapshotted once (asset, words,
 * narrowed plan options, and the project revision they were taken at), and the
 * result may only be committed while two things still hold:
 *
 *   1. this request is still the newest one for its consumer (a later request
 *      invalidates it), and
 *   2. the project revision has not moved since the snapshot was taken.
 *
 * That is the stale-overwrite rule: a transcription that finishes after the
 * user has edited the timeline (or after a newer request was started) is
 * discarded instead of being placed over newer state.
 *
 * Why a queue and not a worker: the codebase precedent is the generation-token
 * gate the preview compositor uses plus the AbortController registries used by
 * local whisper, downloads and generation. There is no worker_threads
 * precedent anywhere in main, the expensive phase (transcription) already runs
 * off the main thread in a child process or over the network, and planning is
 * a fast pure pass, so a worker would only add serialization cost and a second
 * copy of the project. The cooperative part is therefore the cancellable
 * latest-wins pipeline itself: every await point can be aborted, and nothing
 * is committed without revalidating the token and the revision.
 */

import type { CaptionCue } from './planner';

export interface CaptionPrepRequest {
  /**
   * Project revision (`Project.updatedAt`) captured with the immutable
   * snapshot the prep runs from. Omit when the host has no authoritative
   * revision to compare against (the main-process IPC queue only arbitrates
   * supersession; the renderer revalidates before it places).
   */
  revision?: string;
}

export interface CaptionPrepDeps {
  /**
   * Reads the live project revision at commit time. Omit when the host cannot
   * observe it; commit then only checks cancellation and supersession.
   */
  currentRevision?: () => string;
}

export type CaptionPrepStatus = 'current' | 'stale' | 'cancelled';

export interface CaptionPrepResult {
  status: CaptionPrepStatus;
  /** Planned cues. Empty when nothing needed to be planned. */
  cues: CaptionCue[];
}

/**
 * One in-flight preparation. Cancellation is sticky: once cancelled, commit
 * never returns a committable result, even if planning already produced cues.
 */
export class CaptionPrepHandle {
  private cancelledFlag = false;
  private readonly cancelListeners = new Set<() => void>();

  constructor(
    readonly token: number,
    readonly revision: string | undefined,
    private readonly deps: CaptionPrepDeps,
  ) {}

  get cancelled(): boolean {
    return this.cancelledFlag;
  }

  /**
   * Register an abort hook (an AbortController, a child-process signal).
   * Fires immediately when the handle is already cancelled, so a late
   * registration cannot leak work. Returns an unsubscribe function.
   */
  onCancel(listener: () => void): () => void {
    if (this.cancelledFlag) {
      listener();
      return () => {};
    }
    this.cancelListeners.add(listener);
    return () => { this.cancelListeners.delete(listener); };
  }

  cancel(): void {
    if (this.cancelledFlag) return;
    this.cancelledFlag = true;
    const listeners = [...this.cancelListeners];
    this.cancelListeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* one abort hook must not block the rest */ }
    }
  }

  /**
   * Plan the cues and decide whether they may be committed.
   *
   * `compute` is where planning happens; it is skipped entirely when the
   * request is already cancelled or the revision already moved, and its
   * result is discarded if either happens while it runs. The revision is
   * checked on both sides of `compute` so a result planned from a snapshot
   * that is stale by the time it finishes never escapes as 'current'.
   */
  commit(compute: () => CaptionCue[]): CaptionPrepResult {
    if (this.cancelledFlag) return { status: 'cancelled', cues: [] };
    if (this.isStale()) return { status: 'stale', cues: [] };
    const cues = compute();
    if (this.cancelledFlag) return { status: 'cancelled', cues: [] };
    if (this.isStale()) return { status: 'stale', cues };
    return { status: 'current', cues };
  }

  private isStale(): boolean {
    return this.revision !== undefined
      && this.deps.currentRevision !== undefined
      && this.deps.currentRevision() !== this.revision;
  }
}

/**
 * Latest-wins registry: beginning a request cancels the previous one, so its
 * abort hooks fire and its late result can never be committed.
 */
export class CaptionPrepQueue {
  private generation = 0;
  private latest: CaptionPrepHandle | null = null;

  constructor(private readonly deps: CaptionPrepDeps = {}) {}

  begin(request: CaptionPrepRequest = {}): CaptionPrepHandle {
    this.latest?.cancel();
    const handle = new CaptionPrepHandle(++this.generation, request.revision, this.deps);
    this.latest = handle;
    return handle;
  }

  /** The newest handle, or null before the first request. */
  current(): CaptionPrepHandle | null {
    return this.latest;
  }

  /** True while `handle` is still the newest request. */
  isCurrent(handle: CaptionPrepHandle): boolean {
    return this.latest === handle;
  }

  /** Cancel the newest request (a Cancel button). False when none was live. */
  cancel(): boolean {
    if (!this.latest || this.latest.cancelled) return false;
    this.latest.cancel();
    return true;
  }
}
