/**
 * Renderer-side intent barrier for the sender-bound timecode reservation.
 * Renderer remains authoritative for local edits. Never claim success from
 * the main IPC reply alone: the existing editor sync bridge must actually
 * adopt that exact main history entry and placement in this window.
 */
import { carriesAuthoredChange, type EditorController } from '../../shared/editor/controller';
import type { Project, Timeline } from '../../shared/types/project';
import { MAX_FRAME } from '../../shared/utils/safe-number';
import type { TimecodeSyncRequest, TimecodeSyncPrepared, TimecodeSyncFinalized, TimecodeSyncReceipt,
  TimecodeSyncErrorCode, TimecodeDocumentWitness } from '../../shared/editor/timecode-sync-ipc';

import { isTimecodeDocumentWitness, sameTimecodeDocumentWitness } from '../../shared/editor/timecode-sync-ipc';

export interface TimecodeIntentState {
  controller: EditorController;
  documentVerified: boolean;
  filePath: string | null;
  documentName: string;
  localDocumentRevision?: number;
  scopeTimelineId: string | null;
  selectedClipIds: ReadonlySet<string>;
  /** Staged authored or selection gesture; playhead-only movement is allowed. */
  gestureActive: boolean;
}

export type TimecodeSyncNoticeState =
  | { kind: 'idle' | 'preparing' | 'finalizing' | 'adopting' | 'cancelling' }
  | { kind: 'success'; changed: boolean; count: number; shiftedFrames: number }
  | { kind: 'error'; code: TimecodeSyncErrorCode | 'mirror-failed' | 'adoption-unconfirmed' };

export interface TimecodeIntentDependencies {
  read: () => TimecodeIntentState;
  subscribe: (listener: () => void) => () => void;
  flush: () => Promise<TimecodeDocumentWitness>;
  prepare: (request: TimecodeSyncRequest) => Promise<TimecodeSyncPrepared>;
  finalize: (ticket: string) => Promise<TimecodeSyncFinalized>;
  cancel: () => Promise<{ cancelled: boolean }>;
  notice: (state: TimecodeSyncNoticeState) => void;
  adoptionTimeoutMs?: number;
}

function scopeOf(project: Project, id: string | null): Timeline | undefined {
  if (id === null) return project.timeline;
  return Object.hasOwn(project.timelines ?? {}, id) ? project.timelines?.[id] : undefined;
}

function selectionEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every(id => b.has(id));
}

/** Right-clicked selected clip anchors the operation; do not send its linked halves as targets. */
export function timecodeSyncRequest(state: TimecodeIntentState, referenceClipId: string): TimecodeSyncRequest | null {
  if (!state.documentVerified || state.gestureActive || state.controller.getActiveTimelineId() !== state.scopeTimelineId
      || !state.selectedClipIds.has(referenceClipId)) return null;
  const timeline = scopeOf(state.controller.getProject(), state.scopeTimelineId);
  const reference = timeline?.clips.find(clip => clip.id === referenceClipId);
  if (!timeline || !reference || (reference.type !== 'video' && reference.type !== 'audio')) return null;
  const keyOf = (clip: typeof reference) => clip.linkGroupId ? 'group:' + clip.linkGroupId : 'clip:' + clip.id;
  const seen = new Set([keyOf(reference)]);
  const targetClipIds: string[] = [];
  for (const clip of timeline.clips) {
    if (!state.selectedClipIds.has(clip.id)) continue;
    const key = keyOf(clip);
    if (seen.has(key)) continue;
    seen.add(key);
    targetClipIds.push(clip.id);
  }
  return targetClipIds.length > 0 ? { scopeTimelineId: state.scopeTimelineId, referenceClipId, targetClipIds } : null;
}

function mainHistoryIds(controller: EditorController): Set<number> {
  return new Set(controller.getHistorySnapshot().flatMap(entry =>
    entry.kind === 'main' ? entry.mainEntryIds ?? [entry.mainEntryId] : []));
}

interface Intent {
  controller: EditorController;
  project: Project;
  filePath: string | null;
  documentName: string;
  localDocumentRevision?: number;
  scope: string | null;
  selection: ReadonlySet<string>;
  epoch: number;
  revision: number;
  unhistoryedWrites: number;
  priorMainIds: Set<number>;
  phase: 'preparing' | 'finalizing' | 'adopting';
  cancelled: 'stale' | 'cancelled' | null;
  receipt?: TimecodeSyncReceipt;
  expected?: Project;
  ticket?: string;
  prepareDispatched: boolean;
  finalizeDispatched: boolean;
  finalizeSettled: boolean;
  cancelPending?: Promise<unknown>;
}

