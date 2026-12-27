/**
 * Sender-bound two-stage source-timecode synchronization. The renderer asks
 * with clip ids and explicit scope, flushes/revalidates local intent, then
 * redeems an opaque, expiring ticket. Only finalize can publish one command.
 * This service never accepts an asset path or probe evidence from IPC.
 */
import { randomUUID } from 'crypto';
import { carriesAuthoredChange, type EditorController } from '../../shared/editor/controller';
import { ReplaceClipsCommand } from '../../shared/editor/commands';
import { planTimecodeSync, type TimecodeSyncPlan, type TimecodeSyncRequest } from '../../shared/editor/timecode-sync';
import type { MediaAsset, Project } from '../../shared/types/project';
import type {
  TimecodeSyncErrorCode, TimecodeSyncFinalized, TimecodeSyncPrepared, TimecodeSyncReceipt, TimecodeSyncWireFailure,
} from '../../shared/editor/timecode-sync-ipc';
import { probeSourceClockEvidence, verifySourceClockEvidence, type VerifiedSourceClock } from '../media/source-clock-probe';
import { getSessionForSender, type Session, type SessionWindow } from '../sessions';
import { hasSessionProjectPath, sessionDocumentEpochOf, sessionProjectPathOf } from '../session-project-path';
import { isTimecodeDocumentWitness, sameTimecodeDocumentWitness, type TimecodeDocumentWitness } from '../../shared/editor/timecode-sync-ipc';

const MAX_TARGETS = 32;
const MAX_LINKED_MEMBERS = 256;
const MAX_ASSETS = 16;
const PROBE_CONCURRENCY = 2;
const PREPARE_TIMEOUT_MS = 45000;
const TICKET_TIMEOUT_MS = 15000;
const FINALIZE_TIMEOUT_MS = 10000;

function failure(code: TimecodeSyncErrorCode): TimecodeSyncWireFailure {
  return { success: false, code };
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.includes('\0');
}

/** Only the three documented fields cross this capability boundary. */
function parseRequest(value: unknown): TimecodeSyncRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length !== 3 || !keys.includes('scopeTimelineId') || !keys.includes('referenceClipId')
      || !keys.includes('targetClipIds') || !(input.scopeTimelineId === null || identifier(input.scopeTimelineId))
      || !identifier(input.referenceClipId) || !Array.isArray(input.targetClipIds)
      || input.targetClipIds.length === 0 || input.targetClipIds.length > MAX_TARGETS
      || !input.targetClipIds.every(identifier)) return null;
  return {
    scopeTimelineId: input.scopeTimelineId,
    referenceClipId: input.referenceClipId,
    targetClipIds: [...input.targetClipIds],
  };
}

function sourceAssets(project: Project, request: TimecodeSyncRequest): MediaAsset[] | TimecodeSyncWireFailure {
  const scope = request.scopeTimelineId;
  const timeline = scope === null ? project.timeline
    : Object.hasOwn(project.timelines ?? {}, scope) ? project.timelines?.[scope] : undefined;
  if (!timeline) return failure('invalid-scope');
  const clips = new Map(timeline.clips.map(clip => [clip.id, clip]));
  if (clips.size !== timeline.clips.length) return failure('invalid-project');
  const keyOf = (clip: typeof timeline.clips[number]) => clip.linkGroupId ? 'group:' + clip.linkGroupId : 'clip:' + clip.id;
  const reference = clips.get(request.referenceClipId);
  if (!reference) return failure('clip-not-found');
  const refKey = keyOf(reference);
  const units = new Set([refKey]);
  for (const id of request.targetClipIds) {
    const clip = clips.get(id);
    if (!clip) return failure('clip-not-found');
    const key = keyOf(clip);
    if (key === refKey) return failure('linked-reference');
    units.add(key);
  }
  const members = timeline.clips.filter(clip => units.has(keyOf(clip)));
  if (members.length > MAX_LINKED_MEMBERS) return failure('invalid-request');
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  if (media.size !== project.media.length) return failure('invalid-project');
  const assets = new Map<string, MediaAsset>();
  for (const member of members) {
    if (member.type !== 'video' && member.type !== 'audio') continue;
    const asset = media.get(member.assetId);
    // The only actual verified reader in this slice covers video sources
    // with ordinary continuous tmcd. Do not synthesize duration-only
    // evidence from imported metadata for a separate non-tmcd partner.
    if (!asset || asset.type !== 'video') return failure('unverified-source');
    assets.set(asset.id, asset);
    if (assets.size > MAX_ASSETS) return failure('invalid-request');
  }
  return assets.size > 0 ? [...assets.values()] : failure('missing-clock');
}

