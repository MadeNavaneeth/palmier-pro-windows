import type { ProjectSaveWitness } from '../../shared/types/project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Project, type ProjectPathReportOptions } from '../../shared/types/project';
import { carriesAuthoredChange } from '../../shared/editor/controller';
import { useProjectStore } from '../../renderer/store/project';
import { useTimelineStore } from '../../renderer/store/timeline';
import { createEditorSync, type EditorSync } from '../../renderer/hooks/useEditorSync';
import { addWindow, createSession, removeWindow, resetSessions, type Session, type SessionWindow } from '../sessions';
import { markSessionDocumentSwitch, recordSessionProjectPath } from '../session-project-path';
import { drainWrites } from '../services/project-writer';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
const state = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), savePath: null as string | null }));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: Handler) => state.handlers.set(name, handler) },
  app: { getPath: () => os.tmpdir() },
  dialog: { showSaveDialog: async () => {
    if (state.savePath === null) throw new Error('Unexpected Save As');
    return { canceled: false, filePath: state.savePath };
  } },
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null },
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));
vi.mock('../services/recent-projects', () => ({
  loadRecentProjects: () => [], recordRecentProject: () => undefined,
}));

const { attachSessionEditorPush, registerEditorSyncHandlers } = await import('./editor-sync');
const { registerProjectHandlers } = await import('./project');

function invoke(channel: string, id: number, ...args: unknown[]): unknown {
  const handler = state.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  return handler({ sender: { id } }, ...args);
}

let dir: string, aPath: string, bPath: string, cPath: string, session: Session;
let sync: EditorSync;
let mountTestSync: () => EditorSync;
let refusedHistoryReports = 0;
const historyRequests: Array<{ direction: string; entryId: number | undefined }> = [];
let listener: ((payload: unknown, metadata?: unknown) => void) | undefined;
let holdIncoming = false;
let legacyIdentity: 'full' | 'without-provenance' | 'untagged' = 'full';
const heldIncoming: Array<{ payload: unknown; metadata: unknown }> = [];
const events: Array<{ name: string; metadata: Record<string, unknown> }> = [];
const pushes: string[] = [];
let refuseAuthoredPush = false;
let nextPushReply: Promise<{success:false;error:string}>|undefined;
const attemptedPaths: Array<string | null> = [];
const pathReports: Array<string | null> = [];
const initial = () => useTimelineStore.getState().controller;

function win(id: number): SessionWindow {
  return { id, isDestroyed: () => false, send: (channel, payload, metadata) => {
    if (id === 1 && channel === 'editor:apply-from-main') {
      events.push({ name: JSON.parse(String(payload)).name, metadata: metadata as Record<string, unknown> });
      if (holdIncoming) heldIncoming.push({ payload, metadata });
      else if (legacyIdentity !== 'full' && (metadata as {source?:unknown})?.source === 'renderer') {
        const legacy={...(metadata as Record<string,unknown>)};
        delete legacy.sessionPathLineage; delete legacy.sessionPathSavePromotion; delete legacy.sessionPathReplacementLineage;
        listener?.(payload,legacyIdentity==='untagged'?{source:'renderer',sequence:legacy.sequence}:legacy);
      } else listener?.(payload, metadata);
    }
  } };
}

function main() {
  return invoke('editor:get-state', 1) as { success: boolean; data: Project; filePath: string | null; documentEpoch: number; sequence?: number; sessionPathReceipt: number; sessionPathKnown: boolean; sessionPathLineage?: number; sessionPathSavePromotion?: true; sessionPathReplacementLineage?: true; mainHistory: {undo:number[];redo:number[]} };
}

function mainSwitch(name: string, filePath: string): void {
  session.controller.loadProject(createEmptyProject(name));
  markSessionDocumentSwitch(session, filePath);
}

async function waitMainSwitch(filePath: string) {
  await vi.waitFor(() => expect(events.some(e => e.metadata.source === 'main' && e.metadata.filePath === filePath)).toBe(true));
}

