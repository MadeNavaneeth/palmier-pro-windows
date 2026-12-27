import { describe, expect, it, beforeEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createTimecodeSyncService } from './timecode-sync';
import { createSession, addWindow, resetSessions, removeWindow, type SessionWindow } from '../sessions';
import { markSessionDocumentSwitch, recordSessionProjectPath, sessionPathRevisionOf, sessionDocumentEpochOf } from '../session-project-path';
import { createEmptyProject, type Project, type Clip, type MediaAsset } from '../../shared/types/project';
import { sourceClockFromFrameCount } from '../../shared/media/source-clock';
import type { VerifiedSourceClock } from '../media/source-clock-probe';

const execFileAsync = promisify(execFile);
const request = { scopeTimelineId: null, referenceClipId: 'r', targetClipIds: ['t'] } as const;
const fps25 = { numerator: 25, denominator: 1 };
let senderId = 0;

function media(id: string, changes: Partial<MediaAsset> = {}): MediaAsset {
  return { id, type: 'video', path: '/synthetic/' + id + '.mov', filename: id + '.mov',
    duration: 5000, addedAt: '', fileSize: 1, ...changes };
}
function clip(id: string, trackId: string, startFrame: number, changes: Partial<Clip> = {}): Clip {
  return { id, assetId: id, type: 'video', trackId, startFrame, durationFrames: 20,
    inPoint: 0, outPoint: 20, x: 0, y: 0, width: 640, height: 480,
    rotation: 0, scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0,
    volume: 1, muted: false, ...changes };
}
function project(): Project {
  const p = createEmptyProject();
  p.settings.fps = 25;
  p.timeline.tracks.push(
    { id: 'v2', type: 'video', name: 'Video 2', locked: false, visible: true, order: 2 },
    { id: 'a2', type: 'audio', name: 'Audio 2', locked: false, visible: true, order: -1 },
  );
  p.timeline.clips = [clip('r', 'v1', 100), clip('t', 'v2', 200)];
  p.media = [media('r'), media('t')];
  return p;
}
function evidence(asset: Pick<MediaAsset, 'path' | 'type'>): VerifiedSourceClock {
  const span = { ticks: 5000, timeBase: { numerator: 1, denominator: 25 } };
  return { clock: sourceClockFromFrameCount(asset.path.includes('/r.mov') ? 1000 : 1250, fps25, false)!,
    duration: span, timecodeDuration: span, videoDuration: span, audioDuration: span,
    fileIdentity: { path: asset.path, dev: 1, ino: 2, size: 3, ctimeMs: 4, mtimeMs: 5 } };
}
function windowWith(p = project()) {
  const session = createSession();
  session.controller.loadProject(p);
  recordSessionProjectPath(session, null);
  const sender: SessionWindow = { id: ++senderId, isDestroyed: () => false, send: () => {} };
  addWindow(session.id, sender);
  return { session, sender };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => resetSessions());

