import type { ProjectSaveWitness } from '../../shared/types/project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Project, type ProjectOpenBaseline, type ProjectPathReportOptions } from '../../shared/types/project';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import { useTimelineStore } from '../../renderer/store/timeline';
import { useProjectStore } from '../../renderer/store/project';
import { createEditorSync, type EditorSync } from '../../renderer/hooks/useEditorSync';
import { registerProjectHandlers } from './project';
import { attachSessionEditorPush, registerEditorSyncHandlers } from './editor-sync';
import { addWindow, createSession, removeSession, removeWindow, resetSessions, type Session, type SessionWindow } from '../sessions';
import { markSessionDocumentSwitch, recordSessionProjectPath, sessionPathRevisionOf, takeSessionProjectPathAnnouncement } from '../session-project-path';
import { atomicWriteFile, drainWrites, enqueueWrite, pendingWriteCount } from '../services/project-writer';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
type Result = { success: boolean; filePath?: string | null; data?: string | null; path?: string; openToken?: string; sequence?: number; sessionPathReceipt?: number; error?: string };
const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  dialogs: [] as Array<(result: { canceled: boolean; filePaths: string[] }) => void>,
  recent: [] as string[],
  savePath: null as string | null,
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: Handler) => state.handlers.set(name, handler) },
  dialog: { showOpenDialog: () => new Promise(resolve => state.dialogs.push(resolve)), showSaveDialog: async () => state.savePath === null ? { canceled: true, filePath: undefined } : { canceled: false, filePath: state.savePath } },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
}));
vi.mock('../services/recent-projects', () => ({
  loadRecentProjects: () => state.recent.slice(),
  recordRecentProject: (filePath: string) => state.recent.unshift(filePath),
}));
// The actual IPC, file, controller, session, queue and editor sync are used;
// no agent execution is needed by these project operations.
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const messages: Array<{ payload: string; metadata: Record<string, unknown> }> = [];
let rendererListener: ((payload: unknown, metadata?: unknown) => void) | undefined;
let rendererSync: EditorSync | undefined;
let holdRendererMessages = false;
const pathCalls: Array<{filePath:string|null;options?:ProjectPathReportOptions}> = [];
const saveCalls: Array<{ path: string | undefined; data: Project; main: ReturnType<typeof mainState> }> = [];
const syncCalls: Array<{ data: Project; path: string | null; history?: HistoryRegistration }> = [];

function win(id: number): SessionWindow {
  return { id, isDestroyed: () => false, send: (channel, payload, metadata) => {
    if (id === 1 && channel === 'editor:apply-from-main') {
      messages.push({ payload: String(payload), metadata: metadata as Record<string, unknown> });
      if (!holdRendererMessages) rendererListener?.(payload, metadata);
    }
  } };
}
function invoke(channel: string, senderId: number, ...args: unknown[]): unknown {
  const handler = state.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  return handler({ sender: { id: senderId } }, ...args);
}
function open(senderId = 1, baseline?: { documentEpoch: number; filePath: string | null; data: string }): Promise<Result> {
  const current = mainState(senderId);
  const expected = baseline ?? { documentEpoch: current.documentEpoch, filePath: current.filePath, data: JSON.stringify(current.data) };
  return Promise.resolve(invoke('project:open', senderId, expected) as Result);
}
function pick(filePath: string | null): void {
  const resolve = state.dialogs.shift();
  if (!resolve) throw new Error('Missing picker dialog');
  resolve({ canceled: filePath === null, filePaths: filePath === null ? [] : [filePath] });
}
async function prepare(filePath: string | null, senderId = 1): Promise<Result> {
  const pending = open(senderId);
  pick(filePath);
  return pending;
}
function commit(openToken: string | undefined, senderId = 1): Promise<Result> {
  return Promise.resolve(invoke('project:commit-open', senderId, openToken) as Result);
}
function discard(openToken: string | undefined, senderId = 1): { success: boolean } {
  return invoke('project:discard-open', senderId, openToken) as { success: boolean };
}
function mainState(senderId = 1): { success: boolean; data: Project; filePath: string | null; documentEpoch: number; sequence: number; sessionPathReceipt: number; sessionPathKnown: boolean } {
  return invoke('editor:get-state', senderId) as ReturnType<typeof mainState>;
}
function expectDocument(name: string, filePath: string | null, senderId = 1): void {
  expect(mainState(senderId)).toMatchObject({ success: true, data: { name }, filePath });
}

let dir: string, a: string, b: string, c: string, session: Session;
let previewGate: ReturnType<typeof deferred> | undefined;
let pullPause: { gate: ReturnType<typeof deferred>; reached: ReturnType<typeof deferred> } | undefined;
let receiptPause: { gate: ReturnType<typeof deferred>; reached: ReturnType<typeof deferred> } | undefined;
let previewCalls: string[];
let refuseRendererSync = false;
function switchDocument(name: string, filePath: string | null): void {
  session.controller.loadProject(createEmptyProject(name));
  markSessionDocumentSwitch(session, filePath);
}
beforeEach(async () => {
  resetSessions();
  state.handlers.clear();
  state.dialogs.length = 0;
  state.recent.length = 0;
  state.savePath = null;
  holdRendererMessages = false;
  pathCalls.length = 0;
  messages.length = 0;
  rendererListener = undefined;
  rendererSync = undefined;
  saveCalls.length = 0;
  syncCalls.length = 0;
  previewGate = undefined;
  pullPause = undefined;
  receiptPause = undefined;
  previewCalls = [];
  refuseRendererSync = false;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-prepared-open-'));
  a = path.join(dir, 'a.vproj'); b = path.join(dir, 'b.vproj'); c = path.join(dir, 'c.vproj');
  await fs.writeFile(a, JSON.stringify(createEmptyProject('A')));
  await fs.writeFile(b, JSON.stringify(createEmptyProject('B')));
  await fs.writeFile(c, JSON.stringify(createEmptyProject('C')));
  session = createSession();
  session.controller.loadProject(createEmptyProject('A'));
  recordSessionProjectPath(session, a);
  addWindow(session.id, win(1));
  addWindow(session.id, win(2));
  addWindow(createSession().id, win(3));
  registerProjectHandlers();
  registerEditorSyncHandlers(async project => {
    previewCalls.push(project.name);
    if (previewGate && project.name === 'B') await previewGate.promise;
  });
});
afterEach(async () => {
  previewGate?.resolve();
  rendererSync?.dispose();
  rendererSync = undefined;
  rendererListener = undefined;
  vi.unstubAllGlobals();
  await drainWrites();
  resetSessions();
  await fs.rm(dir, { recursive: true, force: true });
});


