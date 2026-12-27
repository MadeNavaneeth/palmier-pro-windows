import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { drainWrites } from '../services/project-writer';
import { createEmptyProject, type Project } from '../../shared/types/project';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import type { EditorSync, createEditorSync as CreateEditorSyncType } from '../../renderer/hooks/useEditorSync';
import type { useProjectStore as UseProjectStoreType } from '../../renderer/store/project';
import type { useTimelineStore as UseTimelineStoreType } from '../../renderer/store/timeline';

let useProjectStore: typeof UseProjectStoreType;
let useTimelineStore: typeof UseTimelineStoreType;
let createEditorSync: typeof CreateEditorSyncType;

// A hard history failure belongs to the controller for its lifetime.
// Isolate independent renderer instances; retain the real main handlers
// and session functions held by this test module.
async function reloadRendererModules(): Promise<void> {
  vi.resetModules();
  ({ useTimelineStore } = await import('../../renderer/store/timeline'));
  ({ useProjectStore } = await import('../../renderer/store/project'));
  ({ createEditorSync } = await import('../../renderer/hooks/useEditorSync'));
}
import { addWindow, createSession, removeWindow, resetSessions, type Session, type SessionWindow } from '../sessions';
import { consumeSessionProjectPathAnnouncement, markSessionDocumentSwitch, recordSessionProjectPath } from '../session-project-path';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), userData: '' }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => null },
  app: { getPath: () => mocks.userData },
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));
const { attachSessionEditorPush, registerEditorSyncHandlers } = await import('./editor-sync');
const { registerAutosaveHandlers, recoveryFileForSession } = await import('./autosave');

const aPath = '/synthetic/a.vproj', bPath = '/synthetic/b.vproj';
let session: Session, sync: EditorSync, pulls: number;
let keepPathTag: string | undefined;
let witnessMode: 'actual' | 'absent' | 'invalid' | 'failed';
let holdHistoryReports: boolean;
const heldHistoryReports: Array<() => void> = [];
const sentHistoryReports: HistoryRegistration[] = [];

function releaseHistoryReports(): void {
  holdHistoryReports = false;
  for (const release of heldHistoryReports.splice(0)) release();
}
let listener: ((payload: unknown, metadata?: unknown) => void) | undefined;
const events: Array<Record<string, unknown>> = [];
const pushes: string[] = [];
const pathReports: Array<string | null> = [];
const local = () => useTimelineStore.getState().controller;

function invoke(channel: string, id: number, ...args: unknown[]): unknown {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  return handler({ sender: { id } }, ...args);
}
function main() {
  return invoke('editor:get-state', 1) as { data: Project; filePath: string | null; documentEpoch: number; sequence: number; mainHistory: { undo: number[]; redo: number[] } };
}
function windowFor(id: number): SessionWindow {
  return { id, isDestroyed: () => false, send: (channel, project, raw) => {
    if (id !== 1 || channel !== 'editor:apply-from-main') return;
    const metadata = raw as Record<string, unknown>;
    events.push(metadata);
    // The main handler still accepts the real sibling snapshot. Simulate
    // only the legacy wire shape received by this particular window.
    listener?.(project, metadata.source === 'renderer' && metadata.sessionFilePath !== keepPathTag
      ? { source:'renderer', sequence:metadata.sequence } : metadata);
  } };
}
async function mainEdit(name: string): Promise<number> {
  session.controller.addTrack('video', name);
  const entry = session.controller.getUndoEntryId()!;
  await vi.advanceTimersByTimeAsync(30);
  expect(events.some(e => e.source === 'main' && e.mainEntryId === entry)).toBe(true);
  return entry;
}
async function sibling(project: Project, filePath = aPath): Promise<void> {
  expect(await invoke('editor:sync-from-renderer', 2, JSON.stringify(project), filePath)).toMatchObject({ success:true });
}
function peerCursor(): Project {
  const p = structuredClone(main().data);
  p.timeline.playheadFrame = 20;
  return p;
}
function acceptedWithoutStaleWrite(expectedPulls = 2): void {
  expect(pulls).toBe(expectedPulls); // initial mount + real authority pulls
  expect(pushes).toHaveLength(0);
  expect(pathReports).toHaveLength(0);
  expect(local().getProject()).toEqual(main().data);
  expect(useProjectStore.getState()).toMatchObject({ filePath:aPath, sessionIdentityUnverified:false });
}

