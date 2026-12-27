import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Project, type ProjectOpenBaseline, type ProjectOpenPreparedResult, type ProjectPathReportOptions, type ProjectSaveWitness } from '../../shared/types/project';
import { drainWrites } from '../services/project-writer';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import type * as ProjectStoreModule from '../../renderer/store/project';
import type * as TimelineStoreModule from '../../renderer/store/timeline';
import type * as EditorSyncModule from '../../renderer/hooks/useEditorSync';
import { addWindow, createSession, removeWindow, resetSessions, type Session, type SessionWindow } from '../sessions';
import { consumeSessionProjectPathAnnouncement, recordSessionProjectPath } from '../session-project-path';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
const mocks = vi.hoisted(() => ({ handlers: new Map<string, Handler>(),
  dialogs: [] as Array<(result: { canceled: boolean; filePaths: string[] }) => void>,
  recent: [] as string[],
  userData: '',
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null },
  dialog: { showOpenDialog: () => new Promise(resolve => mocks.dialogs.push(resolve)) },
  app: { getPath: () => mocks.userData },
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));
vi.mock('../services/recent-projects', () => ({
  loadRecentProjects: () => mocks.recent.slice(),
  recordRecentProject: (filePath: string) => mocks.recent.push(filePath),
}));
const { attachSessionEditorPush, registerEditorSyncHandlers } = await import('./editor-sync');
const { registerProjectHandlers } = await import('./project');
const { registerAutosaveHandlers, recoveryFileForSession } = await import('./autosave');

let dir: string, aPath: string, bPath: string;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
let session: Session, sync: EditorSyncModule.EditorSync, pulls: number;
let useProjectStore: typeof ProjectStoreModule.useProjectStore;
let useTimelineStore: typeof TimelineStoreModule.useTimelineStore;
let createEditorSync: typeof EditorSyncModule.createEditorSync;
let mountSync: () => EditorSyncModule.EditorSync;
let keepPathTag: string | undefined, witnessMode: 'actual' | 'absent' | 'invalid' | 'failed';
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
  return invoke('editor:get-state', 1) as { data: Project; filePath: string | null; documentEpoch: number; sequence: number; sessionPathReceipt: number; sessionPathKnown: boolean; sessionPathLineage?:number; sessionPathSavePromotion?:true; sessionPathReplacementLineage?:true; mainHistory: { undo:number[]; redo:number[] } };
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
async function sibling(project: Project, filePath = aPath, documentSwitch?: true): Promise<void> {
  expect(await invoke('editor:sync-from-renderer', 2, JSON.stringify(project), filePath, undefined, documentSwitch)).toMatchObject({ success:true });
}
function peerCursor(): Project {
  const p = structuredClone(main().data);
  p.timeline.playheadFrame = 20;
  return p;
}
function acceptedWithoutStaleWrite(expectedPulls=2): void {
  expect(pulls).toBe(expectedPulls); // initial mount + one real authority pull
  expect(pushes).toHaveLength(0);
  expect(pathReports).toHaveLength(0);
  expect(local().getProject()).toEqual(main().data);
  expect(useProjectStore.getState()).toMatchObject({ filePath:aPath, sessionIdentityUnverified:false });
}

async function reloadRendererModules(): Promise<void> {
  vi.resetModules();
  ({ useProjectStore } = await import('../../renderer/store/project'));
  ({ useTimelineStore } = await import('../../renderer/store/timeline'));
  ({ createEditorSync } = await import('../../renderer/hooks/useEditorSync'));
}