async function mountRenderer(): Promise<void> {
  const initial = mainState();
  const local = useTimelineStore.getState().controller;
  local.loadProject(initial.data);
  useTimelineStore.getState().syncFromController();
  useProjectStore.setState({ name: initial.data.name, filePath: initial.filePath,
    isLoaded: true, hasUnsavedChanges: false, sessionIdentityUnverified:false, documentSwitchRevision:0, confirmedSavePathRevision:0, openCoordinator: null, undoRefusal: null,
    droppedSync: null, openRefusal: null });
  const bridge = {
    open: (baseline: ProjectOpenBaseline) => Promise.resolve(invoke('project:open', 1, baseline)),
    commitOpen: (token: string) => Promise.resolve(invoke('project:commit-open', 1, token)),
    discardOpen: (token: string) => Promise.resolve(invoke('project:discard-open', 1, token)),
    save: (json: string, filePath?: string, witness?: ProjectSaveWitness | null) => {
      saveCalls.push({ path: filePath, data: JSON.parse(json) as Project, main: mainState() });
      return Promise.resolve(invoke('project:save', 1, json, filePath, witness));
    },
    setSessionPath: async (filePath: string | null, options?: ProjectPathReportOptions) => {
      pathCalls.push({ filePath, options });
      const result = await Promise.resolve(invoke('project:set-session-path', 1, filePath, options));
      const pause = options?.saveReceipt === 'confirm' ? receiptPause : undefined;
      if (pause) { receiptPause = undefined; pause.reached.resolve(); await pause.gate.promise; }
      return result;
    },
    recoveryClear: async () => ({ success: true }),
  };
  vi.stubGlobal('window', { palmier: { project: bridge } });
  attachSessionEditorPush(session);
  rendererSync = createEditorSync({
    controller: local,
    pullSessionState: async () => {
      const current = mainState();
      const pause = pullPause;
      if (pause) { pullPause = undefined; pause.reached.resolve(); await pause.gate.promise; }
      return { project: current.success ? current.data : null, filePath: current.filePath,
        documentEpoch: current.documentEpoch, sequence: current.sequence, sessionPathReceipt: current.sessionPathReceipt, sessionPathKnown: current.sessionPathKnown };
    },
    pushSnapshot: (payload, filePath, history, documentSwitch) => {
      syncCalls.push({ data: JSON.parse(payload) as Project, path: filePath, history });
      if(refuseRendererSync)return Promise.resolve({success:false,error:'transient refusal'});
      return Promise.resolve(invoke('editor:sync-from-renderer', 1, payload, filePath, history, documentSwitch));
    },
    onApply: listener => { rendererListener = listener; return () => { rendererListener = undefined; }; },
    reportHistory: (registration: HistoryRegistration) => Promise.resolve(invoke('editor:report-history', 1, registration)),
    reportSessionPath: bridge.setSessionPath,
  });
  await rendererSync.ready;
}