function mountSync(): EditorSync {
  return createEditorSync({
    controller:local(),
    pullSessionState:async()=>{ pulls++;
      if (witnessMode === 'failed') throw new Error('Synthetic authority transport failure');
      const m=main(); return { project:m.data, filePath:m.filePath,
      documentEpoch:m.documentEpoch, sequence:m.sequence,
      ...(witnessMode === 'absent' ? {} : { mainHistory: witnessMode === 'invalid'
        ? { undo:[1,1], redo:[] } : m.mainHistory }) }; },
    pushSnapshot:async(payload, filePath, history)=>{ pushes.push(payload);
      return invoke('editor:sync-from-renderer',1,payload,filePath,history); },
    onApply:cb=>{ listener=cb; return ()=>{ listener=undefined; }; },
    reportSessionPath:async p=>{ pathReports.push(p); consumeSessionProjectPathAnnouncement(session,p);
      return { success:true }; },
    reportHistory:async r=>{
      // Delay actual renderer-to-main delivery, not the contents or the
      // authority reply. Release in sender order before the authority pull.
      const report = structuredClone(r);
      const deliver = () => {
        sentHistoryReports.push(report);
        return invoke('editor:report-history',1,report);
      };
      return holdHistoryReports ? new Promise(resolve => {
        heldHistoryReports.push(() => resolve(deliver()));
      }) : deliver();
    },
    requestMainHistory:async(d,id)=>invoke('editor:'+d,1,id),
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  await reloadRendererModules();
  resetSessions(); mocks.handlers.clear(); events.length = 0; pushes.length = 0; pathReports.length = 0;
  pulls = 0; keepPathTag = undefined; witnessMode = 'actual'; holdHistoryReports = false;
  heldHistoryReports.length = 0; sentHistoryReports.length = 0;
  session = createSession(); session.controller.loadProject(createEmptyProject('A'));
  recordSessionProjectPath(session, aPath);
  addWindow(session.id, windowFor(1)); addWindow(session.id, windowFor(2));
  registerEditorSyncHandlers(); attachSessionEditorPush(session);
  local().loadProject(main().data); useTimelineStore.getState().syncFromController();
  useProjectStore.setState({ name:'A', filePath:aPath, isLoaded:true, hasUnsavedChanges:false,
    sessionIdentityUnverified:false, droppedSync:null, undoRefusal:null });
  sync = mountSync();
  await sync.ready;
  events.length = 0; pushes.length = 0; pathReports.length = 0;
  expect(local().canUndo()).toBe(false);
  local().setPlayhead(42);
});
afterEach(() => {
  releaseHistoryReports();
  sync?.dispose(); listener = undefined; resetSessions(); vi.clearAllTimers(); vi.useRealTimers();
});

function adoptedIds(): number[] {
  return local().getHistorySnapshot().flatMap(entry =>
    entry.kind === 'main' ? (entry.mainEntryIds ?? [entry.mainEntryId]) : []);
}
function adoptedRedoIds(): number[] {
  return local().getHistoryRedoSnapshot().flatMap(entry =>
    entry.kind === 'main' ? (entry.mainEntryIds ?? [entry.mainEntryId]) : []);
}
async function settleInitialCursor(): Promise<void> {
  await sync.flushPending();
  pushes.length = 0; pathReports.length = 0; events.length = 0;
}

describe('same-document cursor authority preserves only retained main history', () => {
  it('retains the real tagged edit when the verified legacy sibling only moved the cursor', async () => {
    const entry = await mainEdit('Main edit');
    await sibling(peerCursor());
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(local().getProject().timeline.tracks.some(t=>t.name==='Main edit')).toBe(false);
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().undoOrigin()).toMatchObject({ origin:'main', mainEntryId:entry });
    expect(local().canUndo()).toBe(true);
    expect(local().getProject().timeline.playheadFrame).toBe(20);
    useTimelineStore.getState().undo();
    await vi.advanceTimersByTimeAsync(30);
    expect(local().getProject().timeline.tracks.some(t=>t.name==='Main edit')).toBe(false);
    expect(main().data.timeline.tracks.some(t=>t.name==='Main edit')).toBe(false);
    expect(local().redoOrigin()).toMatchObject({ origin:'main', mainEntryId:entry });
  });

  it('does not invent an entry when the latest sibling changed authored data', async () => {
    await mainEdit('Main edit');
    const p = peerCursor(); p.timeline.tracks[0]!.name = 'Sibling renamed track';
    await sibling(p); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().canUndo()).toBe(false);
  });

  it('does not retain an older matching tag after a newer conflicting main edit', async () => {
    await mainEdit('Main edit');
    const old = peerCursor();
    await mainEdit('Later main edit');
    await sibling(old); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getProject().timeline.tracks.some(t=>t.name==='Later main edit')).toBe(false);
    expect(local().canUndo()).toBe(false);
  });

  it('does not infer history merely because authored bytes returned after an intervening sibling edit', async () => {
    await mainEdit('Main edit');
    const original = peerCursor(), changed = structuredClone(original);
    changed.timeline.tracks[0]!.name = 'Intervening sibling edit';
    await sibling(changed); await sibling(original); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().canUndo()).toBe(false);
  });

  it('does not reuse old history after a known B-to-A path crossing at the same epoch', async () => {
    await mainEdit('Main edit');
    keepPathTag = bPath;
    const p = peerCursor();
    await sibling(p,bPath); await sibling(p,aPath); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().canUndo()).toBe(false);
  });


  it('does not publish a suffix when two main entries were missed behind the cursor', async () => {
    const first = await mainEdit('First held edit'), second = await mainEdit('Second held edit');
    await sibling(peerCursor());
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(adoptedIds()).toEqual([]);
    expect(main().mainHistory.undo).toEqual([first,second]);
    // An empty report is a prefix. A guessed [second] would veto this undo.
    expect(invoke('editor:undo', 2, second)).toMatchObject({ success:true });
    expect(main().mainHistory.undo).toEqual([first]);
  });

  it('does not publish a lone suffix after an earlier authored sibling superseded an unretained tag', async () => {
    const skipped = await mainEdit('Skipped edit');
    const changed = peerCursor();
    changed.timeline.tracks[0]!.name = 'Other sibling edit';
    await sibling(changed);
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(adoptedIds()).toEqual([]);
    local().setPlayhead(42);
    const second = await mainEdit('Later held edit');
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite(3);
    expect(adoptedIds()).toEqual([]);
    expect(main().mainHistory.undo).toEqual([skipped,second]);
    expect(invoke('editor:undo',2,second)).toMatchObject({success:true});
  });

  it('retains the next genuine tag over an already verified adopted prefix', async () => {
    await settleInitialCursor();
    const first = await mainEdit('Already adopted');
    expect(adoptedIds()).toEqual([first]);
    local().setPlayhead(12);
    const second = await mainEdit('Retained second');
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(adoptedIds()).toEqual([first,second]);
    useTimelineStore.getState().undo(); await vi.advanceTimersByTimeAsync(30);
    expect(main().mainHistory.undo).toEqual([first]);
    expect(local().redoOrigin()).toMatchObject({origin:'main',mainEntryId:second});
  });

  it('retains a legitimate first post-document-clear history id, even when it is greater than one', async () => {
    await settleInitialCursor();
    const oldId = await mainEdit('Old document edit');
    session.controller.loadProject(createEmptyProject('A'));
    markSessionDocumentSwitch(session,aPath);
    await vi.advanceTimersByTimeAsync(30);
    expect(main().mainHistory.undo).toEqual([]);
    expect(adoptedIds()).toEqual([]);
    pathReports.length=0;
    local().setPlayhead(42);
    const newId = await mainEdit('First new document edit');
    expect(newId).toBeGreaterThan(oldId);
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(adoptedIds()).toEqual([newId]);
    useTimelineStore.getState().undo(); await vi.advanceTimersByTimeAsync(30);
    expect(main().mainHistory.undo).toEqual([]);
    expect(main().mainHistory.redo).toEqual([newId]);
  });

  it.each(['undo','redo','empty-undo'] as const)('settles witnessed known main history transition %s', async mode => {
    await settleInitialCursor();
    const first = await mainEdit('First adopted');
    const second = mode === 'empty-undo' ? undefined : await mainEdit('Second adopted');
    if (mode === 'redo') {
      expect(invoke('editor:undo',2,second)).toMatchObject({success:true});
      await vi.advanceTimersByTimeAsync(30);
      expect(adoptedIds()).toEqual([first]);
      expect(adoptedRedoIds()).toEqual([second]);
    }
    local().setPlayhead(12);
    expect(invoke(mode === 'redo' ? 'editor:redo' : 'editor:undo',2,
      mode === 'empty-undo' ? first : second)).toMatchObject({success:true});
    await vi.advanceTimersByTimeAsync(30);
    const expected = main().mainHistory;
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(adoptedIds()).toEqual(expected.undo);
    expect(adoptedRedoIds()).toEqual(expected.redo);
  });

  it('retains an actual complete grouped main turn rather than its last id alone', async () => {
    // The producer only stamps a group with a sole live, eligible window.
    removeWindow(2);
    session.controller.addTrack('video','Grouped first');
    session.controller.addTrack('video','Grouped second');
    await vi.advanceTimersByTimeAsync(30);
    const group=main().mainHistory.undo;
    expect(group).toHaveLength(2);
    expect(events.some(e=>JSON.stringify(e.mainEntryIds)===JSON.stringify(group))).toBe(true);
    addWindow(session.id,windowFor(2));
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
    expect(adoptedIds()).toEqual(group);
    useTimelineStore.getState().undo(); await vi.advanceTimersByTimeAsync(90);
    expect(main().mainHistory.undo).toEqual([]);
    expect(main().mainHistory.redo).toEqual([...group].reverse());
    expect(local().redoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
    useTimelineStore.getState().redo(); await vi.advanceTimersByTimeAsync(90);
    expect(main().mainHistory.undo).toEqual(group);
    expect(local().undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
  });

  // Main can accept transitions while a renderer's previous history
  // registration is in flight. Releasing that registration in sender order
  // before the real witness pull must not turn a discarded redo into a new
  // shadow, even though the authoritative undo prefix matches.
  async function stageDiscardedRedo(withLocalAuthor = false) {
    await settleInitialCursor();
    if (withLocalAuthor) {
      local().addTrack('video','Local authored work');
      await sync.flushPending();
      expect(local().getHistorySnapshot().some(e=>e.kind==='local')).toBe(true);
      pushes.length = 0; pathReports.length = 0; events.length = 0;
    }
    const first = await mainEdit('First adopted'), second = await mainEdit('Second adopted');
    holdHistoryReports = true;
    const discarded = await mainEdit('Discarded redo');
    expect(adoptedIds()).toEqual([first,second,discarded]);
    expect(heldHistoryReports.length).toBeGreaterThan(0);
    local().setPlayhead(local().getProject().timeline.playheadFrame + 1);
    expect(invoke('editor:undo',2,discarded)).toMatchObject({success:true});
    await vi.advanceTimersByTimeAsync(30);
    const actualRedo = await mainEdit('New publication');
    expect(invoke('editor:undo',2,actualRedo)).toMatchObject({success:true});
    await vi.advanceTimersByTimeAsync(30);
    expect(main().mainHistory).toEqual({undo:[first,second],redo:[actualRedo]});
    releaseHistoryReports();
    await sibling(peerCursor());
    return { first, second, discarded, actualRedo };
  }

  // After legacy identity has armed the guard, a later genuinely modern
  // sibling tag identifies the same path/epoch, but carries no stack witness.
  async function modernSameDocument(): Promise<void> {
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    keepPathTag = aPath;
    const modern = peerCursor();
    modern.timeline.playheadFrame = 25;
    await sibling(modern);
    expect(events.at(-1)).toMatchObject({ source:'renderer', sessionFilePath:aPath, documentEpoch:main().documentEpoch });
  }

  it('requires a current witness before settling a modern same-document tag with incompatible authored shadows', async () => {
    await stageDiscardedRedo(true);
    await modernSameDocument();
    const expectedLocal = structuredClone(local().getProject());
    const expectedUndo = local().getHistorySnapshot(), expectedRedo = local().getHistoryRedoSnapshot();
    const expectedMain = structuredClone(main().data), expectedHistory = main().mainHistory;
    const localEpoch = local().getHistoryEpoch(), mainEpoch = session.controller.getHistoryEpoch();
    const reports = sentHistoryReports.length;

    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pulls).toBe(2);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(local().getProject()).toEqual(expectedLocal);
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    useTimelineStore.getState().undo();
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    local().addTrack('video','Attempted new author after modern tag');
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(local().getHistoryEpoch()).toBe(localEpoch);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(main().data).toEqual(expectedMain);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(sentHistoryReports.length).toBe(reports);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });

  it('prunes only stale main-only shadows through a witnessed modern same-document tag', async () => {
    const {first,second,actualRedo} = await stageDiscardedRedo();
    await modernSameDocument();
    const expectedMain = structuredClone(main().data), expectedHistory = main().mainHistory;
    const localEpoch = local().getHistoryEpoch(), mainEpoch = session.controller.getHistoryEpoch();
    const before = local().getHistorySnapshot();
    const reports = sentHistoryReports.length;

    await sync.flushPending();
    acceptedWithoutStaleWrite(2);
    expect(local().getHistorySnapshot()).toEqual(before.slice(0,2));
    expect(adoptedIds()).toEqual([first,second]);
    expect(adoptedRedoIds()).toEqual([]);
    expect(local().getHistoryEpoch()).toBe(localEpoch);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(main().data).toEqual(expectedMain);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(sentHistoryReports.length).toBe(reports + 1);
    expect(invoke('editor:redo',2,actualRedo)).toMatchObject({success:true});
  });

  it.each([
    ['modern','absent'], ['modern','failed'], ['legacy','failed'],
  ] as const)('cannot turn a %s tag with existing shadows into a stale authored retry when witness is %s', async (wire, mode) => {
    await stageDiscardedRedo(true);
    if (wire === 'modern') await modernSameDocument();
    witnessMode = mode;
    const expectedLocal = structuredClone(local().getProject());
    const expectedUndo = local().getHistorySnapshot(), expectedRedo = local().getHistoryRedoSnapshot();
    const expectedMain = structuredClone(main().data), expectedHistory = main().mainHistory;
    const reports = sentHistoryReports.length;

    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pulls).toBe(mode === 'absent' ? 3 : 2);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(local().getProject()).toEqual(expectedLocal);
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    local().addTrack('video','Attempted new author without a witness');
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(main().data).toEqual(expectedMain);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(sentHistoryReports.length).toBe(reports);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });

  it('prunes only the discarded main-only shadow when a delayed report leaves a different real redo', async () => {
    const {first,second,actualRedo} = await stageDiscardedRedo();
    const expectedProject = structuredClone(main().data);
    const expectedHistory = main().mainHistory;
    const localEpoch = local().getHistoryEpoch(), mainEpoch = session.controller.getHistoryEpoch();
    const before = local().getHistorySnapshot();
    const localNextId = local().getNextHistoryEntryId(), mainNextId = session.controller.getNextHistoryEntryId();
    const reports = sentHistoryReports.length;
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getHistorySnapshot()).toEqual(before.slice(0,2));
    expect(adoptedIds()).toEqual([first,second]);
    expect(adoptedRedoIds()).toEqual([]);
    expect(local().getHistoryEpoch()).toBe(localEpoch);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(local().getNextHistoryEntryId()).toBe(localNextId);
    expect(session.controller.getNextHistoryEntryId()).toBe(mainNextId);
    expect(main().data).toEqual(expectedProject);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(sentHistoryReports.slice(reports).length).toBe(1);
    expect(sentHistoryReports.at(-1)?.redo).toEqual([]);
    // The real unshadowed redo remains available through main.
    expect(invoke('editor:redo',2,actualRedo)).toMatchObject({success:true});
  });

  it('fails closed without erasing a local authored entry or registering a stale redo', async () => {
    await stageDiscardedRedo(true);
    const expectedLocal = structuredClone(local().getProject());
    const expectedUndo = local().getHistorySnapshot(), expectedRedo = local().getHistoryRedoSnapshot();
    const expectedMain = structuredClone(main().data), expectedHistory = main().mainHistory;
    const localEpoch = local().getHistoryEpoch(), mainEpoch = session.controller.getHistoryEpoch();
    const reports = sentHistoryReports.length;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(local().getProject()).toEqual(expectedLocal);
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    useTimelineStore.getState().undo();
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    local().addTrack('video','Attempted new local edit while guarded');
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(local().getHistorySnapshot().some(e=>e.kind==='local')).toBe(true);
    expect(local().getHistoryEpoch()).toBe(localEpoch);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(main().data).toEqual(expectedMain);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(sentHistoryReports.length).toBe(reports);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });

  it('preserves the latest retained-only branch as a separate unsaved recovery across reload of the same live session', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-hard-branch-'));
    mocks.userData = dir;
    registerAutosaveHandlers();
    let releaseFirst!: () => void;
    const heldFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
    const checkpointWrites: Promise<unknown>[] = [];
    let firstWrite: Promise<unknown> | undefined;
    const autosave = vi.fn((...args: unknown[]) => {
      const write = Promise.resolve(invoke('project:autosave', 1, ...args));
      if (typeof args[3] === 'string') {
        checkpointWrites.push(write);
        if (!firstWrite) {
          firstWrite = write;
          return write.then(async result => { await heldFirst; return result; });
        }
      }
      return write;
    });
    vi.stubGlobal('window', { palmier: { project: {
      autosave,
      recoveryClear: (id?: string) => invoke('project:recovery-clear', 1, id),
    } } });
    try {
      await stageDiscardedRedo(true);
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(firstWrite).toBeDefined();
      expect(useProjectStore.getState().undoRefusal).toMatch(/keep this window open/i);
      expect(await firstWrite).toMatchObject({success:true});
      // Main's first atomic write really finished, but its acknowledgement is
      // held until after a later local edit. It cannot certify newer bytes.
      local().addTrack('video','Retained only after hard conflict');
      const latestLocal = structuredClone(local().getProject());
      expect(main().data.timeline.tracks.some(t=>t.name==='Retained only after hard conflict')).toBe(false);
      expect(useProjectStore.getState().undoRefusal).toMatch(/keep this window open/i);
      releaseFirst();
      await vi.advanceTimersByTimeAsync(300);
      expect(checkpointWrites.length).toBeGreaterThanOrEqual(2);
      expect(await checkpointWrites.at(-1)).toMatchObject({success:true});
      await vi.waitFor(() => expect(useProjectStore.getState().undoRefusal).toContain('separate local recovery copy is saved'));
      const saves = autosave.mock.calls;
      expect(saves.length).toBeGreaterThanOrEqual(2);
      expect(saves.every(call=>call[1]===null && typeof call[3]==='string')).toBe(true);
      expect(new Set(saves.map(call=>call[3])).size).toBe(1);

      sync.dispose();
      const liveSessionId = session.id;
      await reloadRendererModules();
      sync = mountSync();
      await sync.ready;
      expect(session.id).toBe(liveSessionId);
      expect(local().getProject().timeline.tracks.some(t=>t.name==='Retained only after hard conflict')).toBe(false);
      type Found = { hasRecovery: true; recoveryId: string; snapshot: { savedAt:string; projectName:string; projectFilePath:string|null; data:string } };
      const found = await invoke('project:recovery-check',1) as Found;
      expect(found).toMatchObject({hasRecovery:true,snapshot:{projectFilePath:null}});
      expect(found.recoveryId).not.toBe(liveSessionId);
      expect(JSON.parse(found.snapshot.data)).toEqual(latestLocal);
      const checkpointPath = recoveryFileForSession(path.join(dir,'recovery'),found.recoveryId);
      const preserved = await fs.readFile(checkpointPath,'utf8');

      // A fresh renderer can keep working/saving its accepted mirror without
      // clobbering or clearing the separate unsaved checkpoint.
      expect(await invoke('project:autosave',1,'Main A',aPath,local().serialize())).toMatchObject({success:true});
      expect(await invoke('project:recovery-clear',1)).toMatchObject({success:true});
      expect(await fs.readFile(checkpointPath,'utf8')).toBe(preserved);
      expect(await invoke('project:recovery-check',1)).toMatchObject({hasRecovery:true,recoveryId:found.recoveryId});

      // Restoration remains explicit and is an unsaved project, never a
      // silent overwrite of the original on-disk path.
      const { restoreRecoverySnapshot } = await import('../../renderer/hooks/useRecovery');
      expect(await restoreRecoverySnapshot(found)).toBe('restored');
      expect(local().getProject().timeline.tracks.some(t=>t.name==='Retained only after hard conflict')).toBe(true);
      expect(useProjectStore.getState()).toMatchObject({ filePath:null, hasUnsavedChanges:true });
      expect(await invoke('project:recovery-check',1)).toEqual({hasRecovery:false});
    } finally {
      releaseFirst();
      sync.dispose();
      await drainWrites();
      vi.unstubAllGlobals();
      mocks.userData='';
      await fs.rm(dir,{recursive:true,force:true});
    }
  });

  it('does not advise reloading while the real separate checkpoint write fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-hard-branch-fail-'));
    mocks.userData = dir;
    registerAutosaveHandlers();
    // A file in place of the expected recovery directory makes the real
    // writer fail; don't pretend that local work is durably recoverable.
    await fs.writeFile(path.join(dir,'recovery'),'not a directory');
    let preserving: Promise<unknown> | undefined;
    vi.stubGlobal('window',{palmier:{project:{autosave:(...args:unknown[])=>{
      preserving=Promise.resolve(invoke('project:autosave',1,...args));
      return preserving;
    }}}});
    try {
      await stageDiscardedRedo(true);
      const expectedLocal = structuredClone(local().getProject());
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(preserving).toBeDefined();
      expect(await preserving).toMatchObject({success:false});
      await vi.waitFor(()=>expect(useProjectStore.getState().undoRefusal).toMatch(/do not reload yet/i));
      expect(local().getProject()).toEqual(expectedLocal);
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
      expect(await invoke('project:recovery-check',1)).toEqual({hasRecovery:false});
    } finally {
      sync.dispose();
      await drainWrites();
      vi.unstubAllGlobals();
      mocks.userData='';
      await fs.rm(dir,{recursive:true,force:true});
    }
  });

  it('does not erase retained local work when an already-open picker returns after hard history failure', async () => {
    let release!: (result: { success: true; data: string; path: string }) => void;
    const open=vi.fn(()=>new Promise<{ success: true; data: string; path: string }>(resolve=>{release=resolve;}));
    vi.stubGlobal('window',{palmier:{project:{open}}});
    try {
      const opening=useProjectStore.getState().openExisting();
      expect(open).toHaveBeenCalledTimes(1);
      await stageDiscardedRedo(true);
      const expectedLocal=structuredClone(local().getProject());
      const expectedUndo=local().getHistorySnapshot(), expectedRedo=local().getHistoryRedoSnapshot();
      const localEpoch=local().getHistoryEpoch(), mainEpoch=session.controller.getHistoryEpoch();
      const expectedMain=structuredClone(main().data), expectedHistory=main().mainHistory;
      const reports=sentHistoryReports.length;
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
      const rejected=expect(opening).rejects.toThrow(/sync/i);
      release({success:true,data:JSON.stringify(createEmptyProject('Selected project')),path:bPath});
      await rejected;
      expect(local().getProject()).toEqual(expectedLocal);
      expect(local().getHistorySnapshot()).toEqual(expectedUndo);
      expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
      expect(local().getHistoryEpoch()).toBe(localEpoch);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,hasUnsavedChanges:true,sessionIdentityUnverified:true});
      expect(main().data).toEqual(expectedMain);
      expect(main().mainHistory).toEqual(expectedHistory);
      expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
      expect(sentHistoryReports.length).toBe(reports);
      expect(pushes).toHaveLength(0);
      expect(pathReports).toHaveLength(0);
    } finally {vi.unstubAllGlobals();}
  });

  it('does not mark retained newer work saved or clear recovery when an in-flight Save finishes after hard history failure', async () => {
    let release!: (result: { success: true; path: string }) => void;
    let saved!: Project;
    const save=vi.fn((payload:string)=>{
      saved=JSON.parse(payload) as Project;
      return new Promise<{ success: true; path: string }>(resolve=>{release=resolve;});
    });
    const recoveryClear=vi.fn(async()=>({success:true}));
    vi.stubGlobal('window',{palmier:{project:{save,recoveryClear}}});
    try {
      const saving=useProjectStore.getState().save();
      expect(save).toHaveBeenCalledTimes(1);
      await stageDiscardedRedo(true);
      const expectedLocal=structuredClone(local().getProject());
      const expectedUndo=local().getHistorySnapshot(), expectedRedo=local().getHistoryRedoSnapshot();
      const localEpoch=local().getHistoryEpoch(), mainEpoch=session.controller.getHistoryEpoch();
      const expectedMain=structuredClone(main().data), expectedHistory=main().mainHistory;
      const reports=sentHistoryReports.length;
      expect(saved.timeline.tracks).not.toEqual(expectedLocal.timeline.tracks);
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,hasUnsavedChanges:true,sessionIdentityUnverified:true});
      const rejected=expect(saving).rejects.toThrow(/file was written.*sync/i);
      release({success:true,path:bPath});
      await rejected;
      expect(local().getProject()).toEqual(expectedLocal);
      expect(local().getHistorySnapshot()).toEqual(expectedUndo);
      expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
      expect(local().getHistoryEpoch()).toBe(localEpoch);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,hasUnsavedChanges:true,sessionIdentityUnverified:true});
      expect(recoveryClear).not.toHaveBeenCalled();
      expect(main().data).toEqual(expectedMain);
      expect(main().mainHistory).toEqual(expectedHistory);
      expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
      expect(sentHistoryReports.length).toBe(reports);
      expect(pushes).toHaveLength(0);
      expect(pathReports).toHaveLength(0);
    } finally {vi.unstubAllGlobals();}
  });

  it('retains the hard history guard across a same-controller remount and permits a genuine renderer reload', async () => {
    await stageDiscardedRedo(true);
    const sameController = local();
    const expectedLocal = structuredClone(sameController.getProject());
    const expectedUndo = sameController.getHistorySnapshot();
    const expectedRedo = sameController.getHistoryRedoSnapshot();
    const expectedMain = structuredClone(main().data), expectedHistory = main().mainHistory;
    const mainEpoch = session.controller.getHistoryEpoch();
    const reports = sentHistoryReports.length;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    sync.dispose();
    useTimelineStore.getState().undo();
    useTimelineStore.getState().redo();
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    sync = mountSync();
    await sync.ready;
    expect(local()).toBe(sameController);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    const { flushPendingEditorSync } = await import('../../renderer/hooks/useEditorSync');
    await expect(flushPendingEditorSync()).rejects.toThrow(/sync/i);

    // Neither a fresh mount nor a local document replacement can erase the
    // incompatible authored branch or send it as a new registration.
    useProjectStore.getState().createNew();
    const { applyRecoverySnapshot } = await import('../../renderer/hooks/useRecovery');
    expect(applyRecoverySnapshot({ savedAt:new Date().toISOString(),
      projectName:'Other', projectFilePath:bPath,
      data:JSON.stringify(createEmptyProject('Other')) })).toBe(false);
    expect(local().getProject()).toEqual(expectedLocal);
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    useTimelineStore.getState().undo();
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);

    local().addTrack('video','Attempted author after remount');
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(local().getHistorySnapshot().slice(0,expectedUndo.length)).toEqual(expectedUndo);
    expect(main().data).toEqual(expectedMain);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(sentHistoryReports.length).toBe(reports);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);

    // A genuine reload gets a fresh controller as well as a fresh hook.
    // It reads the actual session instead of publishing the failed branch.
    sync.dispose();
    await reloadRendererModules();
    expect(local()).not.toBe(sameController);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
    sync = mountSync();
    await sync.ready;
    expect(useProjectStore.getState()).toMatchObject({
      isLoaded:true, filePath:aPath, sessionIdentityUnverified:false,
    });
    expect(local().getProject()).toEqual(expectedMain);
    expect(main().data).toEqual(expectedMain);
    expect(main().mainHistory).toEqual(expectedHistory);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(pushes).toHaveLength(0);
    await sync.flushPending();
  });

  it.each(['legacy','modern'] as const)('preserves a compatible local authored prefix through a witnessed real undo and redo (%s)', async wire => {
    await settleInitialCursor();
    local().addTrack('video','Local author before main');
    await sync.flushPending();
    pushes.length = 0; events.length = 0; pathReports.length = 0;
    const localEntry = local().getHistorySnapshot().find(e=>e.kind==='local');
    expect(localEntry).toBeDefined();
    const first = await mainEdit('Main first'), second = await mainEdit('Main second');
    local().setPlayhead(local().getProject().timeline.playheadFrame + 1);
    expect(invoke('editor:undo',2,second)).toMatchObject({success:true});
    await vi.advanceTimersByTimeAsync(30);
    await sibling(peerCursor());
    if (wire === 'modern') await modernSameDocument();
    const localEpoch = local().getHistoryEpoch(), mainEpoch = session.controller.getHistoryEpoch();
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getHistorySnapshot().find(e=>e.kind==='local')).toEqual(localEntry);
    expect(adoptedIds()).toEqual([first]);
    expect(adoptedRedoIds()).toEqual([second]);
    expect(local().getHistoryEpoch()).toBe(localEpoch);
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(invoke('editor:redo',2,second)).toMatchObject({success:true});
  });

  it('retains valid undo and redo with a known grouped redo in bottom-first witness order', async () => {
    await settleInitialCursor();
    const first = await mainEdit('Earlier single');
    removeWindow(2);
    session.controller.addTrack('video','Group B');
    session.controller.addTrack('video','Group C');
    await vi.advanceTimersByTimeAsync(30);
    const group = main().mainHistory.undo.slice(1);
    expect(group).toHaveLength(2);
    expect(local().undoOrigin()?.mainEntryIds).toEqual(group);
    addWindow(session.id,windowFor(2));
    useTimelineStore.getState().undo();
    await vi.advanceTimersByTimeAsync(90);
    expect(local().redoOrigin()?.mainEntryIds).toEqual(group);
    expect(main().mainHistory).toEqual({undo:[first],redo:[...group].reverse()});
    local().setPlayhead(local().getProject().timeline.playheadFrame + 1);
    expect(invoke('editor:undo',2,first)).toMatchObject({success:true});
    await vi.advanceTimersByTimeAsync(30);
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getHistorySnapshot()).toEqual([]);
    expect(local().getHistoryRedoSnapshot()).toEqual([
      {kind:'main',mainEntryId:group[1],mainEntryIds:group},
      {kind:'main',mainEntryId:first},
    ]);
    expect(main().mainHistory).toEqual({undo:[],redo:[...group].reverse().concat(first)});
    local().setPlayhead(local().getProject().timeline.playheadFrame + 1);
    expect(invoke('editor:redo',2,first)).toMatchObject({success:true});
    await vi.advanceTimersByTimeAsync(30);
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite(3);
    expect(adoptedIds()).toEqual([first]);
    expect(local().redoOrigin()?.mainEntryIds).toEqual(group);
    expect(main().mainHistory).toEqual({undo:[first],redo:[...group].reverse()});
  });

  it('refuses a malformed witness when an existing main shadow cannot be verified', async () => {
    await settleInitialCursor();
    await mainEdit('Already adopted');
    local().setPlayhead(local().getProject().timeline.playheadFrame + 1);
    await mainEdit('Unverified next edit');
    await sibling(peerCursor());
    witnessMode = 'invalid';
    const history = local().getHistorySnapshot(), reports = sentHistoryReports.length;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pulls).toBe(3);
    expect(local().getHistorySnapshot()).toEqual(history);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(sentHistoryReports.length).toBe(reports);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });

  it.each(['absent','invalid'] as const)('settles authoritative bytes but never fabricates a history prefix when witness is %s', async mode=>{
    await mainEdit('Held edit');
    await sibling(peerCursor());
    witnessMode=mode;
    await sync.flushPending(); acceptedWithoutStaleWrite();
    expect(adoptedIds()).toEqual([]);
  });

  it('does not introduce a history shadow or a new authority pull for a modern direct winning tag without witness', async () => {
    await mainEdit('Held main edit');
    await sibling(peerCursor()); // first unknown wire identity arms sensitivity
    keepPathTag=aPath;
    const modern=peerCursor(); modern.timeline.playheadFrame=25;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(modern),aPath)).toMatchObject({success:true});
    await sync.flushPending();
    acceptedWithoutStaleWrite(1);
    expect(adoptedIds()).toEqual([]);
  });
});