describe('sender-bound timecode prepare/finalize', () => {
  it('refuses an unverified session document rather than treating it as known untitled', async () => {
    const session = createSession();
    session.controller.loadProject(project());
    const sender = { id: ++senderId, isDestroyed: () => false, send: () => {} };
    addWindow(session.id, sender);
    let reads = 0;
    const service = createTimecodeSyncService({ readAuthority: () => 'stable', probe: async a => {
      reads++; return evidence(a);
    } });
    expect(await service.prepare(sender, request)).toEqual({ success: false, code: 'stale' });
    expect(reads).toBe(0);
  });

  it('rejects unregistered senders, arbitrary paths, invalid scope and unverified separate audio before probing', async () => {
    const { session, sender } = windowWith();
    let reads = 0;
    const service = createTimecodeSyncService({ readAuthority: () => 'stable', probe: async a => {
      reads++; return evidence(a);
    } });
    const unknown = { id: 999, isDestroyed: () => false, send: () => {} };
    expect(await service.prepare(unknown, request)).toEqual({ success: false, code: 'no-session' });
    expect(await service.prepare(sender, { ...request, filePath: '/unapproved.mov' }))
      .toEqual({ success: false, code: 'invalid-request' });
    expect(await service.prepare(sender, { ...request, scopeTimelineId: 'missing' }))
      .toEqual({ success: false, code: 'invalid-scope' });
    const p = project();
    p.timeline.clips[1].linkGroupId = 'g';
    p.timeline.clips.push(clip('external', 'a2', 200, { type: 'audio', linkGroupId: 'g' }));
    p.media.push(media('external', { type: 'audio' }));
    session.controller.loadProject(p);
    expect(await service.prepare(sender, request)).toEqual({ success: false, code: 'unverified-source' });
    expect(reads).toBe(0);
  });

  it('probes once per distinct authorized asset including hidden linked partners, then one real command only for the owner', async () => {
    const p = project();
    p.timeline.clips[0].linkGroupId = 'r-group';
    p.timeline.clips[1].linkGroupId = 't-group';
    p.timeline.clips.push(
      clip('ra', 'a1', 90, { assetId: 'r', type: 'audio', linkGroupId: 'r-group' }),
      clip('ta', 'a2', 190, { assetId: 't', type: 'audio', linkGroupId: 't-group' }),
    );
    const { sender, session } = windowWith(p);
    const other = windowWith();
    const reads: string[] = [], verified: string[] = [];
    const service = createTimecodeSyncService({
      readAuthority: () => 'stable',
      probe: async a => { reads.push(a.path); return evidence(a); },
      verify: async a => { verified.push(a.path); return true; },
    });
    const original = session.controller.getProject();
    const prepared = await service.prepare(sender, request);
    expect(prepared.success).toBe(true);
    if (!prepared.success) throw new Error(prepared.code);
    expect(session.controller.getProject()).toBe(original);
    expect(session.controller.canUndo()).toBe(false);
    expect(reads.sort()).toEqual(['/synthetic/r.mov', '/synthetic/t.mov']);
    expect(await service.finalize(other.sender, prepared.ticket)).toEqual({ success: false, code: 'stale' });
    expect(service.cancel(other.sender)).toEqual({ cancelled: false });
    expect(await service.finalize(sender, 'not-the-ticket')).toEqual({ success: false, code: 'stale' });
    const finalized = await service.finalize(sender, prepared.ticket);
    expect(finalized.success).toBe(true);
    if (!finalized.success) throw new Error(finalized.code);
    expect(finalized.mainEntryId).toBe(session.controller.getUndoEntryId());
    expect(session.controller.getHistorySnapshot()).toHaveLength(1);
    expect(verified.sort()).toEqual(reads.sort());
    expect(session.controller.getClips().find(c => c.id === 't')!.startFrame).toBe(350);
    expect(session.controller.getClips().find(c => c.id === 'ta')!.startFrame).toBe(340);
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getProject().timeline.clips).toEqual(original.timeline.clips);
    expect(session.controller.redo()).toBe(true);
    expect(await service.finalize(sender, prepared.ticket)).toEqual({ success: false, code: 'stale' });
  });

  it('operates only on explicit nested scope and allows cursor/marks drift without clobbering it', async () => {
    const p = project();
    p.timelines = { child: { ...p.timeline, clips: [clip('r', 'v1', 500), clip('t', 'v2', 600)] } };
    const { sender, session } = windowWith(p);
    const service = createTimecodeSyncService({ readAuthority: () => 'stable',
      probe: async a => evidence(a), verify: async () => true });
    const prepared = await service.prepare(sender, { ...request, scopeTimelineId: 'child' });
    if (!prepared.success) throw new Error(prepared.code);
    session.controller.setPlayhead(80);
    session.controller.setMarkedRange(20, 60);
    const root = session.controller.getProject().timeline;
    expect((await service.finalize(sender, prepared.ticket)).success).toBe(true);
    expect(session.controller.getProject().timeline).toBe(root);
    expect(session.controller.getProject().timeline.playheadFrame).toBe(80);
    expect(session.controller.getProject().timelines!.child.clips.find(c => c.id === 't')!.startFrame).toBe(750);
  });

  it('does not manufacture history for an already aligned plan', async () => {
    const p = project();
    p.timeline.clips[1].startFrame = 100;
    const { sender, session } = windowWith(p);
    const service = createTimecodeSyncService({
      readAuthority: () => 'stable',
      probe: async a => ({ ...evidence(a), clock: sourceClockFromFrameCount(1000, fps25, false)! }),
      verify: async () => true,
    });
    const prepared = await service.prepare(sender, request);
    if (!prepared.success) throw new Error(prepared.code);
    expect(prepared.receipt.changed).toBe(false);
    const finalized = await service.finalize(sender, prepared.ticket);
    expect(finalized).toEqual({ success: true, receipt: prepared.receipt, mainEntryId: null });
    expect(session.controller.canUndo()).toBe(false);
  });

  it('refuses authority or document identity change even when project values are equal', async () => {
    const { sender, session } = windowWith();
    let authority = 'first';
    const service = createTimecodeSyncService({ readAuthority: () => authority,
      probe: async a => evidence(a), verify: async () => true });
    const prepared = await service.prepare(sender, request);
    if (!prepared.success) throw new Error(prepared.code);
    authority = 'changed-and-restored-content';
    expect(await service.finalize(sender, prepared.ticket)).toEqual({ success: false, code: 'stale' });
    expect(session.controller.canUndo()).toBe(false);
    const second = await service.prepare(sender, request);
    if (!second.success) throw new Error(second.code);
    markSessionDocumentSwitch(session, null);
    expect(await service.finalize(sender, second.ticket)).toEqual({ success: false, code: 'stale' });
    // Receipt-only A→B→A (same final path and document epoch) also expires
    // the *actual* sender-bound prepared job. No synthetic path authority.
    const third = await service.prepare(sender, request);
    if (!third.success) throw new Error(third.code);
    const epoch = sessionDocumentEpochOf(session), receipt = sessionPathRevisionOf(session);
    expect(third.document).toEqual({ filePath:null, documentEpoch:epoch, pathReceipt:receipt });
    recordSessionProjectPath(session, '/synthetic/rebound.vproj');
    recordSessionProjectPath(session, null);
    expect(sessionDocumentEpochOf(session)).toBe(epoch);
    expect(sessionPathRevisionOf(session)).toBe(receipt + 2);
    expect(await service.finalize(sender, third.ticket)).toEqual({ success: false, code: 'stale' });
    expect(session.controller.canUndo()).toBe(false);
  });

  it('waits for all running probes to settle after cancel before another sender can enter', async () => {
    const { sender, session } = windowWith();
    const other = windowWith();
    const a = deferred<VerifiedSourceClock>(), b = deferred<VerifiedSourceClock>();
    const running: AbortSignal[] = [];
    const service = createTimecodeSyncService({ readAuthority: () => 'stable',
      probe: async (_asset, signal) => {
        if (signal) running.push(signal);
        return running.length === 1 ? a.promise : b.promise;
      }, verify: async () => true });
    const pending = service.prepare(sender, request);
    expect(running).toHaveLength(2);
    expect(service.cancel(sender)).toEqual({ cancelled: true });
    expect(running.every(signal => signal.aborted)).toBe(true);
    a.resolve(evidence(media('r')));
    await Promise.resolve();
    expect(await service.prepare(other.sender, request)).toEqual({ success: false, code: 'busy' });
    b.resolve(evidence(media('t')));
    expect(await pending).toEqual({ success: false, code: 'cancelled' });
    expect(session.controller.canUndo()).toBe(false);
  });

  it('rechecks the actual sender and final file identities, then rechecks main authored state after the last await', async () => {
    const { sender, session } = windowWith();
    const verifyGate = deferred<boolean>();
    let verified = 0;
    const service = createTimecodeSyncService({ readAuthority: () => 'stable',
      probe: async a => evidence(a), verify: async () => { verified++; return verifyGate.promise; } });
    const prepared = await service.prepare(sender, request);
    if (!prepared.success) throw new Error(prepared.code);
    const pending = service.finalize(sender, prepared.ticket);
    expect(verified).toBe(2);
    session.controller.moveClip('t', 300);
    verifyGate.resolve(true);
    expect(await pending).toEqual({ success: false, code: 'stale' });
    expect(session.controller.getClips().find(c => c.id === 't')!.startFrame).toBe(300);
    expect(session.controller.getHistorySnapshot()).toHaveLength(1);
    const replaced = createTimecodeSyncService({ readAuthority: () => 'stable',
      probe: async a => evidence(a), verify: async a => !a.path.includes('/t.mov') });
    const next = await replaced.prepare(sender, request);
    if (!next.success) throw new Error(next.code);
    expect(await replaced.finalize(sender, next.ticket)).toEqual({ success: false, code: 'stale' });
    const third = await replaced.prepare(sender, request);
    if (!third.success) throw new Error(third.code);
    removeWindow(sender.id);
    expect(await replaced.finalize(sender, third.ticket)).toEqual({ success: false, code: 'stale' });
    replaced.cancel(sender); // release retired prepared reservation
  });
});