describe('real picker renderer transaction', () => {
  it('preserves a newly available local redo even when edits return to the same bytes while the picker is open', async () => {
    await mountRenderer();
    const local = useTimelineStore.getState().controller;
    const revision = local.getHistoryRevision();
    const outcome = useProjectStore.getState().openExisting().catch(error => error);
    try {
      await vi.waitFor(() => expect(state.dialogs).toHaveLength(1));
      local.addTrack('video','Then undo');
      expect(local.undo()).toBe(true);
      expect(local.getHistoryRevision()).toBeGreaterThan(revision);
      expect(local.canRedo()).toBe(true);
      await rendererSync!.flushPending();
      pick(b);
      expect(String(await outcome)).toContain('current project changed');
      expect(local.canRedo()).toBe(true);
      expectDocument('A',a);
      expect(useProjectStore.getState().filePath).toBe(a);
      expect(state.recent).toEqual([]);
    } finally { if (state.dialogs.length) pick(null); await outcome; }
  });


  it('drains the newer accepted document behind an unsent cursor before asking for a picker', async () => {
    await mountRenderer();
    const local = useTimelineStore.getState().controller;
    const beforeCalls = syncCalls.length;
    local.setPlayhead(42);
    switchDocument('C', c);
    await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({ filePath:c }));
    expect(useProjectStore.getState().filePath).toBe(a);
    await expect(useProjectStore.getState().openExisting()).rejects.toThrow(/current project changed/i);
    expect(state.dialogs).toHaveLength(0);
    expectDocument('C',c);
    expect(useProjectStore.getState().filePath).toBe(c);
    expect(syncCalls).toHaveLength(beforeCalls);
  });

  it.each(['B','return-A','same-path-B'] as const)('settles crossed main and sibling authority %s before opening', async mode => {
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    local.addTrack('video','Old A history'); await rendererSync!.flushPending();
    const original=structuredClone(local.getProject()), epoch=local.getHistoryEpoch();
    const calls=syncCalls.length, reports=pathCalls.length;
    local.setPlayhead(42);
    switchDocument('B', mode==='same-path-B' ? a : b);
    await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',filePath:mode==='same-path-B'?a:b}));
    const winner=mode==='return-A'?original:structuredClone(mainState().data);
    winner.timeline.playheadFrame=20;
    const winningPath=mode==='B'?b:a;
    expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(winner),winningPath)).toMatchObject({success:true});
    await expect(useProjectStore.getState().openExisting()).rejects.toThrow(/current project changed/i);
    expect(state.dialogs).toHaveLength(0);
    expect(useProjectStore.getState()).toMatchObject({name:winner.name,filePath:winningPath,sessionIdentityUnverified:false});
    expectDocument(winner.name,winningPath);
    expect(local.getProject().name).toBe(winner.name);
    expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
    expect(local.canUndo()).toBe(false);
    expect(syncCalls).toHaveLength(calls);
    expect(pathCalls).toHaveLength(reports);
  });

  it('reconciles a crossed document and sibling during a cancelled picker authority pull', async () => {
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    local.addTrack('video','Old A history'); await rendererSync!.flushPending();
    const epoch=local.getHistoryEpoch(), calls=syncCalls.length, reports=pathCalls.length;
    const outcome=useProjectStore.getState().openExisting();
    const pause={gate:deferred(),reached:deferred()};
    try {
      await vi.waitFor(()=>expect(state.dialogs).toHaveLength(1));
      pullPause=pause;
      pick(null);
      await pause.reached.promise;
      local.setPlayhead(42);
      switchDocument('B',b);
      await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',filePath:b}));
      const winner=structuredClone(mainState().data);winner.timeline.playheadFrame=20;
      expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(winner),b)).toMatchObject({success:true});
      pause.gate.resolve();
      await outcome;
      expect(useProjectStore.getState()).toMatchObject({name:'B',filePath:b,sessionIdentityUnverified:false});
      expectDocument('B',b);
      expect(local.getProject().name).toBe('B');
      expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(local.canUndo()).toBe(false);
      expect(syncCalls).toHaveLength(calls);
      expect(pathCalls).toHaveLength(reports);
      expect(state.recent).toEqual([]);
    } finally {
      pause.gate.resolve();
      if(state.dialogs.length)pick(null);
      await outcome.catch(()=>{});
    }
  });

  it('settles real net-identical authored history before a picker, even with cursor drift', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-27T00:00:00Z'));
    await mountRenderer();
    const local = useTimelineStore.getState().controller;
    const beforeCalls = syncCalls.length;
    local.addTrack('video','Will undo');
    expect(local.undo()).toBe(true);
    expect(local.canRedo()).toBe(true);
    local.setPlayhead(42);
    const opening = useProjectStore.getState().openExisting();
    try {
      await vi.waitFor(() => expect(state.dialogs).toHaveLength(1));
      expect(syncCalls).toHaveLength(beforeCalls + 1);
      expect(syncCalls.at(-1)?.history?.redo).toHaveLength(1);
      pick(null);
      await opening;
      expect(local.canRedo()).toBe(true);
      expectDocument('A',a);
    } finally {
      if (state.dialogs.length) pick(null);
      await opening.catch(()=>{});
      vi.useRealTimers();
    }
  });


  it('adopts the later authoritative C and never writes the old A queued save', async () => {
    await mountRenderer();
    const local = useTimelineStore.getState().controller, epoch = local.getHistoryEpoch();
    const originals = await Promise.all([a,b,c].map(file => fs.readFile(file,'utf-8')));
    const outcome = useProjectStore.getState().openExisting().catch(error => error);
    let queued: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(state.dialogs).toHaveLength(1));
      previewGate = deferred();
      pick(b);
      await vi.waitFor(() => { expectDocument('B', b); expect(previewCalls).toContain('B'); });
      expect(useProjectStore.getState().filePath).toBe(a);
      queued = useProjectStore.getState().save();
      expect(saveCalls).toHaveLength(0);
      switchDocument('C', c);
      await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({ filePath: c }));
      expect(useProjectStore.getState().filePath).toBe(a);
      expect(saveCalls).toHaveLength(0);
      previewGate.resolve();
      expect(String(await outcome)).toContain('superseded');
      await queued;
      expectDocument('C', c);
      expect(useProjectStore.getState()).toMatchObject({ name:'C', filePath:c, hasUnsavedChanges:true });
      expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(saveCalls).toHaveLength(0);
      expect(await Promise.all([a,b,c].map(file=>fs.readFile(file,'utf-8')))).toEqual(originals);
      expect(state.recent).toEqual([b]);
      local.applyProjectSettings({ width: 1280 });
      await useProjectStore.getState().save();
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]?.path).toBe(c);
      expect(JSON.parse(await fs.readFile(c,'utf-8')).settings.width).toBe(1280);
      expect(await Promise.all([a,b].map(file=>fs.readFile(file,'utf-8')))).toEqual(originals.slice(0,2));
    } finally {
      previewGate?.resolve();
      if (state.dialogs.length) pick(null);
      await outcome;
      await queued?.catch(()=>{});
    }
  });


  it('recovers a genuine picker name-only local winner from a refused actual reconciliation via Save',async()=>{
    await mountRenderer();
    const originalB=await fs.readFile(b,'utf8');
    const outcome=useProjectStore.getState().openExisting().catch(error=>error);
    try{
      await vi.waitFor(()=>expect(state.dialogs).toHaveLength(1));
      previewGate=deferred();pick(b);
      await vi.waitFor(()=>{expectDocument('B',b);expect(previewCalls).toContain('B');});
      useProjectStore.getState().setName('Genuine picker local winner');
      refuseRendererSync=true;previewGate.resolve();
      expect(String(await outcome)).toMatch(/sync|current project/i);
      expectDocument('B',b);
      expect(useProjectStore.getState()).toMatchObject({name:'Genuine picker local winner',filePath:a,
        hasUnsavedChanges:true,sessionIdentityUnverified:true});
      expect(saveCalls).toHaveLength(0);
      const attempted=syncCalls.length;
      refuseRendererSync=false;await useProjectStore.getState().save();
      expect(syncCalls).toHaveLength(attempted+1);
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]).toMatchObject({path:a,data:{name:'Genuine picker local winner'},main:{filePath:a,data:{name:'A'}}});
      expectDocument('A',a);
      expect(useProjectStore.getState()).toMatchObject({name:'Genuine picker local winner',filePath:a,
        hasUnsavedChanges:false,sessionIdentityUnverified:false});
      expect(JSON.parse(await fs.readFile(a,'utf8')).name).toBe('Genuine picker local winner');
      expect(await fs.readFile(b,'utf8')).toBe(originalB);
    }finally{
      refuseRendererSync=false;previewGate?.resolve();
      if(state.dialogs.length)pick(null);
      await outcome;
    }
  });

  it('retries a refused local document replacement with actual proof before SaveAs',async()=>{
    await mountRenderer();
    useProjectStore.getState().createNew();
    await new Promise(resolve=>setTimeout(resolve,10));
    expectDocument('A',null);
    refuseRendererSync=true;
    await expect(rendererSync!.flushPending()).rejects.toThrow(/sync/i);
    const attempted=syncCalls.length;
    expectDocument('A',null);
    expect(saveCalls).toHaveLength(0);
    refuseRendererSync=false;
    state.savePath=b;await useProjectStore.getState().save();
    expect(syncCalls).toHaveLength(attempted+1);
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]).toMatchObject({data:{name:'Untitled Project'},main:{filePath:null,data:{name:'Untitled Project'}}});
    expectDocument('Untitled Project',b);
    expect(JSON.parse(await fs.readFile(b,'utf8')).name).toBe('Untitled Project');
  });

  it('does not turn a failed ordinary cursor mirror into a local author after a crossed document',async()=>{
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    local.setPlayhead(42);refuseRendererSync=true;
    await expect(rendererSync!.flushPending()).rejects.toThrow(/sync/i);
    const attempted=syncCalls.length;
    const originalA=await fs.readFile(a,'utf8');
    switchDocument('C',c);
    await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',sessionFilePath:c}));
    refuseRendererSync=false;
    await expect(useProjectStore.getState().save()).rejects.toThrow(/sync|retry|verif/i);
    expect(syncCalls).toHaveLength(attempted);
    expect(saveCalls).toHaveLength(0);
    expectDocument('C',c);
    expect(await fs.readFile(a,'utf8')).toBe(originalA);
  });

  it('reasserts a genuine local edit A before its queued save despite a committed B and later C', async () => {
    await mountRenderer();
    const local = useTimelineStore.getState().controller, epoch = local.getHistoryEpoch();
    const originals = await Promise.all([b,c].map(file=>fs.readFile(file,'utf-8')));
    const outcome = useProjectStore.getState().openExisting().catch(error => error);
    let queued: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(state.dialogs).toHaveLength(1));
      previewGate = deferred();
      pick(b);
      await vi.waitFor(() => { expectDocument('B', b); expect(previewCalls).toContain('B'); });
      expect(useProjectStore.getState().filePath).toBe(a);
      local.applyProjectSettings({ width: 1280 });
      expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
      expect(local.getHistoryEpoch()).toBe(epoch);
      queued = useProjectStore.getState().save();
      expect(saveCalls).toHaveLength(0);
      switchDocument('C', c);
      await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({ filePath: c }));
      previewGate.resolve();
      expect(String(await outcome)).toContain('Your local work was kept');
      await queued;
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]).toMatchObject({ path:a, data:{ name:'A',settings:{width:1280} },
        main:{ filePath:a,data:{ name:'A',settings:{width:1280} } } });
      expectDocument('A',a);
      expect(useProjectStore.getState()).toMatchObject({ name:'A',filePath:a,hasUnsavedChanges:false });
      expect(useProjectStore.getState().droppedSync).toMatchObject({ kind:'edit',dropped:1 });
      expect(JSON.parse(await fs.readFile(a,'utf-8')).settings.width).toBe(1280);
      expect(await Promise.all([b,c].map(file=>fs.readFile(file,'utf-8')))).toEqual(originals);
    } finally {
      previewGate?.resolve();
      if (state.dialogs.length) pick(null);
      await outcome;
      await queued?.catch(()=>{});
    }
  });
});