function sameOwner(intent: Intent, state: TimecodeIntentState): boolean {
  return state.documentVerified && state.filePath === intent.filePath && state.documentName === intent.documentName
    && state.localDocumentRevision === intent.localDocumentRevision
    && state.controller === intent.controller && state.scopeTimelineId === intent.scope
    && state.controller.getActiveTimelineId() === intent.scope
    && state.controller.getHistoryEpoch() === intent.epoch
    && state.controller.getUnhistoryedWrites() === intent.unhistoryedWrites
    && !state.gestureActive && selectionEqual(state.selectedClipIds, intent.selection);
}

function sameIntent(intent: Intent, state: TimecodeIntentState): boolean {
  return sameOwner(intent, state) && state.controller.getHistoryRevision() === intent.revision
    && !carriesAuthoredChange(intent.project, state.controller.getProject());
}

/** Expected editorial state for adoption verification, never applied by renderer. */
function expectedProject(intent: Intent, receipt: TimecodeSyncReceipt): Project | null {
  const timeline = scopeOf(intent.project, intent.scope);
  if (!timeline || receipt.scopeTimelineId !== intent.scope || receipt.changed !== (receipt.moves.length > 0)) return null;
  const moves = new Map<string, number>();
  for (const move of receipt.moves) {
    const clip = timeline.clips.find(candidate => candidate.id === move.clipId);
    if (!clip || moves.has(move.clipId) || clip.startFrame !== move.fromFrame
        || !Number.isSafeInteger(move.toFrame) || move.toFrame < 0
        || move.toFrame + clip.durationFrames > MAX_FRAME || move.toFrame === move.fromFrame) return null;
    moves.set(move.clipId, move.toFrame);
  }
  const clips = timeline.clips.map(clip => moves.has(clip.id) ? { ...clip, startFrame: moves.get(clip.id)! } : clip);
  const next = { ...timeline, clips };
  return intent.scope === null
    ? { ...intent.project, timeline: next }
    : { ...intent.project, timelines: { ...intent.project.timelines, [intent.scope]: next } };
}

/** A new main history id plus expected full authored state, not merely matching clip positions. */
function adopted(intent: Intent, state: TimecodeIntentState, entryId?: number): boolean {
  if (!intent.expected || !sameOwner(intent, state)) return false;
  const live = state.controller.getProject();
  const ids = mainHistoryIds(state.controller);
  const expectedMainId = entryId === undefined
    ? [...ids].some(id => !intent.priorMainIds.has(id))
    : ids.has(entryId) && !intent.priorMainIds.has(entryId);
  // Main's command updates updatedAt; view-only marks and playhead are
  // excluded by carriesAuthoredChange. Every other authored field must match.
  return expectedMainId && !carriesAuthoredChange({ ...intent.expected, updatedAt: live.updatedAt }, live);
}