function receiptOf(plan: TimecodeSyncPlan): TimecodeSyncReceipt {
  return {
    scopeTimelineId: plan.scopeTimelineId, changed: plan.changed,
    shiftedFrames: plan.shiftedFrames, moves: plan.moves.map(move => ({ ...move })),
  };
}

interface Job {
  sender: SessionWindow;
  session: Session;
  controller: EditorController;
  project: Project;
  request: TimecodeSyncRequest;
  authority: string;
  document: TimecodeDocumentWitness;
  historyEpoch: number;
  historyRevision: number;
  unhistoryedWrites: number;
  ticket: string;
  phase: 'probing' | 'prepared' | 'finalizing';
  abort: AbortController;
  cancelCode: TimecodeSyncErrorCode | null;
  timer: ReturnType<typeof setTimeout> | null;
  evidence: Map<string, VerifiedSourceClock>;
}

interface TimecodeSyncDependencies {
  /**
   * Current renderer registration identity and monotonic authored-mirror
   * write revision from the editor-sync ledger. Null for unknown/retired
   * windows. View-only snapshots do not change this stamp.
   */
  readAuthority: (session: Session, sender: SessionWindow) => string | null;
  readPathReceipt?: (session: Session) => number;
  probe?: typeof probeSourceClockEvidence;
  verify?: typeof verifySourceClockEvidence;
}