beforeEach(async () => {
  resetSessions();
  state.handlers.clear(); events.length = 0; pushes.length = 0; pathReports.length = 0; attemptedPaths.length=0; refuseAuthoredPush=false; nextPushReply=undefined;
  refusedHistoryReports=0; historyRequests.length=0;
  state.savePath=null; holdIncoming=false; legacyIdentity='full'; heldIncoming.length=0;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-cursor-document-'));
  aPath = path.join(dir, 'a.vproj'); bPath = path.join(dir, 'b.vproj'); cPath = path.join(dir, 'c.vproj');
  await Promise.all([[aPath, 'A'], [bPath, 'B'], [cPath, 'C']].map(([file, name]) =>
    fs.writeFile(file!, JSON.stringify(createEmptyProject(name!)), 'utf8')));
  session = createSession(); session.controller.loadProject(createEmptyProject('A'));
  recordSessionProjectPath(session, aPath);
  addWindow(session.id, win(1)); addWindow(session.id, win(2));
  registerEditorSyncHandlers(); registerProjectHandlers(); attachSessionEditorPush(session);
  const local = initial();
  local.loadProject(main().data); useTimelineStore.getState().syncFromController();
  useProjectStore.setState({ name:'A', filePath:aPath, isLoaded:true, hasUnsavedChanges:false, sessionIdentityUnverified:false, documentSwitchRevision:0, confirmedSavePathRevision:0, openCoordinator:null, droppedSync:null, undoRefusal:null });
  vi.stubGlobal('window', { palmier: {
    project: {
      save: (json: string, p?: string, witness?: ProjectSaveWitness | null) => Promise.resolve(invoke('project:save', 1, json, p, witness)),
      recoveryClear: async () => ({ success: true }),
      setSessionPath: (p: string | null, opts?: ProjectPathReportOptions) => Promise.resolve(invoke('project:set-session-path', 1, p, opts)),
    },
  } });
  mountTestSync = () => createEditorSync({
    controller: local,
    pullSessionState: async () => {
      const m = main();
      return { project: m.data, filePath: m.filePath, documentEpoch: m.documentEpoch, sequence: m.sequence, sessionPathReceipt: m.sessionPathReceipt, sessionPathKnown: m.sessionPathKnown,
        sessionPathLineage:m.sessionPathLineage, sessionPathSavePromotion:m.sessionPathSavePromotion, sessionPathReplacementLineage:m.sessionPathReplacementLineage };
    },
    pushSnapshot: (payload, filePath, history, documentSwitch) => {
      pushes.push(payload);attemptedPaths.push(filePath);
      if(nextPushReply){const reply=nextPushReply;nextPushReply=undefined;return reply;}
      if(refuseAuthoredPush)return Promise.resolve({success:false,error:'transient refusal'});
      return Promise.resolve(invoke('editor:sync-from-renderer', 1, payload, filePath, history, documentSwitch));
    },
    onApply: cb => { listener = cb; return () => { listener = undefined; }; },
    reportSessionPath: (p, opts) => {
      pathReports.push(p);
      return Promise.resolve(invoke('project:set-session-path', 1, p, opts));
    },
    reportHistory: registration => {
      if (refusedHistoryReports > 0) {
        refusedHistoryReports--;
        return Promise.resolve({ success: false });
      }
      return Promise.resolve(invoke('editor:report-history', 1, registration));
    },
    requestMainHistory: (direction, entryId) => {
      historyRequests.push({ direction, entryId });
      return Promise.resolve(invoke('editor:'+direction, 1, entryId));
    },
  });
  sync=mountTestSync();
  await sync.ready;
  // Real local history exists to distinguish adoption from a mere name change.
  local.addTrack('video','Local A editing history');
  await sync.flushPending();
  events.length = 0; pushes.length = 0; pathReports.length = 0;attemptedPaths.length=0;
});
afterEach(async () => {
  sync?.dispose(); listener = undefined; await drainWrites(); resetSessions(); vi.unstubAllGlobals();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('cursor yield preserves authoritative document identity across queues', () => {

  async function promoteSiblingSave(target: string, firstSave = false) {
    const before=main();
    if (firstSave) state.savePath=target;
    const saved=await invoke('project:save',2,JSON.stringify(before.data),firstSave?undefined:target,
      {documentEpoch:before.documentEpoch,sessionPathReceipt:before.sessionPathReceipt}) as {success:boolean;path:string;sessionPathReceipt:number};
    expect(saved).toMatchObject({success:true,path:target,sessionPathReceipt:expect.any(Number)});
    const confirmation=invoke('project:set-session-path',2,target,{expectedRevision:saved.sessionPathReceipt,saveReceipt:'confirm'}) as {success:boolean;filePath:string;sessionPathReceipt:number};
    expect(confirmation).toMatchObject({success:true,filePath:target,sessionPathReceipt:expect.any(Number)});
    const after=main();
    expect(after.filePath).toBe(target);
    expect(after.documentEpoch).toBe(before.documentEpoch);
    expect(after.sessionPathReceipt).toBeGreaterThan(before.sessionPathReceipt);
    expect(after.sessionPathLineage).toBe(before.sessionPathLineage);
    expect(after.sessionPathSavePromotion).toBe(true);
    expect(JSON.parse(await fs.readFile(target,'utf8'))).toEqual(before.data);
    return after;
  }

  async function sendSiblingView(filePath:string|null, replacement?:true) {
    const peer=structuredClone(main().data);
    peer.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(peer),filePath,undefined,replacement)).toMatchObject({success:true});
  }

  it.each([
    {first:true,pending:false}, {first:true,pending:true},
    {first:false,pending:false}, {first:false,pending:true},
  ])('preserves actual local history through verified sibling Save promotion first=$first pending=$pending',async({first,pending})=>{
    const local=initial();
    if(first){
      useProjectStore.getState().createNew();
      await sync.flushPending();
      expect(main()).toMatchObject({filePath:null,sessionPathReplacementLineage:true});
      local.addTrack('video','Real new project history');
      await sync.flushPending();
    }
    // Pin both live undo and redo, not only the history epoch number.
    local.addTrack('video','Temporary redo');expect(local.undo()).toBe(true);await sync.flushPending();
    const before=main(), epoch=local.getHistoryEpoch(), revision=local.getHistoryRevision();
    const undo=local.getHistorySnapshot(), redo=local.getHistoryRedoSnapshot();
    expect(undo.some(e=>e.kind==='local')).toBe(true);expect(redo.length).toBeGreaterThan(0);
    const localDocumentSwitch=useProjectStore.getState().documentSwitchRevision;
    pushes.length=0;pathReports.length=0;attemptedPaths.length=0;events.length=0;
    vi.useFakeTimers();
    try{
      if(pending)local.setPlayhead(local.getProject().timeline.playheadFrame+1);
      const after=await promoteSiblingSave(bPath,first);
      expect(after.sessionPathLineage).toBe(before.sessionPathLineage);
      await sendSiblingView(bPath);await sync.flushPending();
      expect(local.getHistoryEpoch()).toBe(epoch);
      expect(local.getHistoryRevision()).toBe(revision);
      expect(local.getHistorySnapshot()).toEqual(undo);
      expect(local.getHistoryRedoSnapshot()).toEqual(redo);
      expect(local.getProject()).toEqual(main().data);
      expect(useProjectStore.getState()).toMatchObject({filePath:bPath,documentSwitchRevision:localDocumentSwitch,sessionIdentityUnverified:false});
      expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);
      expect(events.at(-1)?.metadata).toMatchObject({sessionPathLineage:before.sessionPathLineage,sessionPathSavePromotion:true,sessionPathReceipt:after.sessionPathReceipt});
      // The retained history is actually usable at the promoted path.
      useTimelineStore.getState().undo();
      expect(local.getHistorySnapshot()).toHaveLength(undo.length-1);
      await sync.flushPending();
      expect(main().filePath).toBe(bPath);
      expect(local.getProject()).toEqual(main().data);
    }finally{vi.useRealTimers();}
  });

  it.each([
    {samePath:false,pending:false}, {samePath:false,pending:true},
    {samePath:true,pending:false}, {samePath:true,pending:true},
  ])('clears old history for an actual identical-byte renderer document replacement samePath=$samePath pending=$pending',async({samePath,pending})=>{
    const local=initial(),before=main(),epoch=local.getHistoryEpoch(),target=samePath?aPath:bPath;
    expect(local.canUndo()).toBe(true);
    vi.useFakeTimers();
    try{
      if(pending)local.setPlayhead(local.getProject().timeline.playheadFrame+1);
      await sendSiblingView(target,true);
      expect(main().documentEpoch).toBe(before.documentEpoch);
      expect(main().sessionPathLineage).not.toBe(before.sessionPathLineage);
      expect(main().sessionPathReplacementLineage).toBe(true);
      expect(main().sessionPathSavePromotion).toBeUndefined();
      await sync.flushPending();
      expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);expect(local.canUndo()).toBe(false);expect(local.canRedo()).toBe(false);
      expect(local.getProject()).toEqual(main().data);
      expect(useProjectStore.getState()).toMatchObject({filePath:target,sessionIdentityUnverified:false});
      expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);
    }finally{vi.useRealTimers();}
  });


  it.each([false,true] as const)('still clears receiver history on an actual same-path main document switch pending=%s',async pending=>{
    const local=initial(), before=main(), epoch=local.getHistoryEpoch();
    vi.useFakeTimers();
    try{
      if(pending)local.setPlayhead(local.getProject().timeline.playheadFrame+1);
      session.controller.loadProject(structuredClone(before.data));
      markSessionDocumentSwitch(session,aPath);
      await vi.advanceTimersByTimeAsync(30);
      await sendSiblingView(aPath);
      await sync.flushPending();
      expect(main().documentEpoch).toBeGreaterThan(before.documentEpoch);
      expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(local.canUndo()).toBe(false);expect(local.canRedo()).toBe(false);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,sessionIdentityUnverified:false});
      expect(local.getProject()).toEqual(main().data);
      expect(pushes).toHaveLength(0);
    }finally{vi.useRealTimers();}
  });

  it.each([false,true] as const)('retains proven same-lineage chained Save promotions and rejects a delayed older receipt pending=%s',async pending=>{
    const local=initial(), before=main(), epoch=local.getHistoryEpoch(), undo=local.getHistorySnapshot();
    vi.useFakeTimers();
    try{
      if(pending)local.setPlayhead(local.getProject().timeline.playheadFrame+1);
      holdIncoming=true;
      const first=await promoteSiblingSave(bPath);await sendSiblingView(bPath);
      expect(heldIncoming).toHaveLength(1);
      holdIncoming=false;
      const next=await promoteSiblingSave(cPath);await sendSiblingView(cPath);
      expect(next.sessionPathLineage).toBe(before.sessionPathLineage);
      expect(next.sessionPathReceipt).toBeGreaterThan(first.sessionPathReceipt);
      await sync.flushPending();
      expect(local.getHistoryEpoch()).toBe(epoch);expect(local.getHistorySnapshot()).toEqual(undo);
      expect(useProjectStore.getState()).toMatchObject({filePath:cPath,sessionIdentityUnverified:false});
      const delayed=heldIncoming.shift()!;listener?.(delayed.payload,delayed.metadata);await sync.flushPending();
      expect(local.getHistorySnapshot()).toEqual(undo);expect(local.getHistoryEpoch()).toBe(epoch);
      expect(useProjectStore.getState().filePath).toBe(cPath);expect(main().filePath).toBe(cPath);
      expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);
    }finally{holdIncoming=false;vi.useRealTimers();}
  });

  it.each([false,true] as const)('does not preserve history across a missed same-path replacement followed by real Save pending=%s',async pending=>{
    const local=initial(),before=main(),epoch=local.getHistoryEpoch();
    vi.useFakeTimers();
    try{
      if(pending)local.setPlayhead(local.getProject().timeline.playheadFrame+1);
      holdIncoming=true;await sendSiblingView(aPath,true);
      expect(heldIncoming).toHaveLength(1);
      const replaced=main();
      expect(replaced.sessionPathLineage).not.toBe(before.sessionPathLineage);
      holdIncoming=false;const saved=await promoteSiblingSave(bPath);await sendSiblingView(bPath);
      expect(saved).toMatchObject({sessionPathReplacementLineage:true,sessionPathSavePromotion:true,sessionPathLineage:replaced.sessionPathLineage});
      await sync.flushPending();
      expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);expect(local.canUndo()).toBe(false);
      expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
      const delayed=heldIncoming.shift()!;listener?.(delayed.payload,delayed.metadata);await sync.flushPending();
      expect(useProjectStore.getState().filePath).toBe(bPath);expect(local.canUndo()).toBe(false);
      expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);
    }finally{holdIncoming=false;vi.useRealTimers();}
  });

  it.each(['without-provenance','untagged'] as const)('requires actual confirmed provenance, including a verified fallback pull (%s)',async mode=>{
    const local=initial(),epoch=local.getHistoryEpoch(),undo=local.getHistorySnapshot();
    vi.useFakeTimers();
    try{
      local.setPlayhead(local.getProject().timeline.playheadFrame+1);
      await promoteSiblingSave(bPath);
      legacyIdentity=mode;await sendSiblingView(bPath);await sync.flushPending();
      expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
      if(mode==='without-provenance'){
        // The incomplete paired tag supplies no actual Save proof.
        expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);expect(local.canUndo()).toBe(false);
      }else{
        // Missing paired identity forces the real authoritative pull,
        // which includes the main-owned confirmed Save provenance.
        expect(local.getHistoryEpoch()).toBe(epoch);expect(local.getHistorySnapshot()).toEqual(undo);
      }
      expect(pushes).toHaveLength(0);expect(pathReports).toHaveLength(0);
    }finally{legacyIdentity='full';vi.useRealTimers();}
  });

  it.each(['B', 'A', 'same-path-B'] as const)(
    'uses the accepted sibling identity %s rather than the earlier announcement', async mode => {
      const original = structuredClone(main().data);
      const local = initial(), oldEpoch = local.getHistoryEpoch();
      expect(local.canUndo()).toBe(true);
      local.setPlayhead(42);
      mainSwitch('B', mode === 'same-path-B' ? aPath : bPath);
      await waitMainSwitch(mode === 'same-path-B' ? aPath : bPath);
      const winning = mode === 'A' ? original : structuredClone(main().data);
      winning.timeline.playheadFrame = 20;
      const winningPath = mode === 'B' ? bPath : aPath;
      expect(await invoke('editor:sync-from-renderer', 2, JSON.stringify(winning), winningPath)).toMatchObject({ success:true });
      expect(local.getProject().name).toBe('A');
      await sync.flushPending();
      expect(pushes).toHaveLength(0);
      expect(pathReports).toHaveLength(0);
      expect(main()).toMatchObject({ filePath:winningPath, data:{ name:winning.name } });
      expect(useProjectStore.getState()).toMatchObject({ name:winning.name, filePath:winningPath });
      expect(local.getProject().name).toBe(winning.name);
      expect(local.getHistoryEpoch()).toBeGreaterThan(oldEpoch);
      expect(local.canUndo()).toBe(false);
      const aOriginal = await fs.readFile(aPath, 'utf8');
      const receiptBeforeSave = main().sessionPathReceipt;
      await useProjectStore.getState().save();
      expect(main()).toMatchObject({ filePath:winningPath, sessionPathKnown:true });
      expect(main().sessionPathReceipt).toBeGreaterThan(receiptBeforeSave);
      expect(useProjectStore.getState().filePath).toBe(winningPath);
      expect(JSON.parse(await fs.readFile(winningPath,'utf8')).name).toBe(winning.name);
      if (winningPath !== aPath) expect(await fs.readFile(aPath,'utf8')).toBe(aOriginal);
    },
  );


  it('settles a net-identical authored batch before releasing a guarded crossed document queue', async () => {
    const local = initial(), original = structuredClone(local.getProject());
    local.setPlayhead(42);
    mainSwitch('B', bPath); await waitMainSwitch(bPath);
    const sibling = structuredClone(main().data); sibling.timeline.playheadFrame = 20;
    expect(await invoke('editor:sync-from-renderer', 2, JSON.stringify(sibling), bPath)).toMatchObject({ success:true });
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    vi.setSystemTime(new Date(original.updatedAt));
    try {
      local.addTrack('video','Transient authored edit'); expect(local.undo()).toBe(true);
      local.setPlayhead(original.timeline.playheadFrame);
      expect(local.getProject()).toEqual(original); expect(local.canRedo()).toBe(true);
      await sync.flushPending();
      expect(pushes).toHaveLength(1); expect(JSON.parse(pushes[0]!)).toEqual(original);
      expect(local.canRedo()).toBe(true);
      expect(main()).toMatchObject({filePath:aPath,data:{name:'A'}});
      expect(useProjectStore.getState()).toMatchObject({name:'A',filePath:aPath,sessionIdentityUnverified:false});
      expect(local.getProject()).toEqual(main().data);
      local.addTrack('video','Later authored A edit'); await sync.flushPending();
      const bOriginal = await fs.readFile(bPath,'utf8');
      const receiptBeforeSave = main().sessionPathReceipt;
      await useProjectStore.getState().save();
      expect(main()).toMatchObject({ filePath:aPath, sessionPathKnown:true });
      expect(main().sessionPathReceipt).toBeGreaterThan(receiptBeforeSave);
      expect(useProjectStore.getState().filePath).toBe(aPath);
      expect(JSON.parse(await fs.readFile(aPath,'utf8')).name).toBe('A');
      expect(await fs.readFile(bPath,'utf8')).toBe(bOriginal);
      expect(pathReports).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('keeps exact-echo document identity pending until the newer sibling is accepted', async () => {
    const original = structuredClone(main().data);
    const local = initial(), oldEpoch = local.getHistoryEpoch();
    local.setPlayhead(42);
    session.controller.loadProject(original);
    markSessionDocumentSwitch(session,bPath);
    await waitMainSwitch(bPath);
    expect(useProjectStore.getState().filePath).toBe(aPath);
    const sibling = { ...original,name:'B edited',timeline:{ ...original.timeline,playheadFrame:20 } };
    expect(await invoke('editor:sync-from-renderer', 2, JSON.stringify(sibling), bPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(useProjectStore.getState()).toMatchObject({name:'B edited',filePath:bPath});
    expect(local.getHistoryEpoch()).toBeGreaterThan(oldEpoch);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });

  it('uses a sole sibling accepted changed path even when authored bytes are identical', async () => {
    const original = structuredClone(main().data);
    const local = initial(), oldEpoch = local.getHistoryEpoch();
    local.setPlayhead(42);
    const sibling = { ...original,timeline:{ ...original.timeline,playheadFrame:20 } };
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(useProjectStore.getState()).toMatchObject({name:'A',filePath:bPath});
    expect(local.getHistoryEpoch()).toBeGreaterThan(oldEpoch);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });


  it('preserves the latest live sibling audition flags while clearing old document history', async () => {
    const oldEpoch = initial().getHistoryEpoch();
    initial().setPlayhead(42);
    mainSwitch('B', bPath);
    await waitMainSwitch(bPath);
    const sibling = structuredClone(main().data);
    sibling.timeline.tracks[0]!.soloed = true;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(initial().getHistoryEpoch()).toBeGreaterThan(oldEpoch);
    expect(initial().getProject()).toEqual(main().data);
    expect(initial().getProject().timeline.tracks[0]?.soloed).toBe(true);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
  });

  it('does not authorize a stale document mirror or retry from a view-only review mark', async () => {
    const local=initial();
    local.setPlayhead(42);
    mainSwitch('B',bPath);await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data);sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    const before=local.getProject(), revision=local.getHistoryRevision(), writes=local.getUnhistoryedWrites();
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(local.getUnhistoryedWrites()).toBe(writes);
    refuseAuthoredPush=true;
    // Verified peer B wins the view-only pending batch; no stale send can
    // even reach the (intentionally refusing) transport.
    await sync.flushPending();
    refuseAuthoredPush=false;
    await sync.flushPending();
    expect(pushes).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(local.getProject()).toEqual(main().data);
    expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
  });

  it('yields marks-first pending view state to a newer accepted document without sending A', async () => {
    const local=initial(), before=local.getProject(), rev=local.getHistoryRevision(), writes=local.getUnhistoryedWrites();
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    expect(local.getHistoryRevision()).toBe(rev);
    expect(local.getUnhistoryedWrites()).toBe(writes);
    mainSwitch('B',bPath);await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data);sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    await sync.flushPending();
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(local.getProject()).toEqual(main().data);
    expect(local.getHistorySnapshot()).toEqual([]);
    expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
  });

  it('keeps a same-byte main switch and its path paired when a review mark was pending first', async () => {
    const original=structuredClone(main().data);
    const local=initial(), epoch=local.getHistoryEpoch();
    local.setMarkedRange(10,30);
    session.controller.loadProject(original);markSessionDocumentSwitch(session,bPath);
    await waitMainSwitch(bPath);
    expect(useProjectStore.getState().filePath).toBe(aPath);
    const sibling={...original,timeline:{...original.timeline,playheadFrame:20}};
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
    expect(local.getProject()).toEqual(main().data);
    expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
    expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
  });

  it('does not treat a previously settled net-identical history action as new authorship in a later view-only batch', async () => {
    const local=initial(), original=structuredClone(local.getProject());
    vi.setSystemTime(new Date(original.updatedAt));
    try {
      local.addTrack('video','Transient A edit');
      expect(local.undo()).toBe(true);
      expect(local.getProject()).toEqual(original);
      expect(local.canRedo()).toBe(true);
      await sync.flushPending();
      expect(pushes).toHaveLength(0);

      local.setMarkedRange(10,30);
      mainSwitch('B',bPath); await waitMainSwitch(bPath);
      const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
      expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
      await sync.flushPending();
      expect(pushes).toHaveLength(0);
      expect(pathReports).toHaveLength(0);
      expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
      expect(local.getProject()).toEqual(main().data);
      expect(local.canRedo()).toBe(false);
      expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
    } finally {vi.useRealTimers();}
  });


  it.each(['undo','redo'] as const)('does not turn later review marks into stale authored work after delegated whole-group %s', async direction => {
    const local=initial();
    // A sole live window receives a real grouped main publication; the
    // newly joined sibling subsequently participates in the same session.
    removeWindow(2);
    session.controller.addTrack('video','Grouped main first');
    session.controller.addTrack('video','Grouped main second');
    const group=main().mainHistory.undo;
    expect(group).toHaveLength(2);
    await vi.waitFor(()=>expect(local.undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group}));
    addWindow(session.id,win(2));

    useTimelineStore.getState().undo();
    await vi.waitFor(()=>{
      expect(local.redoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
      expect(main().mainHistory).toEqual({undo:[],redo:[...group].reverse()});
      expect(local.getProject()).toEqual(main().data);
    });
    if(direction==='redo'){
      useTimelineStore.getState().redo();
      await vi.waitFor(()=>{
        expect(local.undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
        expect(main().mainHistory).toEqual({undo:group,redo:[]});
        expect(local.getProject()).toEqual(main().data);
      });
    }
    events.length=0; pushes.length=0; attemptedPaths.length=0; pathReports.length=0;
    const before=local.getProject(), rev=local.getHistoryRevision(), writes=local.getUnhistoryedWrites();
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    expect(local.getHistoryRevision()).toBe(rev);
    expect(local.getUnhistoryedWrites()).toBe(writes);
    mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    await sync.flushPending();
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(local.getProject()).toEqual(main().data);
    expect(local.canUndo()).toBe(false);
    expect(local.canRedo()).toBe(false);
    expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false});
  });


  async function prepareRealMainGroup(direction: 'undo' | 'redo' = 'undo') {
    const local=initial();
    removeWindow(2);
    session.controller.addTrack('video','Grouped main first');
    session.controller.addTrack('video','Grouped main second');
    const group=main().mainHistory.undo;
    expect(group).toHaveLength(2);
    await vi.waitFor(()=>expect(local.undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group}));
    addWindow(session.id,win(2));
    if(direction==='redo'){
      useTimelineStore.getState().undo();
      await vi.waitFor(()=>{
        expect(local.redoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
        expect(main().mainHistory).toEqual({undo:[],redo:[...group].reverse()});
      });
    }
    historyRequests.length=0;
    return {local,group};
  }

  async function crossToBWithPendingView() {
    initial().setPlayhead(42);
    mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
  }

  it.each(['undo','redo'] as const)('does not turn failed group %s report/restore into new local authorship', async direction => {
    const {local,group}=await prepareRealMainGroup(direction);
    const revision=local.getHistoryRevision();
    refusedHistoryReports=3;
    useTimelineStore.getState()[direction]();
    await vi.waitFor(()=>expect(useProjectStore.getState().undoRefusal).toContain('grouped step was left unchanged'));
    expect(historyRequests).toHaveLength(0);
    expect(local.getHistoryRevision()).toBe(revision+2);
    expect(direction==='undo'?local.undoOrigin():local.redoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
    pushes.length=0; pathReports.length=0;
    local.setMarkedRange(10,30);
    mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    await sync.flushPending();
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(local.getProject()).toEqual(main().data);
  });

  it('refuses a guarded main group undo rather than renewing an invalidated author witness', async () => {
    const {local,group}=await prepareRealMainGroup();
    await crossToBWithPendingView();
    local.addTrack('video','Genuine transient A edit');
    useTimelineStore.getState().undo(); // genuine local authored history action
    expect(local.undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const attempts=pushes.length,revision=local.getHistoryRevision();
    expect(attempts).toBeGreaterThan(0);
    refuseAuthoredPush=false;
    // Same changed-path receipt used by the existing retry tests: the old
    // A proof cannot authorize its bytes under a different file identity.
    useProjectStore.setState({filePath:cPath});
    useTimelineStore.getState().undo();
    expect(useProjectStore.getState().undoRefusal).toMatch(/identity is not verified/i);
    expect(historyRequests).toHaveLength(0);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(local.undoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
    const before=local.getProject();
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(attempts);
    expect(pathReports).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
  });

  it.each(['undo','redo'] as const)('does not reauthorize a stale view-only mirror through a main group %s after a guarded remount', async direction => {
    const {local,group}=await prepareRealMainGroup(direction);
    await crossToBWithPendingView();
    sync.dispose();
    sync=mountTestSync();
    await sync.ready;
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    const revision=local.getHistoryRevision();
    // If delegation wrongly starts, report refusal causes a pure split/
    // restore and would otherwise advance the attempted-author counter.
    refusedHistoryReports=3;
    useTimelineStore.getState()[direction]();
    expect(useProjectStore.getState().undoRefusal).toMatch(/identity is not verified/i);
    expect(historyRequests).toHaveLength(0);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(direction==='undo'?local.undoOrigin():local.redoOrigin()).toMatchObject({origin:'main',mainEntryIds:group});
    const before=local.getProject();
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
  });

  it('settles a verified pending view without replaying its refused main history press', async () => {
    const {local}=await prepareRealMainGroup();
    await crossToBWithPendingView();
    useTimelineStore.getState().undo();
    await vi.waitFor(()=>expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false));
    expect(local.getProject()).toEqual(main().data);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(historyRequests).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    expect(pathReports).toHaveLength(0);
    expect(local.canUndo()).toBe(false);
    expect(useProjectStore.getState().undoRefusal).toMatch(/identity is not verified/i);
  });

  it('still accepts a genuinely authored local undo from the store while identity is guarded', async () => {
    const {local}=await prepareRealMainGroup();
    await crossToBWithPendingView();
    local.addTrack('video','Real local A before undo');
    const revision=local.getHistoryRevision();
    useTimelineStore.getState().undo();
    expect(local.getHistoryRevision()).toBe(revision+1);
    expect(historyRequests).toHaveLength(0);
    await sync.flushPending();
    expect(pushes).toHaveLength(1);
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A'}});
    expect(local.getProject()).toEqual(main().data);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });


  it.each(['main','sibling'] as const)('yields pending review marks to actual same-document %s authored changes', async source => {
    vi.useFakeTimers();
    try {
      const local=initial(), epoch=local.getHistoryEpoch(), revision=local.getHistoryRevision();
      const before=local.getProject();
      local.setMarkedRange(10,30);
      expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
      expect(local.getHistoryRevision()).toBe(revision);
      let entry: number | null = null;
      if(source==='main'){
        session.controller.addTrack('video','Accepted main peer edit');
        entry=session.controller.getUndoEntryId();
        await vi.advanceTimersByTimeAsync(30);
        expect(events.some(e=>e.metadata.source==='main'&&e.metadata.mainEntryId===entry)).toBe(true);
      }else{
        const peer=structuredClone(main().data);
        peer.timeline.tracks[0]!.name='Accepted sibling peer edit';
        peer.timeline.playheadFrame=20;
        expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(peer),aPath)).toMatchObject({success:true});
      }
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
      const accepted=structuredClone(main().data);
      await sync.flushPending();
      expect(pushes).toHaveLength(0);
      expect(pathReports).toHaveLength(0);
      expect(main().data).toEqual(accepted);
      expect(local.getProject()).toEqual(accepted);
      expect(local.getHistoryEpoch()).toBe(epoch);
      if(source==='main')expect(local.undoOrigin()).toMatchObject({origin:'main',mainEntryId:entry});
      else expect(local.getHistoryRevision()).toBe(revision);
      expect(useProjectStore.getState()).toMatchObject({filePath:aPath,sessionIdentityUnverified:false});
    }finally{vi.useRealTimers();}
  });

  it('preserves ordinary local review marks when the same-document peer only moves its cursor', async () => {
    const local=initial(), revision=local.getHistoryRevision();
    local.setMarkedRange(10,30);
    const peer=structuredClone(main().data);peer.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(peer),aPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(pushes).toHaveLength(1);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(main()).toMatchObject({filePath:aPath,data:{timeline:{inFrame:10,outFrame:30}}});
    expect(local.getProject()).toEqual(main().data);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it('keeps genuine same-document local authorship ahead of a queued peer snapshot', async () => {
    const local=initial();
    local.addTrack('video','Genuine A author');
    const peer=structuredClone(main().data);peer.timeline.tracks[0]!.name='Accepted sibling peer edit';
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(peer),aPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(pushes).toHaveLength(1);
    expect(main().data.timeline.tracks.some(t=>t.name==='Genuine A author')).toBe(true);
    expect(local.getProject()).toEqual(main().data);
    expect(useProjectStore.getState()).toMatchObject({filePath:aPath,sessionIdentityUnverified:false});
  });

  it('still sends ordinary review marks when no peer document supersedes them', async () => {
    initial().setMarkedRange(10,30);
    await sync.flushPending();
    expect(pushes).toHaveLength(1);
    expect(main()).toMatchObject({filePath:aPath,data:{timeline:{inFrame:10,outFrame:30}}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it('preserves genuine authored pending work even when the grouped history publishes after notification', async () => {
    const local=initial(), rev=local.getHistoryRevision();
    local.transaction('Genuine A group',()=>{
      local.addTrack('video','First grouped author');
      local.addTrack('video','Second grouped author');
    });
    expect(local.getHistoryRevision()).toBe(rev+1);
    mainSwitch('B',bPath);await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data);sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    await sync.flushPending();
    expect(pushes).toHaveLength(1);
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A'}});
    expect(main().data.timeline.tracks.some(t=>t.name==='Second grouped author')).toBe(true);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it('proves a genuine grouped transaction published after its last notification and retries it', async () => {
    const local=initial();
    local.setPlayhead(42);mainSwitch('B',bPath);await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data);sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    const revision=local.getHistoryRevision();
    local.transaction('Genuine A group',()=>{
      local.addTrack('video','First grouped author');
      local.addTrack('video','Second grouped author');
    });
    expect(local.getHistoryRevision()).toBe(revision+1);
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const count=pushes.length;expect(count).toBeGreaterThan(0);
    refuseAuthoredPush=false;await sync.flushPending();
    expect(pushes).toHaveLength(count+1);
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A'}});
    expect(main().data.timeline.tracks.some(t=>t.name==='Second grouped author')).toBe(true);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it('retries a refused genuine authored batch through Save without requiring another edit or sending a stale cursor', async () => {
    const local=initial();
    local.setPlayhead(42);
    mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    local.addTrack('video','Genuine A retry');
    const authored=structuredClone(local.getProject()), epoch=local.getHistoryEpoch(), revision=local.getHistoryRevision();
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const attemptsBefore=pushes.length;
    expect(attemptsBefore).toBeGreaterThan(0);
    expect(attemptsBefore).toBeLessThanOrEqual(2);
    expect(attemptedPaths).toEqual(Array(attemptsBefore).fill(aPath));
    for(const payload of pushes) expect(JSON.parse(payload)).toEqual(authored);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState()).toMatchObject({filePath:aPath,sessionIdentityUnverified:true});
    expect(local.getProject()).toEqual(authored);
    // Recovery requires no new authored controller event; cursor drift is OK.
    const oldB=await fs.readFile(bPath,'utf8');
    refuseAuthoredPush=false;
    await useProjectStore.getState().save();
    expect(pushes).toHaveLength(attemptsBefore+1);
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A'}});
    expect(useProjectStore.getState()).toMatchObject({filePath:aPath,name:'A',sessionIdentityUnverified:false});
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(pathReports).toHaveLength(0);
    expect(JSON.parse(await fs.readFile(aPath,'utf8'))).toEqual(authored);
    expect(await fs.readFile(bPath,'utf8')).toBe(oldB);
  });

  it('retries the exact refused authored work through a later review mark without requiring a new command', async () => {
    const local=initial();
    local.setPlayhead(42); mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    local.addTrack('video','Genuine A retry');
    const authored=structuredClone(local.getProject()), epoch=local.getHistoryEpoch(), revision=local.getHistoryRevision(), writes=local.getUnhistoryedWrites();
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const attempts=pushes.length;
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThanOrEqual(2);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(authored,local.getProject())).toBe(false);
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(local.getUnhistoryedWrites()).toBe(writes);
    refuseAuthoredPush=false;
    await sync.flushPending();
    expect(pushes).toHaveLength(attempts+1);
    expect(attemptedPaths).toEqual(Array(attempts+1).fill(aPath));
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A',timeline:{inFrame:10,outFrame:30}}});
    expect(local.getProject()).toEqual(main().data);
    expect(main().data.timeline.tracks.some(t=>t.name==='Genuine A retry')).toBe(true);
    expect(pathReports).toHaveLength(0);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it('keeps the genuine author witness when a review mark supersedes its in-flight refused snapshot', async () => {
    const local=initial();
    local.setPlayhead(42); mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data); sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    local.addTrack('video','Genuine A in flight');
    const authored=structuredClone(local.getProject()), epoch=local.getHistoryEpoch(), revision=local.getHistoryRevision(), writes=local.getUnhistoryedWrites();
    let release!: (reply: { success: false; error: string }) => void;
    nextPushReply=new Promise(resolve=>{release=resolve;});
    const flushing=sync.flushPending();
    await vi.waitFor(()=>expect(pushes).toHaveLength(1));
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(authored,local.getProject())).toBe(false);
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(local.getUnhistoryedWrites()).toBe(writes);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    release({success:false,error:'transient refusal'});
    await flushing;
    expect(pushes).toHaveLength(2);
    expect(attemptedPaths).toEqual([aPath,aPath]);
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A',timeline:{inFrame:10,outFrame:30}}});
    expect(local.getProject()).toEqual(main().data);
    expect(main().data.timeline.tracks.some(t=>t.name==='Genuine A in flight')).toBe(true);
    expect(pathReports).toHaveLength(0);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it('keeps a proved refused net-identical authored redo retryable through cursor drift', async () => {
    const local=initial();
    const before=structuredClone(local.getProject());
    local.setPlayhead(42);
    mainSwitch('B',bPath); await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data);sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    vi.setSystemTime(new Date(before.updatedAt));
    try {
      local.addTrack('video','Transient A edit');
      expect(local.undo()).toBe(true);
      local.setPlayhead(before.timeline.playheadFrame);
      expect(local.getProject()).toEqual(before);
      expect(local.canRedo()).toBe(true);
      refuseAuthoredPush=true;
      await expect(sync.flushPending()).rejects.toThrow(/sync/i);
      const attempted=pushes.length;
      expect(attempted).toBeGreaterThan(0);
      expect(attempted).toBeLessThanOrEqual(2);
      local.setPlayhead(90);
      refuseAuthoredPush=false;
      await sync.flushPending();
      expect(pushes).toHaveLength(attempted+1);
      expect(main()).toMatchObject({filePath:aPath,data:{name:'A',timeline:{playheadFrame:90}}});
      expect(local.canRedo()).toBe(true);
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
      expect(pathReports).toHaveLength(0);
    } finally {vi.useRealTimers();}
  });


  async function refuseAuthorBeforeRemount(): Promise<number> {
    await crossToBWithPendingView();
    initial().addTrack('video','Genuine A before remount');
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const attempted=pushes.length;
    expect(attempted).toBeGreaterThan(0);
    expect(attempted).toBeLessThanOrEqual(2);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    refuseAuthoredPush=false;
    return attempted;
  }

  it.each(['unchanged','view-mark'] as const)('retries an exact settled author after remounting the same live controller (%s)',async mode=>{
    const local=initial();
    const attempted=await refuseAuthorBeforeRemount();
    const epoch=local.getHistoryEpoch(),revision=local.getHistoryRevision(),writes=local.getUnhistoryedWrites();
    const before=local.getProject();
    sync.dispose();
    if(mode==='view-mark')local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(local.getUnhistoryedWrites()).toBe(writes);
    sync=mountTestSync();
    await sync.ready;
    expect(initial()).toBe(local);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(pushes).toHaveLength(attempted);
    await sync.flushPending();
    expect(pushes).toHaveLength(attempted+1);
    expect(attemptedPaths).toEqual(Array(attempted+1).fill(aPath));
    expect(main()).toMatchObject({filePath:aPath,data:{name:'A'}});
    expect(main().data.timeline.tracks.some(t=>t.name==='Genuine A before remount')).toBe(true);
    if(mode==='view-mark')expect(main().data.timeline).toMatchObject({inFrame:10,outFrame:30});
    expect(local.getProject()).toEqual(main().data);
    expect(local.getHistoryRevision()).toBe(revision);
    expect(pathReports).toHaveLength(0);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
  });

  it.each(['name','path','replacement'] as const)('refuses remount retry when its exact %s identity changed without a new authored event in the mounted hook',async changed=>{
    const local=initial(), attempted=await refuseAuthorBeforeRemount();
    sync.dispose();
    if(changed==='name')useProjectStore.getState().setName('Different store name');
    else if(changed==='path')useProjectStore.setState({filePath:cPath});
    else {
      local.loadProject(createEmptyProject('Replacement'));
      useTimelineStore.getState().syncFromController();
    }
    sync=mountTestSync();
    await sync.ready;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(attempted);
    const before=local.getProject();
    local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(attempted);
    expect(pathReports).toHaveLength(0);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
  });

  it('does not replay a previous author proof when disposal happens during its outstanding retry',async ()=>{
    const attempted=await refuseAuthorBeforeRemount();
    let release!: (reply:{success:false;error:string})=>void;
    nextPushReply=new Promise(resolve=>{release=resolve;});
    const flushing=sync.flushPending();
    await vi.waitFor(()=>expect(pushes).toHaveLength(attempted+1));
    // The transport outcome is unknown at disposal: there is no settled
    // refusal to hand to the new owner yet.
    sync.dispose();
    sync=mountTestSync();
    await sync.ready;
    release({success:false,error:'late refusal'});
    await flushing;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(attempted+1);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
  });


  it('hands off an exact refused New document with its actual lifecycle marker across remount to Save As',async()=>{
    const local=initial(),oldFile=await fs.readFile(aPath,'utf8');
    useProjectStore.getState().createNew();
    local.addTrack('video','New document edit before refused transport');
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const attempted=pushes.length, epoch=local.getHistoryEpoch(), revision=local.getHistoryRevision();
    expect(attempted).toBeGreaterThan(0);
    expect(main().data.name).toBe('A');
    const preserved=structuredClone(local.getProject());
    refuseAuthoredPush=false;sync.dispose();
    sync=mountTestSync();await sync.ready;
    // Never let a fresh hook seed the unacknowledged document blindly.
    expect(pushes).toHaveLength(attempted);
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    state.savePath=bPath;
    await useProjectStore.getState().save();
    expect(pushes).toHaveLength(attempted+1);
    expect(local.getHistoryEpoch()).toBe(epoch);expect(local.getHistoryRevision()).toBe(revision);
    expect(local.getProject()).toEqual(preserved);
    expect(main()).toMatchObject({filePath:bPath,sessionPathReplacementLineage:true,sessionPathSavePromotion:true});
    expect(main().data).toEqual(preserved);
    expect(JSON.parse(await fs.readFile(bPath,'utf8'))).toEqual(preserved);
    expect(await fs.readFile(aPath,'utf8')).toBe(oldFile);
    expect(useProjectStore.getState()).toMatchObject({filePath:bPath,sessionIdentityUnverified:false,hasUnsavedChanges:false});
  });

  it.each(['name','path'] as const)('does not retry a refused author under a changed %s without a new authored event', async changed => {
    const local=initial();
    local.setPlayhead(42);mainSwitch('B',bPath);await waitMainSwitch(bPath);
    const sibling=structuredClone(main().data);sibling.timeline.playheadFrame=20;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(sibling),bPath)).toMatchObject({success:true});
    local.addTrack('video','Real authored A');
    refuseAuthoredPush=true;
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    const count=pushes.length;
    refuseAuthoredPush=false;
    if(changed==='name') useProjectStore.getState().setName('Different store name');
    else useProjectStore.setState({filePath:cPath});
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(count);
    // A subsequent view-only notification must not manufacture fresh proof
    // from the already attempted author whose path or name witness is stale.
    const before=local.getProject(); local.setMarkedRange(10,30);
    expect(carriesAuthoredChange(before,local.getProject())).toBe(false);
    await expect(sync.flushPending()).rejects.toThrow(/sync/i);
    expect(pushes).toHaveLength(count);
    expect(main()).toMatchObject({filePath:bPath,data:{name:'B'}});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    expect(pathReports).toHaveLength(0);
  });

  it('settles the highest accepted main document after a sibling event', async () => {
    initial().setPlayhead(42);
    mainSwitch('B', bPath);
    await waitMainSwitch(bPath);
    const sibling = structuredClone(main().data);
    sibling.timeline.playheadFrame = 20;
    expect(await invoke('editor:sync-from-renderer', 2, JSON.stringify(sibling), bPath)).toMatchObject({ success:true });
    mainSwitch('C', cPath);
    await waitMainSwitch(cPath);
    await sync.flushPending();
    expect(pushes).toHaveLength(0);
    expect(useProjectStore.getState()).toMatchObject({ name:'C',filePath:cPath });
    expect(initial().getProject().name).toBe('C');
  });
});