/** One transient action per renderer, cancellable without freezing the timeline. */
export function createTimecodeIntentRunner(deps: TimecodeIntentDependencies) {
  let active: Intent | null = null;

  function cancelIntent(job: Intent, reason: 'stale' | 'cancelled'): void {
    if (job.cancelled) return;
    job.cancelled = reason;
    deps.notice({ kind: 'cancelling' });
    // A cancellation never frees main's reservation before its readers
    // settle. It can race an already committed command; do not claim that
    // such a command was cancelled until the finalize outcome is known.
    if (job.prepareDispatched) {
      try { job.cancelPending = deps.cancel().catch(() => {}); }
      catch { job.cancelPending = Promise.resolve(); }
    }
  }

  function waitForAdoption(job: Intent, entryId: number): Promise<boolean> {
    return new Promise(resolve => {
      let off: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        off?.();
        if (timer !== undefined) clearTimeout(timer);
        resolve(ok);
      };
      const check = () => {
        if (job.cancelled || active !== job) finish(false);
        else if (adopted(job, deps.read(), entryId)) finish(true);
      };
      off = deps.subscribe(check);
      if (settled) { off(); return; }
      timer = setTimeout(() => finish(false), deps.adoptionTimeoutMs ?? 2500);
      check();
    });
  }

  async function start(referenceClipId: string): Promise<void> {
    if (active) return;
    const state = deps.read();
    if (!state.documentVerified) {
      deps.notice({ kind: 'error', code: 'mirror-failed' });
      return;
    }
    const request = timecodeSyncRequest(state, referenceClipId);
    if (!request) {
      deps.notice({ kind: 'error', code: 'no-targets' });
      return;
    }
    const controller = state.controller;
    const job: Intent = {
      controller, project: controller.getProject(), scope: state.scopeTimelineId,
      filePath: state.filePath, documentName: state.documentName, localDocumentRevision: state.localDocumentRevision,
      selection: new Set(state.selectedClipIds), epoch: controller.getHistoryEpoch(),
      revision: controller.getHistoryRevision(), unhistoryedWrites: controller.getUnhistoryedWrites(),
      priorMainIds: mainHistoryIds(controller), phase: 'preparing', cancelled: null,
      prepareDispatched: false, finalizeDispatched: false, finalizeSettled: false,
    };
    active = job;
    deps.notice({ kind: 'preparing' });

    // Remain armed until actual local adoption. A prepared result can arrive
    // after cancellation; no finalize will be sent then. During finalization
    // an arriving matching new main command is not mistaken for a local edit.
    const off = deps.subscribe(() => {
      if (active !== job || job.cancelled || sameIntent(job, deps.read())) return;
      if (job.phase !== 'preparing' && adopted(job, deps.read())) return;
      cancelIntent(job, 'stale');
    });
    let phase: 'flush' | 'ipc' = 'flush';
    const abortNotice = () => deps.notice({ kind: 'error',
      code: job.finalizeDispatched ? 'adoption-unconfirmed' : job.cancelled ?? 'stale' });
    try {
      const document = await deps.flush();
      if (job.cancelled || !sameIntent(job, deps.read())
          || !isTimecodeDocumentWitness(document) || document.filePath !== job.filePath) { abortNotice(); return; }
      phase = 'ipc';
      job.prepareDispatched = true;
      const prepared = await deps.prepare(request);
      if (prepared.success) job.ticket = prepared.ticket;
      if (job.cancelled || !sameIntent(job, deps.read())) { abortNotice(); return; }
      if (!prepared.success) { deps.notice({ kind: 'error', code: prepared.code }); return; }
      // Another window may have changed main after our first flush but
      // before prepare captured its baseline. Check the full authorized
      // authored snapshot, not just the clips' proposed start frames.
      if (!sameTimecodeDocumentWitness(document, prepared.document)
          || carriesAuthoredChange(job.project, prepared.baseline)) { abortNotice(); return; }

      job.receipt = prepared.receipt;
      const expected = expectedProject(job, prepared.receipt);
      if (!expected) { deps.notice({ kind: 'error', code: 'failed' }); return; }
      job.expected = expected;
      // Flush AGAIN before redeeming the ticket. This settles the renderer's
      // true latest mirror and its history registration after the long probe.
      phase = 'flush';
      const latestDocument = await deps.flush();
      if (job.cancelled || !sameIntent(job, deps.read())
          || !sameTimecodeDocumentWitness(document, latestDocument)) { abortNotice(); return; }
      phase = 'ipc';
      job.phase = 'finalizing';
      job.finalizeDispatched = true;
      deps.notice({ kind: 'finalizing' });
      const finalized = await deps.finalize(prepared.ticket);
      job.finalizeSettled = true;
      if (!finalized.success) {
        deps.notice({ kind: 'error', code: job.cancelled ?? finalized.code });
        return;
      }
      if (job.cancelled || JSON.stringify(finalized.receipt) !== JSON.stringify(prepared.receipt)) {
        abortNotice();
        return;
      }
      if (!finalized.receipt.changed) {
        if (finalized.mainEntryId !== null || !sameIntent(job, deps.read())) { abortNotice(); return; }
        deps.notice({ kind: 'success', changed: false, count: 0, shiftedFrames: 0 });
        return;
      }
      const entryId = finalized.mainEntryId;
      if (entryId === null || !Number.isSafeInteger(entryId) || entryId < 1) { abortNotice(); return; }
      job.phase = 'adopting';
      deps.notice({ kind: 'adopting' });
      if (await waitForAdoption(job, entryId) && !job.cancelled) {
        deps.notice({ kind: 'success', changed: true, count: finalized.receipt.moves.length,
          shiftedFrames: finalized.receipt.shiftedFrames });
      } else abortNotice();
    } catch {
      if (job.cancelled || job.finalizeDispatched) abortNotice();
      else deps.notice({ kind: 'error', code: phase === 'flush' ? 'mirror-failed' : 'failed' });
    } finally {
      off();
      // Do not admit another local request before an old cancellation has
      // actually reached main. Otherwise a delayed owner-only cancellation
      // could accidentally cancel the next same-window reservation.
      await job.cancelPending;
      // Release a ticket the renderer never finalized, including a cancel
      // that raced the prepare reply. Main rejects any non-owning cancel.
      if (job.ticket && !job.finalizeSettled) {
        try { await deps.cancel(); } catch { /* expiry releases it */ }
      }
      if (active === job) active = null;
    }
  }

  function cancel(): void {
    if (active) cancelIntent(active, 'cancelled');
  }

  return { start, cancel, running: () => active !== null };
}