describe('prepared project picker', () => {
  it('does not commit a prepared selection over newly available main redo after net-equal edits', async () => {
    const selected = await prepare(b);
    expect(selected.success).toBe(true);
    const revision = session.controller.getHistoryRevision();
    session.controller.addTrack('video','Then undo');
    expect(session.controller.undo()).toBe(true);
    expect(session.controller.getHistoryRevision()).toBeGreaterThan(revision);
    expect(session.controller.canRedo()).toBe(true);
    expect(await commit(selected.openToken)).toMatchObject({ success:false });
    expectDocument('A',a);
    expect(session.controller.canRedo()).toBe(true);
    expect(state.recent).toEqual([]);
  });


  it.each(['tracks','clips','media','nested-track','marker-color','marker-comment','missing-version'] as const)(
    'rejects malformed normalized %s before any token or committed replacement', async mode => {
      const raw = createEmptyProject('Invalid B') as unknown as Record<string, unknown>;
      const timeline = raw.timeline as Record<string, unknown>;
      if (mode === 'tracks') timeline.tracks = [{}];
      if (mode === 'clips') timeline.clips = [{}];
      if (mode === 'media') raw.media = [{}];
      if (mode === 'nested-track') raw.timelines = { bad: { tracks:[{}], clips:[], playheadFrame:0 } };
      if (mode === 'marker-color' || mode === 'marker-comment') {
        const marker: Record<string, unknown> = { id:'mark',name:'Review',startFrame:0,durationFrames:0,color:'#007AFF',comment:'' };
        delete marker[mode === 'marker-color' ? 'color' : 'comment'];
        timeline.markers = [marker];
      }
      if (mode === 'missing-version') delete raw.version;
      await fs.writeFile(b, JSON.stringify(raw));
      const before = mainState();
      const prepared = await prepare(b);
      expect(prepared.success).toBe(false);
      expect(prepared.openToken).toBeUndefined();
      expect(mainState()).toMatchObject({ data:before.data,filePath:a,documentEpoch:before.documentEpoch });
      expect(state.recent).toEqual([]);
      expect(previewCalls).toEqual([]);
    },
  );

  it('accepts a valid legacy marker without status and preserves oversized legacy settings', async () => {
    const raw = createEmptyProject('Legacy B');
    raw.version = 1;
    raw.settings = { ...raw.settings,width:9000,height:4500,fps:300 };
    raw.timeline.markers = [{ id:'legacy-marker',name:'Review',startFrame:0,durationFrames:0,color:'#007AFF',comment:'' } as NonNullable<Project['timeline']['markers']>[number]];
    const bytes = JSON.stringify(raw);
    await fs.writeFile(b,bytes);
    const prepared = await prepare(b);
    expect(prepared.success).toBe(true);
    expect(prepared.data).toBe(bytes);
    expect(state.recent).toEqual([]);
    const committed = await commit(prepared.openToken);
    expect(committed.success).toBe(true);
    expectDocument('Legacy B',b);
    expect(mainState().data.settings).toMatchObject({width:9000,height:4500,fps:300});
    expect(session.controller.getMarkers()[0]).toMatchObject({id:'legacy-marker',status:'open',color:'#007AFF',comment:''});
    expect(await fs.readFile(b,'utf-8')).toBe(bytes);
  });


  it('does not even display a picker if the renderer baseline missed a newer main document', async () => {
    const before = mainState();
    const baseline = { documentEpoch: before.documentEpoch, filePath: before.filePath, data: JSON.stringify(before.data) };
    switchDocument('C', c);
    expect(await open(1, baseline)).toMatchObject({ success: false, error: expect.any(String) });
    expect(state.dialogs).toEqual([]);
    expectDocument('C', c);
    expect(state.recent).toEqual([]);
  });

  it('refuses a delayed valid selection after another document replaced the session', async () => {
    const pending = open();
    switchDocument('C', c);
    pick(b);
    expect(await pending).toMatchObject({ success: false, error: expect.any(String) });
    expectDocument('C', c);
    expect(state.recent).toEqual([]);
  });
  it('refuses stale same-path reports and untitled-to-untitled replacements', async () => {
    const selected = await prepare(b);
    expect(selected.success).toBe(true);
    expect(invoke('project:set-session-path', 1, a, { documentSwitch: true })).toMatchObject({ success: true });
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    expectDocument('A', a);
    switchDocument('Untitled 1', null);
    const pending = open();
    switchDocument('Untitled 2', null);
    pick(b);
    expect(await pending).toMatchObject({ success: false });
    expectDocument('Untitled 2', null);
    expect(state.recent).toEqual([]);
  });
  it('refuses a read queued behind a real writer after the document changes', async () => {
    const entered = deferred(), release = deferred();
    const prior = enqueueWrite(b, async () => {
      entered.resolve();
      await release.promise;
      await atomicWriteFile(b, JSON.stringify(createEmptyProject('B newer')));
    });
    await entered.promise;
    const pending = open();
    pick(b);
    try {
      await vi.waitFor(() => expect(pendingWriteCount(b)).toBe(2));
      switchDocument('C', c);
    } finally {
      release.resolve();
      await Promise.allSettled([prior, pending]);
    }
    expect(await pending).toMatchObject({ success: false });
    expectDocument('C', c);
    expect(state.recent).toEqual([]);
  });
  it('keeps data, path and recents unchanged until commit, which is atomic before its delayed reply', async () => {
    attachSessionEditorPush(session);
    const selected = await prepare(b);
    expect(selected.success).toBe(true);
    expectDocument('A', a);
    expect(state.recent).toEqual([]);
    previewGate = deferred();
    const committing = commit(selected.openToken);
    try {
      expectDocument('B', b);
      expect(state.recent).toEqual([b]);
      expect(previewCalls).toEqual(['B']);
      switchDocument('C', c);
      await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({
        filePath: c, sessionPathReceipt: sessionPathRevisionOf(session),
      }));
    } finally {
      previewGate.resolve();
    }
    const committed = await committing;
    expect(committed).toMatchObject({ success: true, path: b });
    expect(JSON.parse(committed.data!).name).toBe('B');
    expect(committed.sequence).toBeLessThan(Number(messages.at(-1)?.metadata.sequence));
    expectDocument('C', c);
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    expectDocument('Untitled Project', null, 3);
  });
  it('binds tokens to live sender and session, rejects foreign use without consuming the real selection', async () => {
    let selected = await prepare(b);
    expect(await commit(selected.openToken, 2)).toMatchObject({ success: false });
    expect(await commit(selected.openToken, 3)).toMatchObject({ success: false });
    expect(discard(selected.openToken, 2)).toMatchObject({ success: false });
    expectDocument('A', a);
    expect(discard(selected.openToken)).toMatchObject({ success: true });
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    selected = await prepare(b);
    removeWindow(1);
    addWindow(session.id, win(1));
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    selected = await prepare(b);
    removeSession(session.id);
    addWindow(createSession().id, win(1));
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    expectDocument('Untitled Project', null);
    expect(state.recent).toEqual([]);
  });
  it('supersedes earlier preparations even if the newer picker cancels or is malformed', async () => {
    const first = open(), second = open();
    pick(b);
    expect(await first).toMatchObject({ success: false });
    pick(b);
    const selected = await second;
    expect(selected.success).toBe(true);
    expect(await prepare(null)).toMatchObject({ success: false });
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    const malformed = path.join(dir, 'bad.vproj');
    await fs.writeFile(malformed, '{}');
    const next = await prepare(b);
    expect(await prepare(malformed)).toMatchObject({ success: false });
    expect(await commit(next.openToken)).toMatchObject({ success: false });
    expectDocument('A', a);
    expect(state.recent).toEqual([]);
  });
  it('preserves authored changes made after preparation and does not mistake cursor drift for an edit', async () => {
    let selected = await prepare(b);
    session.controller.applyProjectSettings({ width: 1280 });
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    expectDocument('A', a);
    expect(mainState().data.settings.width).toBe(1280);
    selected = await prepare(b);
    session.controller.setPlayhead(12);
    expect(mainState().data.timeline.playheadFrame).toBe(12);
    expect(await commit(selected.openToken)).toMatchObject({ success: true });
    expectDocument('B', b);
  });
  it('keeps original legacy bytes while committing normalized data without edit-time caps', async () => {
    const legacy = createEmptyProject('Legacy');
    legacy.version = 1;
    legacy.settings = { ...legacy.settings, width: 9000, height: 4500, fps: 300 };
    const original = JSON.stringify(legacy, null, 2);
    await fs.writeFile(b, original);
    const selected = await prepare(b);
    expect(selected).toMatchObject({ success: true, data: original, path: b });
    expect(state.recent).toEqual([]);
    expect(await commit(selected.openToken)).toMatchObject({ success: true, path: b });
    expectDocument('Legacy', b);
    expect(mainState().data.version).toBe(2);
    expect(mainState().data.settings).toMatchObject({ width: 9000, height: 4500, fps: 300 });
    expect(state.recent).toEqual([b]);
  });
});