/** One bounded reservation per app; cancellation does not free a running subprocess slot early. */
export function createTimecodeSyncService(deps: TimecodeSyncDependencies) {
  const probe = deps.probe ?? probeSourceClockEvidence;
  const verify = deps.verify ?? verifySourceClockEvidence;
  let active: Job | null = null;

  function release(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (active === job) active = null;
  }

  function abandon(job: Job, code: TimecodeSyncErrorCode): void {
    job.cancelCode ??= code;
    job.abort.abort();
    // The prepared phase owns no subprocess. While probing or finalizing,
    // retain admission until all outstanding operations actually settle.
    if (job.phase === 'prepared') release(job);
  }

  function armTimeout(job: Job, duration: number): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => abandon(job, 'cancelled'), duration);
    job.timer.unref();
  }

  function owner(sender: SessionWindow): Session | null {
    const session = getSessionForSender(sender);
    return session && session.windows.get(sender.id) === sender && !sender.isDestroyed() ? session : null;
  }

  function readDocument(session: Session): TimecodeDocumentWitness | null {
    if (!hasSessionProjectPath(session)) return null;
    const witness: TimecodeDocumentWitness = {
      filePath: sessionProjectPathOf(session), documentEpoch: sessionDocumentEpochOf(session),
      ...(deps.readPathReceipt ? { pathReceipt: deps.readPathReceipt(session) } : {}),
    };
    return isTimecodeDocumentWitness(witness) ? witness : null;
  }

  function current(job: Job): boolean {
    const controller = job.controller;
    return active === job && job.session.controller === controller && !job.abort.signal.aborted && owner(job.sender) === job.session
      && deps.readAuthority(job.session, job.sender) === job.authority
      && sameTimecodeDocumentWitness(readDocument(job.session), job.document)
      && controller.getHistoryEpoch() === job.historyEpoch
      && controller.getHistoryRevision() === job.historyRevision
      && controller.getUnhistoryedWrites() === job.unhistoryedWrites
      && !carriesAuthoredChange(job.project, controller.getProject());
  }

  function stale(job: Job): TimecodeSyncWireFailure {
    return failure(job.cancelCode ?? 'stale');
  }

  async function prepare(sender: SessionWindow, payload: unknown): Promise<TimecodeSyncPrepared> {
    const session = owner(sender);
    if (!session) return failure('no-session');
    const request = parseRequest(payload);
    if (!request) return failure('invalid-request');
    if (active) return failure('busy');
    const authority = deps.readAuthority(session, sender);
    const document = readDocument(session);
    if (authority === null || !document) return failure('stale');
    const controller = session.controller;
    const project = controller.getProject();
    const assets = sourceAssets(project, request);
    if (!Array.isArray(assets)) return assets;
    const job: Job = {
      sender, session, controller, project, request, authority,
      document, historyEpoch: controller.getHistoryEpoch(),
      historyRevision: controller.getHistoryRevision(), unhistoryedWrites: controller.getUnhistoryedWrites(),
      ticket: randomUUID(), phase: 'probing',
      abort: new AbortController(), cancelCode: null, timer: null, evidence: new Map(),
    };
    active = job;
    armTimeout(job, PREPARE_TIMEOUT_MS);
    try {
      for (let i = 0; i < assets.length; i += PROBE_CONCURRENCY) {
        if (!current(job)) return stale(job);
        const chunk = assets.slice(i, i + PROBE_CONCURRENCY);
        // allSettled is deliberate: if one source fails/cancels, wait for
        // BOTH physical probes before releasing this reservation.
        const results = await Promise.allSettled(chunk.map(asset => probe(asset, job.abort.signal)));
        if (!current(job)) return stale(job);
        for (let j = 0; j < chunk.length; j++) {
          const value = results[j];
          if (value.status !== 'fulfilled' || !value.value) return failure('unverified-source');
          job.evidence.set(chunk[j].id, value.value);
        }
      }
      if (!current(job)) return stale(job);
      const plan = planTimecodeSync(controller.getProject(), request, job.evidence);
      if (!plan.ok) return failure(plan.code);
      job.phase = 'prepared';
      armTimeout(job, TICKET_TIMEOUT_MS);
      return { success: true, ticket: job.ticket, baseline: job.project, document: job.document, receipt: receiptOf(plan) };
    } catch {
      return job.abort.signal.aborted ? stale(job) : failure('failed');
    } finally {
      if (job.phase !== 'prepared') release(job);
    }
  }

  async function finalize(sender: SessionWindow, ticket: unknown): Promise<TimecodeSyncFinalized> {
    const job = active;
    if (!job || job.sender !== sender || job.phase !== 'prepared' || typeof ticket !== 'string'
        || ticket !== job.ticket || owner(sender) !== job.session) return failure('stale');
    job.phase = 'finalizing';
    armTimeout(job, FINALIZE_TIMEOUT_MS);
    try {
      if (!current(job)) return stale(job);
      const controller = job.controller;
      const live = new Map(controller.getProject().media.map(asset => [asset.id, asset]));
      const entries = [...job.evidence];
      for (let i = 0; i < entries.length; i += PROBE_CONCURRENCY) {
        if (!current(job)) return stale(job);
        const results = await Promise.allSettled(entries.slice(i, i + PROBE_CONCURRENCY).map(([id, evidence]) => {
          const asset = live.get(id);
          return asset ? verify(asset, evidence, job.abort.signal) : Promise.resolve(false);
        }));
        if (!current(job)) return stale(job);
        if (results.some(result => result.status !== 'fulfilled' || !result.value)) return failure('stale');
      }
      // Last await is above. Re-read current authored-equal project (cursor
      // and review marks may have moved); replan against it. No await between
      // this check, plan, final guard and the single scoped command.
      if (!current(job)) return stale(job);
      const plan = planTimecodeSync(controller.getProject(), job.request, job.evidence);
      if (!plan.ok) return failure(plan.code);
      if (!current(job)) return stale(job);
      if (!plan.changed) return { success: true, receipt: receiptOf(plan), mainEntryId: null };
      const revision = controller.getHistoryRevision();
      controller.execute(new ReplaceClipsCommand(plan.clips, 'Synchronize', plan.scopeTimelineId));
      const mainEntryId = controller.getUndoEntryId();
      if (mainEntryId === null || controller.getHistoryRevision() !== revision + 1) return failure('failed');
      return { success: true, receipt: receiptOf(plan), mainEntryId };
    } catch {
      return job.abort.signal.aborted ? stale(job) : failure('failed');
    } finally {
      release(job);
    }
  }

  /** Cancellation can affect only this same actual window's reservation. */
  function cancel(sender: SessionWindow): { cancelled: boolean } {
    const job = active;
    if (!job || job.sender !== sender) return { cancelled: false };
    abandon(job, 'cancelled');
    return { cancelled: true };
  }

  return { prepare, finalize, cancel };
}