describe('real verified timecode service', () => {
  it('reads two actual modern tmcd files, refuses a replaced source and commits a fresh plan', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-tc-session-'));
    try {
      const p = project();
      for (const [i, asset] of p.media.entries()) {
        asset.path = path.join(dir, asset.id + ' & source.mov');
        asset.duration = 3;
        await execFileAsync('ffmpeg', [
          '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=64x64:r=25',
          '-frames:v', '3', '-c:v', 'mpeg4', '-timecode', i === 0 ? '00:00:00:00' : '00:00:01:00',
          '-f', 'mov', asset.path,
        ], { timeout: 10000, windowsHide: true });
      }
      p.timeline.clips = p.timeline.clips.map(c => ({ ...c, durationFrames: 3, outPoint: 3 }));
      const { sender, session } = windowWith(p);
      const service = createTimecodeSyncService({ readAuthority: () => 'stable' });
      const first = await service.prepare(sender, request);
      if (!first.success) throw new Error(first.code);
      await fs.appendFile(p.media[1].path, Buffer.from([0]));
      expect(await service.finalize(sender, first.ticket)).toEqual({ success: false, code: 'stale' });
      expect(session.controller.canUndo()).toBe(false);
      // Restore valid actual media and probe again, without reusing evidence.
      await execFileAsync('ffmpeg', [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=64x64:r=25',
        '-frames:v', '3', '-c:v', 'mpeg4', '-timecode', '00:00:01:00', '-f', 'mov', p.media[1].path,
      ], { timeout: 10000, windowsHide: true });
      const second = await service.prepare(sender, request);
      if (!second.success) throw new Error(second.code);
      expect((await service.finalize(sender, second.ticket)).success).toBe(true);
      expect(session.controller.getClips().find(c => c.id === 't')!.startFrame).toBe(125);
      expect(session.controller.getHistorySnapshot()).toHaveLength(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});