beforeEach(async () => {
  // A real window reload creates a new controller/module instance. Isolate
  // these tests like independent windows, while the explicit remount test
  // deliberately retains the same controller and hard authority barrier.
  await reloadRendererModules();
  vi.useFakeTimers();
  resetSessions(); mocks.handlers.clear(); events.length = 0; pushes.length = 0; pathReports.length = 0;
  mocks.dialogs.length=0; mocks.recent.length=0;
  dir=await fs.mkdtemp(path.join(os.tmpdir(),'palmier-history-late-io-'));
  aPath=path.join(dir,'a.vproj'); bPath=path.join(dir,'b.vproj');
  await Promise.all([fs.writeFile(aPath,JSON.stringify(createEmptyProject('A'))),fs.writeFile(bPath,JSON.stringify(createEmptyProject('B')))]);
  pulls = 0; keepPathTag = undefined; witnessMode = 'actual'; holdHistoryReports = false;
  heldHistoryReports.length = 0; sentHistoryReports.length = 0;
  session = createSession(); session.controller.loadProject(createEmptyProject('A'));
  recordSessionProjectPath(session, aPath);
  addWindow(session.id, windowFor(1)); addWindow(session.id, windowFor(2));
  registerEditorSyncHandlers(); registerProjectHandlers(); attachSessionEditorPush(session);
  local().loadProject(main().data); useTimelineStore.getState().syncFromController();
  useProjectStore.setState({ name:'A', filePath:aPath, isLoaded:true, hasUnsavedChanges:false,
    sessionIdentityUnverified:false, documentSwitchRevision:0, confirmedSavePathRevision:0,
    openCoordinator:null, droppedSync:null, undoRefusal:null });
  mountSync = () => createEditorSync({
    controller:local(),
    pullSessionState:async()=>{ pulls++;
      if(witnessMode==='failed')throw new Error('Synthetic authority transport failure');
      const m=main(); return { project:m.data, filePath:m.filePath,
      sessionPathLineage:m.sessionPathLineage,sessionPathSavePromotion:m.sessionPathSavePromotion,sessionPathReplacementLineage:m.sessionPathReplacementLineage,
      documentEpoch:m.documentEpoch, sequence:m.sequence, sessionPathReceipt:m.sessionPathReceipt, sessionPathKnown:m.sessionPathKnown, ...(witnessMode === 'absent' ? {} : { mainHistory: witnessMode === 'invalid' ? { undo:[1,1], redo:[] } : m.mainHistory }) }; },
    pushSnapshot:async(payload, filePath, history, documentSwitch)=>{ pushes.push(payload);
      return invoke('editor:sync-from-renderer',1,payload,filePath,history,documentSwitch); },
    onApply:cb=>{ listener=cb; return ()=>{ listener=undefined; }; },
    reportSessionPath:async p=>{ pathReports.push(p); consumeSessionProjectPathAnnouncement(session,p);
      return { success:true }; },
    reportHistory:async r=>{
      // Delay actual renderer-to-main delivery, not the authoritative
      // result. Release in sender order before the real witness pull.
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
  sync = mountSync();
  await sync.ready;
  events.length = 0; pushes.length = 0; pathReports.length = 0;
  expect(local().canUndo()).toBe(false);
  local().setPlayhead(42);
});
afterEach(async () => {
  for (const resolve of mocks.dialogs.splice(0)) resolve({canceled:true,filePaths:[]});
  releaseHistoryReports();
  sync?.dispose(); listener = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
  await drainWrites(); resetSessions();
  await fs.rm(dir,{recursive:true,force:true});
});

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

  it('settles the verified receipt and bytes but invents no origin without a main history witness', async () => {
    await mainEdit('Main edit');
    await sibling(peerCursor());
    witnessMode = 'absent';
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getHistorySnapshot()).toEqual([]);
  });

  it('does not install the latest main suffix when an earlier held main step is absent from local history', async () => {
    const first = await mainEdit('First held'), second = await mainEdit('Second held');
    await sibling(peerCursor());
    expect(main().mainHistory.undo).toEqual([first,second]);
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getHistorySnapshot()).toEqual([]);
    // Empty local history is still a valid prefix; actual main Undo works.
    expect(await invoke('editor:undo',1,second)).toMatchObject({success:true});
    expect(main().mainHistory.undo).toEqual([first]);
    expect(main().mainHistory.redo).toEqual([second]);
    await vi.advanceTimersByTimeAsync(30);
  });

  it('does not install a new suffix after an earlier same-document tag was skipped', async () => {
    const first = await mainEdit('Earlier missed');
    const changed = peerCursor(); changed.timeline.tracks[0]!.name='Sibling authored after earlier';
    await sibling(changed); await sync.flushPending();
    acceptedWithoutStaleWrite(); expect(local().getHistorySnapshot()).toEqual([]);
    local().setPlayhead(43);
    const second = await mainEdit('Second held');
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite(3);
    expect(main().mainHistory.undo).toEqual([first,second]);
    expect(local().getHistorySnapshot()).toEqual([]);
  });

  it('retains the real next main entry above an existing exact local prefix', async () => {
    // Settle the initial cursor before the first real main edit, so it is
    // adopted normally and its exact origin already heads local history.
    await sync.flushPending(); pushes.length=0;pathReports.length=0;
    const first = await mainEdit('First adopted');
    expect(local().undoOrigin()).toMatchObject({origin:'main',mainEntryId:first});
    local().setPlayhead(43);
    const second = await mainEdit('Second held');
    await sibling(peerCursor()); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:first},{kind:'main',mainEntryId:second}]);
    expect(main().mainHistory.undo).toEqual([first,second]);
    useTimelineStore.getState().undo();
    await vi.advanceTimersByTimeAsync(30);
    expect(local().getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:first}]);
    expect(main().mainHistory.undo).toEqual([first]);
  });

  it('does not reuse old history when the same-path replacement increments only the receipt', async () => {
    await mainEdit('Main edit');
    const p = peerCursor(), before = main();
    // The actual renderer document-switch wire keeps the main epoch, but
    // records a new same-path revision; this window sees a legacy sibling.
    await sibling(p, aPath, true);
    expect(main().documentEpoch).toBe(before.documentEpoch);
    expect(main().sessionPathReceipt).toBeGreaterThan(before.sessionPathReceipt);
    await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().canUndo()).toBe(false);
  });


  const adoptedIds = () => local().getHistorySnapshot().flatMap(e =>
    e.kind==='main' ? e.mainEntryIds ?? [e.mainEntryId] : []);
  const adoptedRedoIds = () => local().getHistoryRedoSnapshot().flatMap(e =>
    e.kind==='main' ? [...(e.mainEntryIds ?? [e.mainEntryId])].reverse() : []);
  async function settleInitialCursor() {
    await sync.flushPending();
    pushes.length=0; pathReports.length=0; events.length=0;
  }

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


  async function promoteSameDocumentWithShadows(){
    const before=main();
    const write=await invoke('project:save',2,JSON.stringify(before.data),bPath,
      {documentEpoch:before.documentEpoch,sessionPathReceipt:before.sessionPathReceipt}) as {success:boolean;sessionPathReceipt:number};
    expect(write).toMatchObject({success:true,sessionPathReceipt:expect.any(Number)});
    expect(invoke('project:set-session-path',2,bPath,{expectedRevision:write.sessionPathReceipt,saveReceipt:'confirm'})).toMatchObject({success:true});
    expect(main()).toMatchObject({filePath:bPath,sessionPathLineage:before.sessionPathLineage,sessionPathSavePromotion:true,documentEpoch:before.documentEpoch});
    keepPathTag=bPath;
    await sibling(peerCursor(),bPath);
  }

  it('requires a real witness even when the guard received a related Save promotion with incompatible mixed history',async()=>{
    await stageDiscardedRedo(true);
    await promoteSameDocumentWithShadows();
    const expectedLocal=structuredClone(local().getProject()), undo=local().getHistorySnapshot(), redo=local().getHistoryRedoSnapshot();
    const expectedMain=structuredClone(main()), epoch=local().getHistoryEpoch(), reports=sentHistoryReports.length;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pulls).toBe(2);
    expect(local().getProject()).toEqual(expectedLocal);expect(local().getHistorySnapshot()).toEqual(undo);expect(local().getHistoryRedoSnapshot()).toEqual(redo);
    expect(local().getHistoryEpoch()).toBe(epoch);expect(main()).toEqual(expectedMain);
    expect(useProjectStore.getState()).toMatchObject({filePath:aPath,sessionIdentityUnverified:true});
    expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);expect(sentHistoryReports.length).toBe(reports);
  });

  it('keeps compatible main-only history at a verified Save promotion after trimming the stale redo shadow',async()=>{
    const {first,second,actualRedo}=await stageDiscardedRedo();
    await promoteSameDocumentWithShadows();
    const expectedMain=structuredClone(main()), epoch=local().getHistoryEpoch(), reports=sentHistoryReports.length;
    await sync.flushPending();
    expect(pulls).toBe(2);
    expect(local().getHistoryEpoch()).toBe(epoch);
    expect(adoptedIds()).toEqual([first,second]);expect(adoptedRedoIds()).toEqual([]);
    expect(local().getProject()).toEqual(expectedMain.data);expect(main().mainHistory).toEqual(expectedMain.mainHistory);
    expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
    expect(sentHistoryReports.length).toBe(reports+1);
    expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);
    expect(invoke('editor:redo',2,actualRedo)).toMatchObject({success:true});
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
    useTimelineStore.getState().redo();
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    const liveController = local();
    const { hasHardMainHistoryFailure } = await import('../../renderer/store/main-history-authority');
    const { EditorController } = await import('../../shared/editor/controller');
    const { restoreRecoverySnapshot } = await import('../../renderer/hooks/useRecovery');
    expect(hasHardMainHistoryFailure(liveController)).toBe(true);
    expect(hasHardMainHistoryFailure(new EditorController())).toBe(false);
    const save=vi.fn(), open=vi.fn(), autosave=vi.fn(async (..._args: unknown[])=>({success:false})), recoveryClear=vi.fn();
    vi.stubGlobal('window',{palmier:{project:{save,open,autosave,recoveryClear}}});
    const { flushPendingEditorSync } = await import('../../renderer/hooks/useEditorSync');
    // There is no delegate during a hook remount. The actual store fallback
    // and file actions must preserve this controller even in that gap.
    sync.dispose();
    await expect(flushPendingEditorSync()).rejects.toThrow(/sync/i);
    useTimelineStore.getState().undo();
    useTimelineStore.getState().redo();
    expect(local().getHistorySnapshot()).toEqual(expectedUndo);
    expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
    await expect(useProjectStore.getState().save()).rejects.toThrow(/sync.*history/i);
    await expect(useProjectStore.getState().openExisting()).rejects.toThrow(/sync.*history/i);
    useProjectStore.getState().createNew();
    const recovered = createEmptyProject('Recovered orphan');
    expect(await restoreRecoverySnapshot({recoveryId:'stale-orphan',snapshot:{
      savedAt:new Date().toISOString(),projectFilePath:bPath,projectName:recovered.name,data:JSON.stringify(recovered),
    }})).toBe('not-applied');
    expect(local()).toBe(liveController);
    expect(local().getProject()).toEqual(expectedLocal);
    expect(useProjectStore.getState()).toMatchObject({filePath:aPath,sessionIdentityUnverified:true});
    expect(save).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
    expect(autosave.mock.calls.length).toBeGreaterThan(0);
    expect(autosave.mock.calls.every(call=>call[1]===null && typeof call[3]==='string')).toBe(true);
    expect(recoveryClear).not.toHaveBeenCalled();
    // The new sync mount may not revive the unverified controller as an
    // authored winner merely because a new history counter advances.
    useProjectStore.setState({sessionIdentityUnverified:false});
    sync=mountSync(); await sync.ready;
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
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
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
    await expect(useProjectStore.getState().save()).rejects.toThrow(/sync.*history/i);
    await expect(useProjectStore.getState().openExisting()).rejects.toThrow(/sync.*history/i);
    expect(save).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
  });


  it('preserves the latest retained-only branch as a separate unsaved recovery across reload of the same live session', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-hard-branch-'));
    const original = await fs.readFile(aPath,'utf8');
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
      recoveryClear: (id?: string, data?: string, filePath?: string | null) => invoke('project:recovery-clear', 1, id, data, filePath),
    } }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    let stopAutosave: (()=>void) | undefined;
    try {
      await stageDiscardedRedo(true);
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(firstWrite).toBeDefined();
      expect(useProjectStore.getState().undoRefusal).toMatch(/keep this window open/i);
      expect(await firstWrite).toMatchObject({success:true});
      // The actual workspace autosave subscription and mirror share the
      // checkpoint identity: it must not issue ordinary live autosaves.
      const { startAutosave } = await import('../../renderer/hooks/useAutosave');
      stopAutosave = startAutosave(local(),50);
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

      stopAutosave(); stopAutosave=undefined;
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
      expect(await invoke('project:recovery-clear',1,undefined,JSON.stringify({...local().getProject(),name:'Main A'}),aPath)).toMatchObject({success:true});
      expect(await fs.readFile(checkpointPath,'utf8')).toBe(preserved);
      expect(await invoke('project:recovery-check',1)).toMatchObject({hasRecovery:true,recoveryId:found.recoveryId});

      // Restoration remains explicit and is an unsaved project, never a
      // silent overwrite of the original on-disk path.
      const { restoreRecoverySnapshot } = await import('../../renderer/hooks/useRecovery');
      expect(await restoreRecoverySnapshot(found)).toBe('restored');
      expect(local().getProject().timeline.tracks.some(t=>t.name==='Retained only after hard conflict')).toBe(true);
      expect(useProjectStore.getState()).toMatchObject({ filePath:null, hasUnsavedChanges:true });
      await sync.flushPending();
      expect(main().filePath).toBeNull();
      expect(main().data.timeline.tracks.some(t=>t.name==='Retained only after hard conflict')).toBe(true);
      expect(await fs.readFile(aPath,'utf8')).toBe(original);
      expect(await invoke('project:recovery-check',1)).toEqual({hasRecovery:false});
    } finally {
      releaseFirst();
      stopAutosave?.();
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

  it('discards a real prepared token held across a hard history failure without committing it', async () => {
    const gate=deferred(), reached=deferred();
    let prepared: ProjectOpenPreparedResult | undefined;
    const open=vi.fn(async (baseline: ProjectOpenBaseline)=>{
      prepared=await invoke('project:open',1,baseline) as ProjectOpenPreparedResult;
      reached.resolve(); await gate.promise; return prepared;
    });
    const commitOpen=vi.fn((token:string)=>Promise.resolve(invoke('project:commit-open',1,token)));
    const discardOpen=vi.fn((token:string)=>Promise.resolve(invoke('project:discard-open',1,token)));
    vi.stubGlobal('window',{palmier:{project:{open,commitOpen,discardOpen}}});
    const opening=useProjectStore.getState().openExisting().then(()=>null,error=>error);
    try {
      await vi.waitFor(()=>expect(mocks.dialogs).toHaveLength(1));
      mocks.dialogs.shift()!({canceled:false,filePaths:[bPath]});
      await reached.promise;
      expect(prepared).toMatchObject({success:true});
      if (!prepared?.success) throw new Error('Expected a real prepared token');
      expect(main().filePath).toBe(aPath);
      expect(mocks.recent).toEqual([]);
      await stageDiscardedRedo(true);
      const expectedLocal=structuredClone(local().getProject());
      const expectedUndo=local().getHistorySnapshot(), expectedRedo=local().getHistoryRedoSnapshot();
      const localEpoch=local().getHistoryEpoch(), mainEpoch=session.controller.getHistoryEpoch();
      const expectedMain=structuredClone(main()), reports=sentHistoryReports.length;
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
      gate.resolve();
      expect(String(await opening)).toMatch(/sync.*history/i);
      expect(commitOpen).not.toHaveBeenCalled();
      expect(discardOpen).toHaveBeenCalledTimes(1);
      expect(discardOpen).toHaveBeenCalledWith(prepared.openToken);
      expect(await discardOpen.mock.results[0]!.value).toMatchObject({success:true});
      expect(local().getProject()).toEqual(expectedLocal);
      expect(local().getHistorySnapshot()).toEqual(expectedUndo);
      expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
      expect(local().getHistoryEpoch()).toBe(localEpoch);
      expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,hasUnsavedChanges:true,sessionIdentityUnverified:true});
      expect(main()).toEqual(expectedMain);
      expect(mocks.recent).toEqual([]);
      expect(sentHistoryReports.length).toBe(reports);
      expect(pushes).toHaveLength(0); expect(pathReports).toHaveLength(0);
    } finally {
      gate.resolve();
      for (const resolve of mocks.dialogs.splice(0)) resolve({canceled:true,filePaths:[]});
      await opening;
    }
  });

  it.each(['write','confirm'] as const)('keeps dirty local work when a real Save %s reply arrives after a hard history failure', async phase=>{
    await settleInitialCursor();
    const gate=deferred(), reached=deferred();
    let captured: Project | undefined;
    let written: unknown, confirmation: unknown;
    const save=vi.fn(async (json:string,filePath?:string,witness?: ProjectSaveWitness | null)=>{
      captured=JSON.parse(json) as Project;
      written=await invoke('project:save',1,json,filePath,witness);
      if (phase==='write') { reached.resolve(); await gate.promise; }
      return written;
    });
    const setSessionPath=vi.fn(async (filePath:string | null, options?:ProjectPathReportOptions)=>{
      const result=await invoke('project:set-session-path',1,filePath,options);
      if (options?.saveReceipt==='confirm') {
        confirmation=result;
        if (phase==='confirm') { reached.resolve(); await gate.promise; }
      }
      return result;
    });
    const recoveryClear=vi.fn(async()=>({success:true}));
    vi.stubGlobal('window',{palmier:{project:{save,setSessionPath,recoveryClear}}});
    const oldConfirmedRevision=useProjectStore.getState().confirmedSavePathRevision;
    const saving=useProjectStore.getState().save().then(()=>null,error=>error);
    try {
      await reached.promise;
      expect(written).toMatchObject({success:true,path:aPath,sessionPathReceipt:expect.any(Number)});
      if (phase==='confirm') expect(confirmation).toMatchObject({success:true,filePath:aPath,sessionPathReceipt:expect.any(Number)});
      expect(JSON.parse(await fs.readFile(aPath,'utf8'))).toEqual(captured);
      expect(mocks.recent).toEqual([aPath]);
      await stageDiscardedRedo(true);
      const expectedLocal=structuredClone(local().getProject());
      const expectedUndo=local().getHistorySnapshot(), expectedRedo=local().getHistoryRedoSnapshot();
      const localEpoch=local().getHistoryEpoch(), mainEpoch=session.controller.getHistoryEpoch();
      const expectedMain=structuredClone(main()), reports=sentHistoryReports.length;
      expect(captured?.timeline.tracks).not.toEqual(expectedLocal.timeline.tracks);
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,hasUnsavedChanges:true,sessionIdentityUnverified:true});
      const beforeLateCalls=setSessionPath.mock.calls.length;
      gate.resolve();
      expect(String(await saving)).toMatch(/file was written.*sync.*history/i);
      expect(local().getProject()).toEqual(expectedLocal);
      expect(local().getHistorySnapshot()).toEqual(expectedUndo);
      expect(local().getHistoryRedoSnapshot()).toEqual(expectedRedo);
      expect(local().getHistoryEpoch()).toBe(localEpoch);
      expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,hasUnsavedChanges:true,sessionIdentityUnverified:true,confirmedSavePathRevision:oldConfirmedRevision});
      expect(recoveryClear).not.toHaveBeenCalled();
      expect(setSessionPath.mock.calls).toHaveLength(beforeLateCalls); // no late promotion or repair
      expect(beforeLateCalls).toBe(phase==='write'?0:1);
      expect(main()).toEqual(expectedMain);
      expect(JSON.parse(await fs.readFile(aPath,'utf8'))).toEqual(captured); // no disk rollback claim
      expect(sentHistoryReports.length).toBe(reports);
      expect(pushes).toHaveLength(0); expect(pathReports).toHaveLength(0);
    } finally { gate.resolve(); await saving; }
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


  it('does not reuse old history after a known B-to-A path crossing at the same epoch', async () => {
    await mainEdit('Main edit');
    keepPathTag = bPath;
    const p = peerCursor();
    await sibling(p,bPath); await sibling(p,aPath); await sync.flushPending();
    acceptedWithoutStaleWrite();
    expect(local().canUndo()).toBe(false);
  });
});
