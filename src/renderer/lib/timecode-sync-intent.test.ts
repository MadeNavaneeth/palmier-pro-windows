import { describe, expect, it } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject, type Clip, type Project } from '../../shared/types/project';
import type { TimecodeSyncPrepared, TimecodeSyncFinalized, TimecodeSyncReceipt, TimecodeDocumentWitness } from '../../shared/editor/timecode-sync-ipc';
import { createTimecodeIntentRunner, timecodeSyncRequest, type TimecodeIntentState,
  type TimecodeSyncNoticeState } from './timecode-sync-intent';

function clip(id: string, trackId: string, startFrame: number, changes: Partial<Clip> = {}): Clip {
  return { id, assetId: id, trackId, startFrame, type: 'video', durationFrames: 20,
    inPoint: 0, outPoint: 20, x: 0, y: 0, width: 640, height: 480, rotation: 0,
    scaleX: 1, scaleY: 1, opacity: 1, anchorX: 0, anchorY: 0, volume: 1, muted: false, ...changes };
}
function project(): Project {
  const p = createEmptyProject();
  p.timeline.tracks.push({ id: 'v2', type: 'video', name: 'V2', visible: true, locked: false, order: 2 },
    { id: 'a2', type: 'audio', name: 'A2', visible: true, locked: false, order: -1 });
  p.timeline.clips = [clip('r', 'v1', 100, { linkGroupId: 'ref' }),
    clip('t', 'v2', 200, { linkGroupId: 'target' }),
    clip('ra', 'a1', 90, { type: 'audio', assetId: 'r', linkGroupId: 'ref' }),
    clip('ta', 'a2', 190, { type: 'audio', assetId: 't', linkGroupId: 'target' })];
  return p;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function harness(changed = true, failFlush = false, cancelGate?: Promise<{ cancelled: boolean }>,
  flushGate?: Promise<void>) {
  const controller = new EditorController(project());
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  controller.subscribe(notify);
  const state: TimecodeIntentState = { controller, scopeTimelineId: null,
    documentVerified: true, filePath: null, documentName: controller.getProject().name,
    selectedClipIds: new Set(['r', 'ra', 't', 'ta']), gestureActive: false };
  const prepared = deferred<TimecodeSyncPrepared>(), finalized = deferred<TimecodeSyncFinalized>();
  const notices: TimecodeSyncNoticeState[] = [];
  const calls: Array<string | unknown> = [];
  const receipt: TimecodeSyncReceipt = {
    scopeTimelineId: null, changed, shiftedFrames: 0,
    moves: changed ? [{ clipId: 't', fromFrame: 200, toFrame: 350 },
      { clipId: 'ta', fromFrame: 190, toFrame: 340 }] : [],
  };
  const baseline = controller.getProject();
  const initialDocument: TimecodeDocumentWitness = { filePath: null, documentEpoch: 0, pathReceipt: 1 };
  let liveDocument = initialDocument;
  const runner = createTimecodeIntentRunner({
    read: () => state,
    subscribe: callback => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    flush: async () => { calls.push('flush'); if (failFlush) throw new Error('main refused'); await flushGate; return liveDocument; },
    prepare: req => { calls.push({ prepare: req }); return prepared.promise; },
    finalize: ticket => { calls.push({ finalize: ticket }); return finalized.promise; },
    cancel: async () => { calls.push('cancel'); return cancelGate ?? { cancelled: true }; },
    notice: value => notices.push(value),
    adoptionTimeoutMs: 30,
  });
  const prepare = (p = baseline, document = initialDocument) => prepared.resolve({ success: true, ticket: 'ticket', baseline: p, document, receipt });
  const finalize = (mainEntryId: number | null = 7) => finalized.resolve({ success: true, mainEntryId, receipt });
  const adopt = (mainEntryId = 7) => {
    const current = controller.getProject();
    const byId = new Map(receipt.moves.map(move => [move.clipId, move.toFrame]));
    const next = { ...current, updatedAt: new Date().toISOString(), timeline: {
      ...current.timeline, clips: current.timeline.clips.map(c => byId.has(c.id) ? { ...c, startFrame: byId.get(c.id)! } : c),
    } };
    controller.adoptProject(next, 'Synchronize', { origin: 'main', mainEntryId });
  };
  return { state, controller, calls, notices, runner, prepared, finalized, prepare, finalize, adopt, baseline, notify, initialDocument, setDocument: (value: TimecodeDocumentWitness) => { liveDocument = value; } };
}

describe('timecode source sync local intent', () => {
  it('rejects a missing path receipt even if the path and document epoch look valid', async () => {
    const h = harness();
    h.setDocument({filePath:null,documentEpoch:0} as TimecodeDocumentWitness);
    await h.runner.start('r');
    expect(h.calls).toEqual(['flush']);
    expect(h.notices.at(-1)).toEqual({kind:'error',code:'stale'});
  });
  it('uses the clicked selected reference, excluding all its linked halves and deduping target units', () => {
    const h = harness();
    expect(timecodeSyncRequest(h.state, 'ra')).toEqual({ scopeTimelineId: null,
      referenceClipId: 'ra', targetClipIds: ['t'] });
    h.state.selectedClipIds = new Set(['r', 'ra']);
    expect(timecodeSyncRequest(h.state, 'r')).toBeNull();
    h.state.selectedClipIds = new Set(['r', 't']);
    h.state.gestureActive = true;
    expect(timecodeSyncRequest(h.state, 'r')).toBeNull();
  });

  it('flushes before prepare and before finalize; succeeds only after actual main history adoption', async () => {
    const h = harness();
    const pending = h.runner.start('r');
    await tick();
    expect(h.calls).toEqual(['flush', { prepare: { scopeTimelineId: null, referenceClipId: 'r', targetClipIds: ['t'] } }]);
    h.prepare();
    await tick();
    expect(h.calls.slice(-2)).toEqual(['flush', { finalize: 'ticket' }]);
    h.finalize();
    await tick();
    expect(h.notices.at(-1)).toEqual({ kind: 'adopting' });
    expect(h.controller.getClips().find(c => c.id === 't')!.startFrame).toBe(200);
    h.adopt();
    await pending;
    expect(h.notices.at(-1)).toEqual({ kind: 'success', changed: true, count: 2, shiftedFrames: 0 });
    expect(h.controller.getHistorySnapshot()).toEqual([{ kind: 'main', mainEntryId: 7 }]);
    expect(h.runner.running()).toBe(false);
  });

  it('cancels on authored edit while preparing, never finalizes, and retains the user edit', async () => {
    const h = harness();
    const pending = h.runner.start('r');
    await tick();
    h.controller.moveClip('t', 280);
    h.prepare();
    await pending;
    expect(h.calls).toContain('cancel');
    expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'stale' });
    expect(h.controller.getClips().find(c => c.id === 't')!.startFrame).toBe(280);
  });

  it('rejects a different authorized main baseline even if unrelated changes leave move ids and start frames unchanged', async () => {
    const h = harness();
    const pending = h.runner.start('r');
    await tick();
    h.prepare({ ...h.baseline, name: 'a newer workspace edit' });
    await pending;
    expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'stale' });
  });

  it('refuses an unverified document before even flushing', async () => {
    const h = harness();
    h.state.documentVerified = false;
    expect(timecodeSyncRequest(h.state, 'r')).toBeNull();
    await h.runner.start('r');
    expect(h.calls).toEqual([]);
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'mirror-failed' });
  });

  it('rejects a different main document witness even when the prepared project bytes match', async () => {
    for (const document of [
      { filePath: '/another.vproj', documentEpoch: 0, pathReceipt: 1 },
      { filePath: null, documentEpoch: 1, pathReceipt: 1 },
      { filePath: null, documentEpoch: 0, pathReceipt: 2 },
    ]) {
      const h = harness();
      const pending = h.runner.start('r');
      await tick();
      h.prepare(h.baseline, document);
      await pending;
      expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
      expect(h.calls).toContain('cancel');
      expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'stale' });
    }
  });

  it('rejects a newer path receipt on the second flush with unchanged path and epoch', async () => {
    const h = harness();
    const pending = h.runner.start('r');
    await tick();
    h.setDocument({ ...h.initialDocument, pathReceipt: 3 });
    h.prepare();
    await pending;
    expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'stale' });
  });

  it('cancels a path-only ABA, rename, or picker local document generation change during probing', async () => {
    for (const change of [
      (h: ReturnType<typeof harness>) => { h.state.filePath = '/changed.vproj'; h.notify(); h.state.filePath = null; h.notify(); },
      (h: ReturnType<typeof harness>) => { h.state.documentName = 'New name'; h.notify(); },
      (h: ReturnType<typeof harness>) => { h.state.localDocumentRevision = 1; h.notify(); },
      (h: ReturnType<typeof harness>) => { h.state.documentVerified = false; h.notify(); },
    ]) {
      const h = harness();
      const pending = h.runner.start('r');
      await tick();
      change(h);
      h.prepare();
      await pending;
      expect(h.calls).toContain('cancel');
      expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
      expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'stale' });
    }
  });

  it('no finalize after changed selection, scope, staged gesture or byte-identical reopen', async () => {
    for (const change of [
      (h: ReturnType<typeof harness>) => { h.state.selectedClipIds = new Set(['r']); h.notify(); },
      (h: ReturnType<typeof harness>) => { h.state.scopeTimelineId = 'another'; h.notify(); },
      (h: ReturnType<typeof harness>) => { h.state.gestureActive = true; h.notify(); },
      (h: ReturnType<typeof harness>) => h.controller.loadProject(h.controller.getProject()),
    ]) {
      const h = harness();
      const pending = h.runner.start('r');
      await tick();
      change(h);
      h.prepare();
      await pending;
      expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
      expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'stale' });
    }
  });

  it('refused mirror flush prevents dispatch, and explicit cancellation prevents finalize', async () => {
    const refused = harness(true, true);
    await refused.runner.start('r');
    expect(refused.calls).toEqual(['flush']);
    expect(refused.notices.at(-1)).toEqual({ kind: 'error', code: 'mirror-failed' });
    const h = harness();
    const pending = h.runner.start('r');
    await tick();
    h.runner.cancel();
    h.prepare();
    await pending;
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'cancelled' });
    expect(h.calls).not.toContainEqual({ finalize: 'ticket' });
  });

  it('a cancel before prepare dispatch never sends an unqualified main cancellation', async () => {
    const gate = deferred<void>();
    const h = harness(true, false, undefined, gate.promise);
    const pending = h.runner.start('r');
    expect(h.calls).toEqual(['flush']);
    h.runner.cancel();
    expect(h.calls).toEqual(['flush']);
    gate.resolve(undefined);
    await pending;
    expect(h.calls).toEqual(['flush']);
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'cancelled' });
  });

  it('retains local admission until a delayed cancellation has settled', async () => {
    const gate = deferred<{ cancelled: boolean }>();
    const h = harness(true, false, gate.promise);
    const pending = h.runner.start('r');
    await tick();
    h.runner.cancel();
    h.prepare();
    await tick();
    expect(h.runner.running()).toBe(true);
    await h.runner.start('r');
    expect(h.calls.filter(value => typeof value === 'object')).toHaveLength(1);
    gate.resolve({ cancelled: true });
    await pending;
    expect(h.runner.running()).toBe(false);
  });

  it('view-only cursor/mark drift is permitted and an already-aligned receipt is entry-free', async () => {
    const h = harness(false);
    const pending = h.runner.start('r');
    await tick();
    h.controller.setPlayhead(80);
    h.controller.setMarkedRange(10, 30);
    h.prepare();
    await tick();
    h.finalize(null);
    await pending;
    expect(h.notices.at(-1)).toEqual({ kind: 'success', changed: false, count: 0, shiftedFrames: 0 });
    expect(h.controller.getHistorySnapshot()).toEqual([]);
    expect(h.controller.getPlayhead()).toBe(80);
  });

  it('does not claim success when a committed receipt is not locally adopted or the history id differs', async () => {
    for (const wrongEntry of [false, true]) {
      const h = harness();
      const pending = h.runner.start('r');
      await tick();
      h.prepare();
      await tick();
      h.finalize();
      if (wrongEntry) h.adopt(8);
      await pending;
      expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'adoption-unconfirmed' });
    }
  });

  it('late local edit during finalize cannot be mislabeled as successful synchronization', async () => {
    const h = harness();
    const pending = h.runner.start('r');
    await tick();
    h.prepare();
    await tick();
    h.controller.moveClip('t', 280);
    h.finalize();
    await pending;
    expect(h.calls).toContain('cancel');
    expect(h.notices.at(-1)).toEqual({ kind: 'error', code: 'adoption-unconfirmed' });
    expect(h.controller.getClips().find(c => c.id === 't')!.startFrame).toBe(280);
  });
});