describe('confirmed save path provenance', () => {
  it('reserves the written path without exposing it and fences both prepared picker and receipt owner', async () => {
    attachSessionEditorPush(session);
    const alreadyPrepared = await prepare(c);
    expect(alreadyPrepared.success).toBe(true);
    const original = mainState();
    const write = await invoke('project:save', 2, session.controller.serialize(), b) as Result;
    const receipt = write.sessionPathReceipt!;
    expect(write).toMatchObject({ success: true, path: b, sessionPathReceipt: original.sessionPathReceipt + 1 });
    expect(mainState()).toMatchObject({ filePath: a, sessionPathKnown: true, sessionPathReceipt: receipt });
    expect(takeSessionProjectPathAnnouncement(session)).toBe(a);
    expect(JSON.parse(await fs.readFile(b,'utf8')).name).toBe('A');
    expect(state.recent).toEqual([b]);
    expect((await commit(alreadyPrepared.openToken)).success).toBe(false);

    session.controller.setPlayhead(42);
    await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({
      source:'main', sessionFilePath:a, sessionPathKnown:true, sessionPathReceipt:receipt,
    }));
    const generic = (sender:number, filePath:string|null, saveReceipt?:'confirm'|'repair', expectedRevision=receipt) =>
      invoke('project:set-session-path', sender, filePath, {
        expectedRevision, ...(saveReceipt ? { saveReceipt } : {}),
      }) as Result;
    expect(generic(1,a)).toMatchObject({ success:true, filePath:a, sessionPathReceipt:receipt });
    expect(generic(1,b).success).toBe(false);
    expect(generic(1,b,'confirm').success).toBe(false);
    expect(generic(2,a,'confirm').success).toBe(false);
    const ack = await invoke('editor:sync-from-renderer',2,session.controller.serialize(),a);
    expect(ack).toMatchObject({ success:true, sessionFilePath:a, sessionPathKnown:true, sessionPathReceipt:receipt });
    expect(messages.at(-1)?.metadata).toMatchObject({
      source:'renderer', sessionFilePath:a, sessionPathKnown:true, sessionPathReceipt:receipt,
    });
    const duringReservation = await prepare(c);
    expect(duringReservation.success).toBe(true);
    const promoted = generic(2,b,'confirm');
    const committed = promoted.sessionPathReceipt!;
    expect(promoted).toMatchObject({ success:true, filePath:b, sessionPathReceipt:receipt + 1 });
    expectDocument('A',b);
    expect(takeSessionProjectPathAnnouncement(session)).toBeUndefined();
    expect((await commit(duringReservation.openToken)).success).toBe(false);
    expect(generic(2,a,'repair').success).toBe(false);
    expect(generic(1,a,'repair',committed).success).toBe(false);
    expect(generic(2,b,'confirm',committed).success).toBe(false);
    expect(generic(2,a,'repair',committed)).toMatchObject({
      success:true, filePath:a, sessionPathReceipt:committed + 1,
    });
    expect(generic(2,b,'repair',committed + 1).success).toBe(false);
    expectDocument('A',a);
    expect(JSON.parse(await fs.readFile(b,'utf8')).name).toBe('A');
    expect(state.recent).toEqual([b]);
  });

  it('keeps an unrecorded path unknown while distinguishing explicit untitled and same-path receipts', async () => {
    // Sender 3 belongs to the separately created session in beforeEach.
    const data = JSON.stringify(mainState(3).data);
    const target = path.join(dir, 'unrecorded.vproj');
    const first = await invoke('project:save',3,data,target) as Result;
    const reserve1 = first.sessionPathReceipt!;
    expect(mainState(3)).toMatchObject({filePath:null, sessionPathKnown:false, sessionPathReceipt:reserve1});
    expect(invoke('project:set-session-path',3,null,{expectedRevision:reserve1})).toMatchObject({success:false});
    expect(invoke('project:set-session-path',3,null,{documentSwitch:true})).toMatchObject({success:true});
    expect(mainState(3)).toMatchObject({filePath:null,sessionPathKnown:true});
    expect(invoke('project:set-session-path',3,target,{expectedRevision:reserve1,saveReceipt:'confirm'})).toMatchObject({success:false});
    for (let index=0; index<2; index++) {
      const previous=mainState(3);
      const receipt=(await invoke('project:save',3,data,target) as Result).sessionPathReceipt!;
      expect(receipt).toBe(previous.sessionPathReceipt + 1);
      expect(mainState(3).filePath).toBe(previous.filePath);
      const confirmed=invoke('project:set-session-path',3,target,{expectedRevision:receipt,saveReceipt:'confirm'}) as Result;
      expect(confirmed).toMatchObject({success:true,filePath:target,sessionPathReceipt:receipt+1});
      expect(mainState(3)).toMatchObject({filePath:target,sessionPathKnown:true});
    }
  });

  it('does not allow a genuine held older path announcement to rewind a confirmed Save As', async () => {
    recordSessionProjectPath(session,null);
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    local.addTrack('audio','Keep local history');
    await rendererSync!.flushPending();
    expect(local.canUndo()).toBe(true);
    const localEpoch=local.getHistoryEpoch();
    holdRendererMessages=true;
    // Re-arm via the actual local path report so the renderer knows the receipt.
    useProjectStore.setState(state=>({documentSwitchRevision:state.documentSwitchRevision+1}));
    await vi.waitFor(()=>expect(pathCalls.at(-1)?.options).toEqual({documentSwitch:true}));
    await Promise.resolve();
    session.controller.setPlayhead(42);
    await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({
      source:'main', kind:'playhead', filePath:null,
    }));
    const delayed=messages.at(-1)!;
    const oldReceipt=delayed.metadata.sessionPathReceipt as number;
    state.savePath=b;
    useProjectStore.getState().setName('Saved user rename');
    await useProjectStore.getState().save();
    expect(mainState()).toMatchObject({filePath:b,sessionPathKnown:true});
    expect(mainState().sessionPathReceipt).toBeGreaterThan(oldReceipt);
    expect(useProjectStore.getState().filePath).toBe(b);
    expect(saveCalls.at(-1)?.path).toBeUndefined();
    expect(JSON.parse(await fs.readFile(b,'utf8')).timeline.tracks).toHaveLength(3);
    holdRendererMessages=false;
    rendererListener!(delayed.payload,delayed.metadata);
    expect(useProjectStore.getState().filePath).toBe(b);
    expect(mainState().filePath).toBe(b);
    expect(pathCalls.some(call=>call.options?.expectedRevision===oldReceipt)).toBe(false);
    expect(local.getHistoryEpoch()).toBe(localEpoch);
    expect(local.canUndo()).toBe(true);
    expect(JSON.parse(await fs.readFile(b,'utf8')).timeline.tracks).toHaveLength(3);
    expect(JSON.parse(await fs.readFile(b,'utf8')).name).toBe('Saved user rename');
    session.controller.setPlayhead(88);
    await vi.waitFor(() => expect(messages.at(-1)?.metadata).toMatchObject({
      source:'main', kind:'playhead', sessionFilePath:b, sessionPathReceipt:mainState().sessionPathReceipt,
    }));
    expect(messages.at(-1)?.metadata.filePath).toBeUndefined();
    expect(useProjectStore.getState()).toMatchObject({name:'Saved user rename',filePath:b,hasUnsavedChanges:false});
  });

  it('settles a genuine authored A owner before Save when accepted C is held behind the edit', async () => {
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    const oldC=await fs.readFile(c,'utf8'), epoch=local.getHistoryEpoch(), before=syncCalls.length;
    local.addTrack('video','Genuine A work');
    switchDocument('C',c);
    await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',sessionFilePath:c}));
    expectDocument('C',c);
    expect(useProjectStore.getState()).toMatchObject({name:'A',filePath:a,hasUnsavedChanges:true});
    expect(local.getProject().name).toBe('A');
    const drag=useTimelineStore.getState().drag;
    try {
      useTimelineStore.setState({drag:{...drag,frameAfter:local.getProject().timeline}});
      await expect(useProjectStore.getState().save()).rejects.toThrow(/finish|sync|edit/i);
      expect(saveCalls).toHaveLength(0);
      expectDocument('C',c);
      expect(local.getProject().name).toBe('A');
    } finally {useTimelineStore.setState({drag});}
    await useProjectStore.getState().save();
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]).toMatchObject({path:a,data:{name:'A'},main:{filePath:a,data:{name:'A'}}});
    expectDocument('A',a);
    expect(useProjectStore.getState()).toMatchObject({name:'A',filePath:a,hasUnsavedChanges:false,sessionIdentityUnverified:false});
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(local.canUndo()).toBe(true);
    expect(syncCalls).toHaveLength(before+1);
    expect(saveCalls[0]?.main.data.timeline.tracks.some(t=>t.name==='Genuine A work')).toBe(true);
    session.controller.setPlayhead(77);
    await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',kind:'playhead',sessionFilePath:a}));
    expect(local.getHistoryEpoch()).toBe(epoch);
    expect(local.canUndo()).toBe(true);
    expect(JSON.parse(await fs.readFile(a,'utf8')).timeline.tracks.some((t:{name:string})=>t.name==='Genuine A work')).toBe(true);
    expect(await fs.readFile(c,'utf8')).toBe(oldC);
  });

  it('writes requested local A without promoting its path over a main switch not yet delivered',async()=>{
    await mountRenderer();
    const oldC=await fs.readFile(c,'utf8');
    const local=useTimelineStore.getState().controller;
    holdRendererMessages=true;
    switchDocument('C',c);
    expectDocument('C',c);
    expect(local.getProject().name).toBe('A');
    await useProjectStore.getState().save();
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]).toMatchObject({path:a,data:{name:'A'},main:{filePath:c,data:{name:'C'}}});
    expectDocument('C',c);
    expect(useProjectStore.getState().filePath).toBe(a);
    expect(JSON.parse(await fs.readFile(a,'utf8')).name).toBe('A');
    expect(await fs.readFile(c,'utf8')).toBe(oldC);
    expect(pathCalls.some(call=>call.options?.saveReceipt==='confirm')).toBe(false);
  });
  it('acknowledges a newly created local document before promoting its Save As path', async () => {
    await mountRenderer();
    const originalA=await fs.readFile(a,'utf8');
    const before=syncCalls.length;
    useProjectStore.getState().createNew();
    await vi.waitFor(()=>expect(pathCalls.at(-1)?.options).toEqual({documentSwitch:true}));
    await Promise.resolve();
    expectDocument('A',null);
    expect(useProjectStore.getState()).toMatchObject({name:'Untitled Project',filePath:null});
    state.savePath=b;
    await useProjectStore.getState().save();
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]).toMatchObject({path:undefined,data:{name:'Untitled Project'},main:{filePath:null,data:{name:'Untitled Project'}}});
    expectDocument('Untitled Project',b);
    expect(useProjectStore.getState()).toMatchObject({name:'Untitled Project',filePath:b,hasUnsavedChanges:false});
    expect(syncCalls).toHaveLength(before+1);
    expect(JSON.parse(await fs.readFile(b,'utf8')).name).toBe('Untitled Project');
    expect(await fs.readFile(a,'utf8')).toBe(originalA);
  });

  it('requires an actual current document ACK for an identical-byte local replacement before Save',async()=>{
    await mountRenderer();
    const local=useTimelineStore.getState().controller, before=syncCalls.length, epoch=local.getHistoryEpoch();
    const original=structuredClone(local.getProject());
    useTimelineStore.getState().loadProject(original);
    useProjectStore.setState(s=>({documentSwitchRevision:s.documentSwitchRevision+1}));
    await vi.waitFor(()=>expect(pathCalls.at(-1)?.options).toEqual({documentSwitch:true}));
    await Promise.resolve();
    expect(local.getProject()).toEqual(original);
    expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
    await useProjectStore.getState().save();
    expect(syncCalls).toHaveLength(before+1);
    expect(syncCalls.at(-1)?.data).toEqual(original);
    expectDocument('A',a);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
  });

  it('does not delay ordinary same-document pending edits for Save',async()=>{
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    const before=syncCalls.length;
    local.addTrack('video','Same document work');
    await useProjectStore.getState().save();
    expect(syncCalls).toHaveLength(before);
    expect(JSON.parse(await fs.readFile(a,'utf8')).timeline.tracks.some((t:{name:string})=>t.name==='Same document work')).toBe(true);
    expectDocument('A',a);
  });

  it.each(['sibling','unannounced-main','same-path'] as const)('does not let a held Save As receipt rewind accepted %s identity', async source => {
    recordSessionProjectPath(session,null);
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    local.addTrack('audio','Original A history'); await rendererSync!.flushPending();
    const epoch=local.getHistoryEpoch(), before=syncCalls.length;
    const pause={gate:deferred(),reached:deferred()};
    state.savePath=b; receiptPause=pause;
    const save=useProjectStore.getState().save();
    try {
      await pause.reached.promise;
      expect(mainState()).toMatchObject({filePath:b,sessionPathKnown:true});
      expect(useProjectStore.getState().filePath).toBeNull();
      const next=source==='same-path'?structuredClone(mainState().data):createEmptyProject('C');
      next.settings.width=960;
      if (source==='unannounced-main') {
        recordSessionProjectPath(session,c,false);
        session.controller.adoptProject(next);
        await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',sessionFilePath:c,sessionPathKnown:true}));
        expect(messages.at(-1)?.metadata.filePath).toBeUndefined();
      } else {
        expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(next),source==='same-path'?null:c,undefined,source==='same-path'?undefined:true)).toMatchObject({success:true});
      }
      pause.gate.resolve(); await save;
      const wanted=source==='same-path'?null:c;
      expect(useProjectStore.getState()).toMatchObject({name:next.name,filePath:wanted,sessionIdentityUnverified:false});
      expectDocument(next.name,wanted);
      expect(local.getProject().settings.width).toBe(960);
      if(source==='same-path') expect(local.getHistoryEpoch()).toBe(epoch);
      else expect(local.getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(syncCalls).toHaveLength(before);
      expect(JSON.parse(await fs.readFile(b,'utf8'))).toMatchObject({name:'A',settings:{width:1920}});
      if (wanted!==null) {
        await useProjectStore.getState().save();
        expect(saveCalls.at(-1)?.path).toBe(c);
        expect(JSON.parse(await fs.readFile(c,'utf8'))).toMatchObject({name:'C',settings:{width:960}});
        expect(JSON.parse(await fs.readFile(b,'utf8'))).toMatchObject({name:'A',settings:{width:1920}});
      }
    } finally { pause.gate.resolve(); await save.catch(()=>{}); }
  });

  it('keeps a dirty local rename and blocks later Save when an accepted sibling changes document', async () => {
    recordSessionProjectPath(session,null);
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    const pause={gate:deferred(),reached:deferred()};
    receiptPause=pause;state.savePath=b;
    const save=useProjectStore.getState().save();
    try {
      await pause.reached.promise;
      useProjectStore.getState().setName('My unsaved name');
      const before=syncCalls.length;
      expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(createEmptyProject('C')),c,undefined,true)).toMatchObject({success:true});
      pause.gate.resolve();await save;
      expect(useProjectStore.getState()).toMatchObject({name:'My unsaved name',filePath:null,hasUnsavedChanges:true,sessionIdentityUnverified:true});
      expect(local.getProject().name).toBe('A');
      expectDocument('C',c);
      await expect(useProjectStore.getState().save()).rejects.toThrow(/sync|verif/i);
      expect(saveCalls).toHaveLength(1);
      expect(syncCalls).toHaveLength(before);
      expect(JSON.parse(await fs.readFile(b,'utf8')).name).toBe('A');
    } finally { pause.gate.resolve();await save.catch(()=>{}); }
  });

  it.each(['renderer','main'] as const)('follows accepted same-document %s renames without confusing local name intent', async source => {
    await mountRenderer();
    const next={...session.controller.getProject(),name:'Peer name'};
    if(source==='renderer') expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(next),a)).toMatchObject({success:true});
    else { session.controller.adoptProject(next);await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',kind:'edit'})); }
    expect(useProjectStore.getState().name).toBe('Peer name');
    recordSessionProjectPath(session,a);
    session.controller.setPlayhead(61);
    await vi.waitFor(()=>expect(messages.at(-1)?.metadata).toMatchObject({source:'main',kind:'playhead',filePath:a}));
    expect(useProjectStore.getState().name).toBe('Peer name');
    await useProjectStore.getState().save();
    expect(JSON.parse(await fs.readFile(a,'utf8')).name).toBe('Peer name');
  });

  it('blocks Save during a staged gesture when a newer accepted sibling changes document', async () => {
    await mountRenderer();
    const local=useTimelineStore.getState().controller;
    const original=await fs.readFile(a,'utf8');
    const drag=useTimelineStore.getState().drag;
    try {
      useTimelineStore.setState({drag:{...drag,frameAfter:local.getProject().timeline}});
      expect(useTimelineStore.getState().isGestureFrameStaged()).toBe(true);
      expect(await invoke('editor:sync-from-renderer',2,JSON.stringify(createEmptyProject('C')),c,undefined,true)).toMatchObject({success:true});
      expect(useProjectStore.getState()).toMatchObject({name:'A',filePath:a,sessionIdentityUnverified:true});
      expect(local.getProject().name).toBe('A');
      await expect(useProjectStore.getState().save()).rejects.toThrow(/finish|sync|verif/i);
      expect(saveCalls).toHaveLength(0);
      expect(await fs.readFile(a,'utf8')).toBe(original);
      expectDocument('C',c);
    } finally {useTimelineStore.setState({drag});}
  });

  it('returns accepted path receipt in renderer ack, not newer authority after preview await', async () => {
    previewGate=deferred();
    const previous=mainState();
    const pending=Promise.resolve(invoke('editor:sync-from-renderer',2,JSON.stringify(createEmptyProject('B')),a));
    try {
      await vi.waitFor(()=>expect(previewCalls).toContain('B'));
      expectDocument('B',a);
      switchDocument('C',c);
      expect(mainState().sessionPathReceipt).toBeGreaterThan(previous.sessionPathReceipt);
      previewGate.resolve();
      expect(await pending).toMatchObject({
        success:true,sessionFilePath:a,sessionPathKnown:true,sessionPathReceipt:previous.sessionPathReceipt,
      });
      expectDocument('C',c);
    } finally { previewGate.resolve(); await pending; }
  });
});
