/** Integration-only guard: real IPC handlers, controller, mirror and tmcd reader.
 * Electron routing is mocked, not the history/service/reader implementation. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Clip, type Project } from '../../shared/types/project';
import { EditorController } from '../../shared/editor/controller';
import type { TimecodeSyncPrepared, TimecodeSyncFinalized } from '../../shared/editor/timecode-sync-ipc';
import type { HistoryRegistration } from '../../shared/editor/history-sync';
import { createSession, addWindow, removeWindow, resetSessions, type SessionWindow } from '../sessions';
import { recordSessionProjectPath, markSessionDocumentSwitch } from '../session-project-path';
import { createEditorSync, type EditorSync, type SessionProjectState } from '../../renderer/hooks/useEditorSync';
import { useTimelineStore } from '../../renderer/store/timeline';
import { useProjectStore } from '../../renderer/store/project';
import { markHardMainHistoryFailure } from '../../renderer/store/main-history-authority';
import { canTimecodeSyncFrom } from '../../renderer/store/timecode-sync';
import { createTimecodeIntentRunner, type TimecodeSyncNoticeState } from '../../renderer/lib/timecode-sync-intent';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { sender: SessionWindow }, ...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (event: { sender: SessionWindow }, ...args: unknown[]) => unknown) => mocks.handlers.set(name, handler) },
  app: { getPath: () => os.tmpdir() },
  dialog: {},
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null },
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));
vi.mock('../services/recent-projects', () => ({
  loadRecentProjects: () => [], recordRecentProject: () => undefined,
}));
const { attachSessionEditorPush, registerEditorSyncHandlers } = await import('./editor-sync');
const { registerProjectHandlers } = await import('./project');

const exec = promisify(execFile);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
let dir: string, aPath: string, bPath: string, a: Project, b: Project;
const mirrors: EditorSync[] = [];

function clip(id: string, trackId: string, startFrame: number): Clip {
  return { id, assetId: id, trackId, startFrame, type:'video', durationFrames:3, inPoint:0, outPoint:3,
    x:0, y:0, width:64, height:64, anchorX:0, anchorY:0, rotation:0, scaleX:1, scaleY:1,
    opacity:1, volume:1, muted:false };
}
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-timecode-identity-'));
  aPath = path.join(dir, 'A.vproj'); bPath = path.join(dir, 'B.vproj');
  const source = async (name: string, timecode: string) => {
    const file = path.join(dir, name + '.mov');
    await exec('ffmpeg', ['-v','error','-y','-f','lavfi','-i','color=s=64x64:r=25',
      '-frames:v','3','-c:v','mpeg4','-timecode',timecode,'-f','mov',file], { timeout:10000, windowsHide:true });
    return file;
  };
  const r = await source('reference','01:00:00:00');
  const earlier = await source('A target','00:59:59:00');
  const later = await source('B target','01:00:01:00');
  a = createEmptyProject('A');
  a.settings.fps = 25;
  a.timeline.tracks.push({ id:'v2',type:'video',name:'Video 2',locked:false,visible:true,order:2 });
  a.timeline.clips = [clip('r','v1',20),clip('t','v2',80)];
  a.media = [r,earlier].map((file, index) => ({ id:index ? 't' : 'r',path:file,type:'video',
    filename:path.basename(file),duration:3,addedAt:'',fileSize:1 }));
  b = structuredClone(a); b.name = 'B';
  b.media[1] = { ...b.media[1]!, path:later, filename:path.basename(later) };
  await fs.writeFile(aPath, JSON.stringify(a)); await fs.writeFile(bPath, JSON.stringify(b));
}, 60000);
afterEach(() => {
  for (const mirror of mirrors.splice(0)) mirror.dispose();
  resetSessions(); mocks.handlers.clear(); vi.unstubAllGlobals();
});
afterAll(async () => { if (dir) await fs.rm(dir, { recursive:true, force:true }); });

async function bridge(config: { mountUnloaded?: boolean; omitExplicitKnown?: boolean } = {}) {
  const session = createSession(), main = session.controller, local = useTimelineStore.getState().controller;
  main.loadProject(structuredClone(a)); recordSessionProjectPath(session, aPath);
  let listener: ((payload: unknown, metadata?: unknown) => void) | undefined;
  const calls: string[] = [];
  const events: Array<{ project: Project; metadata: Record<string, unknown> }> = [];
  let holdInbound = false;
  const heldInbound: Array<{ payload: unknown; metadata: unknown }> = [];
  const sender: SessionWindow = { id:1, isDestroyed:()=>false, send:(channel,payload,meta)=>{
    if(channel==='editor:apply-from-main') {
      events.push({project:JSON.parse(String(payload)) as Project,metadata:meta as Record<string,unknown>});
      if (holdInbound) heldInbound.push({payload,metadata:meta});
      else listener?.(payload,meta);
    }
  }};
  const peer: SessionWindow = { id:2,isDestroyed:()=>false,send:()=>{} };
  addWindow(session.id,sender); addWindow(session.id,peer);
  attachSessionEditorPush(session); registerEditorSyncHandlers(); registerProjectHandlers();
  local.loadProject(config.mountUnloaded ? createEmptyProject('Unloaded') : structuredClone(a));
  useTimelineStore.getState().syncFromController();
  useProjectStore.setState({name:config.mountUnloaded?'Unloaded':'A',filePath:config.mountUnloaded?null:aPath,
    isLoaded:!config.mountUnloaded,hasUnsavedChanges:false,sessionIdentityUnverified:false,
    documentSwitchRevision:0,confirmedSavePathRevision:0,openCoordinator:null,droppedSync:null,undoRefusal:null});
  const invoke = (channel:string, owner:SessionWindow, ...args:unknown[]) => {
    calls.push(channel);
    const handler=mocks.handlers.get(channel);
    if(!handler) throw new Error('Missing '+channel);
    return handler({sender:owner},...args);
  };
  const inspect = () => invoke('editor:get-state',sender) as {
    data:Project;filePath:string|null;documentEpoch:number;sequence:number;sessionPathKnown:boolean;sessionPathReceipt:number;
    sessionPathLineage?:number;sessionPathSavePromotion?:true;sessionPathReplacementLineage?:true;
    mainHistory?:SessionProjectState['mainHistory'];
  };
  // A different live window has really accepted a snapshot before this
  // unloaded renderer's mount pull. That accepted sequence must seed it.
  if(config.mountUnloaded) expect(await invoke('editor:sync-from-renderer',peer,JSON.stringify(main.getProject()),aPath))
    .toMatchObject({success:true,sequence:1,sessionPathKnown:true});
  let mode:'pass'|'hold'|'reject'='pass', heldOnce=false;
  const held=deferred(), gate=deferred();
  const rejectedAttempts: HistoryRegistration[]=[];
  let lastRegistration: HistoryRegistration | undefined;
  const mirror = createEditorSync({
    controller:local,
    pullSessionState:async()=>{
      const r=inspect();
      return {project:r.data,filePath:r.filePath,documentEpoch:r.documentEpoch,sequence:r.sequence,
        sessionPathKnown:r.sessionPathKnown,timecodePathExplicitlyKnown:!config.omitExplicitKnown&&r.sessionPathKnown,sessionPathReceipt:r.sessionPathReceipt,
        sessionPathLineage:r.sessionPathLineage,sessionPathSavePromotion:r.sessionPathSavePromotion,
        sessionPathReplacementLineage:r.sessionPathReplacementLineage,mainHistory:r.mainHistory};
    },
    pushSnapshot:async(payload,filePath,history,documentSwitch?:true)=>
      invoke('editor:sync-from-renderer',sender,payload,filePath,history,documentSwitch),
    reportHistory:async registration=>{
      lastRegistration=registration;
      if(mode==='hold'&&!heldOnce) { heldOnce=true;held.resolve();await gate.promise; }
      if(mode!=='pass') {
        rejectedAttempts.push(registration);
        return invoke('editor:report-history',sender,{...registration,epoch:'invalid'});
      }
      return invoke('editor:report-history',sender,registration);
    },
    onApply:cb=>{listener=cb;return()=>{listener=undefined;}},
    reportSessionPath:async(filePath,options?:unknown)=>invoke('project:set-session-path',sender,filePath,options),
    requestMainHistory:async(direction,id)=>invoke('editor:'+direction,sender,id),
  });
  mirrors.push(mirror); await mirror.ready;
  const notices:TimecodeSyncNoticeState[]=[];
  let afterPrepare:((reply:TimecodeSyncPrepared)=>Promise<void>)|undefined;
  let beforeFinalize:(()=>Promise<void>)|undefined;
  const runner=createTimecodeIntentRunner({
    read:()=>{const timeline=useTimelineStore.getState(), project=useProjectStore.getState();
      return { controller:local,scopeTimelineId:timeline.activeTimelineId,selectedClipIds:timeline.selectedClipIds,
        gestureActive:false,documentVerified:project.isLoaded&&!project.sessionIdentityUnverified,
        filePath:project.filePath,documentName:project.name,
        localDocumentRevision:project.documentSwitchRevision };
    },
    subscribe:cb=>{const t=useTimelineStore.subscribe(cb),p=useProjectStore.subscribe(cb);return()=>{t();p();};},
    flush:mirror.flushForTimecode,
    prepare:async request=>{
      const reply=await invoke('editor:prepare-timecode-sync',sender,request) as TimecodeSyncPrepared;
      await afterPrepare?.(reply);return reply;
    },
    finalize:async ticket=>{
      await beforeFinalize?.();return await invoke('editor:finalize-timecode-sync',sender,ticket) as TimecodeSyncFinalized;
    },
    cancel:async()=>invoke('editor:cancel-timecode-sync',sender) as {cancelled:boolean},
    notice:n=>notices.push(n),
  });
  return { session,main,local,sender,peer,calls,events,invoke,inspect,mirror,runner,notices,
    select:()=>useTimelineStore.setState({selectedClipIds:new Set(['r','t'])}),
    hold:()=>{mode='hold';}, reject:()=>{mode='reject';}, pass:()=>{mode='pass';},
    held,gate,rejectedAttempts,lastRegistration:()=>lastRegistration,
    holdInbound:()=>{holdInbound=true;},
    releaseInbound:()=>{holdInbound=false;for(const {payload,metadata} of heldInbound.splice(0))listener?.(payload,metadata);},
    setAfterPrepare:(cb:typeof afterPrepare)=>{afterPrepare=cb;},
    setBeforeFinalize:(cb:typeof beforeFinalize)=>{beforeFinalize=cb;},
  };
}

describe('timecode document integration',()=>{
  it('does not commit timecode over a known-invalid requesting history prefix', async()=>{
    const h=await bridge();
    h.main.addTrack('video','Earlier main step');
    await vi.waitFor(()=>expect(h.local.getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:1}]));
    // A real peer clears its document history. Its accepted registration can
    // reach main before the paired project/path transport; the requester
    // still has the former main shadow and identical project bytes.
    const peerController=new EditorController(h.main.getProject());
    const report=()=>({instanceId:'peer-real-controller',epoch:peerController.getHistoryEpoch(),
      undo:peerController.getHistorySnapshot(),redo:peerController.getHistoryRedoSnapshot(),
      unhistoryedWrites:peerController.getUnhistoryedWrites()});
    expect(await h.invoke('editor:report-history',h.peer,report())).toMatchObject({success:true});
    peerController.loadProject(structuredClone(h.main.getProject()));
    expect(await h.invoke('editor:report-history',h.peer,report())).toMatchObject({success:true});
    expect(h.main.getHistorySnapshot()).toEqual([]);
    expect(h.local.getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:1}]);
    const original=structuredClone(h.main.getProject());
    h.select();await h.runner.start('r');
    expect(h.notices.at(-1)).toEqual({kind:'error',code:'stale'});
    expect(h.calls.filter(c=>c==='editor:prepare-timecode-sync')).toHaveLength(1);
    expect(h.calls).not.toContain('editor:finalize-timecode-sync');
    expect(h.main.getProject()).toEqual(original);
    expect(h.main.getHistorySnapshot()).toEqual([]);
    expect(h.local.getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:1}]);
  },60000);

  it('refuses finalize when a late genuine peer history report contradicts the current main prefix', async()=>{
    const h=await bridge();
    const before=structuredClone(h.main.getProject());
    h.main.addTrack('video','Old main step');
    const entry=h.main.getUndoEntryId()!;
    await vi.waitFor(()=>expect(h.local.getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:entry}]));
    // This peer actually adopted the historical main step, but its delayed
    // report reaches main only after the requesting window undoes it.
    const peerController=new EditorController(before);
    peerController.adoptProject(structuredClone(h.main.getProject()),'AI edit',{origin:'main',mainEntryId:entry});
    useTimelineStore.getState().undo();
    await vi.waitFor(()=>expect(h.local.getHistorySnapshot()).toEqual([]));
    expect(h.main.getHistorySnapshot()).toEqual([]);
    const original=structuredClone(h.main.getProject());
    h.setBeforeFinalize(async()=>{
      const report={instanceId:'late-real-peer',epoch:peerController.getHistoryEpoch(),
        undo:peerController.getHistorySnapshot(),redo:peerController.getHistoryRedoSnapshot(),
        unhistoryedWrites:peerController.getUnhistoryedWrites()};
      expect(await h.invoke('editor:report-history',h.peer,report)).toMatchObject({success:true});
    });
    h.select();await h.runner.start('r');
    expect(h.notices.at(-1)).toEqual({kind:'error',code:'stale'});
    expect(h.calls.filter(c=>c==='editor:prepare-timecode-sync')).toHaveLength(1);
    expect(h.calls.filter(c=>c==='editor:finalize-timecode-sync')).toHaveLength(1);
    expect(h.main.getProject()).toEqual(original);
    expect(h.main.getHistorySnapshot()).toEqual([]);
    expect(h.main.getHistoryRedoSnapshot()).toEqual([{kind:'local',id:entry,name:'addTrack'}]);
    expect(h.local.getHistorySnapshot()).toEqual([]);
  },60000);

  it('refuses a valid remaining sender when an accepted earlier non-prefix write left durable ledger divergence', async()=>{
    const h=await bridge();
    h.main.addTrack('video','Earlier main step');
    await vi.waitFor(()=>expect(h.local.getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:1}]));
    const stale=h.lastRegistration()!;
    expect(stale.undo).toEqual([{kind:'main',mainEntryId:1}]);
    const peerController=new EditorController(h.main.getProject());
    const report=()=>({instanceId:'peer-valid-controller',epoch:peerController.getHistoryEpoch(),
      undo:peerController.getHistorySnapshot(),redo:peerController.getHistoryRedoSnapshot(),
      unhistoryedWrites:peerController.getUnhistoryedWrites()});
    expect(await h.invoke('editor:report-history',h.peer,report())).toMatchObject({success:true});
    peerController.loadProject(structuredClone(h.main.getProject()));
    expect(await h.invoke('editor:report-history',h.peer,report())).toMatchObject({success:true});
    expect(h.main.getHistorySnapshot()).toEqual([]);
    // This is the actual earlier stale renderer's accepted data write. The
    // production ledger records durable divergence; a mere clean report from
    // the valid peer or closing that stale sender must not hide the conflict.
    expect(await h.invoke('editor:sync-from-renderer',h.sender,h.local.serialize(),aPath,stale))
      .toMatchObject({success:true});
    removeWindow(h.sender.id);
    expect(await h.invoke('editor:report-history',h.peer,report())).toMatchObject({success:true});
    const original=structuredClone(h.main.getProject());
    expect(await h.invoke('editor:prepare-timecode-sync',h.peer,{scopeTimelineId:null,referenceClipId:'r',targetClipIds:['t']}))
      .toEqual({success:false,code:'stale'});
    expect(h.main.getProject()).toEqual(original);
    expect(h.main.getHistorySnapshot()).toEqual([]);
  },60000);

  it('blocks the strict action on durable hard failure even if the transient project guard is cleared',async()=>{
    const prior=useTimelineStore.getState().controller;
    const fresh=new EditorController(createEmptyProject('Fresh test controller'));
    useTimelineStore.setState({controller:fresh});
    useTimelineStore.getState().syncFromController();
    let h:Awaited<ReturnType<typeof bridge>>|undefined;
    try {
      h=await bridge();h.select();
      expect(canTimecodeSyncFrom('r')).toBe(true);
      markHardMainHistoryFailure(fresh);
      useProjectStore.setState({sessionIdentityUnverified:false});
      expect(canTimecodeSyncFrom('r')).toBe(false);
      const calls=h.calls.length;
      await expect(h.mirror.flushForTimecode()).rejects.toThrow('Could not verify the current editor document and history.');
      expect(h.calls).toHaveLength(calls);
      expect(h.main.getHistorySnapshot()).toEqual([]);
    } finally {
      h?.mirror.dispose();
      useTimelineStore.setState({controller:prior});
      useTimelineStore.getState().syncFromController();
    }
  },60000);

  it('uses the exact accepted nonzero sequence when mounting an unloaded renderer onto the live session', async()=>{
    const h=await bridge({mountUnloaded:true});
    const actual=h.inspect();
    expect(actual.sequence).toBe(1);
    expect(h.local.getProject()).toEqual(actual.data);
    const sends=h.calls.filter(c=>c==='editor:sync-from-renderer').length;
    expect(await h.mirror.flushForTimecode()).toEqual({filePath:aPath,documentEpoch:actual.documentEpoch,pathReceipt:actual.sessionPathReceipt});
    expect(h.calls.filter(c=>c==='editor:sync-from-renderer')).toHaveLength(sends);
  },60000);

  it('refuses a legacy-normalized path without raw explicit ownership, even with valid receipt and bytes', async()=>{
    const h=await bridge({omitExplicitKnown:true});h.select();
    await h.runner.start('r');
    expect(h.notices.at(-1)).toEqual({kind:'error',code:'mirror-failed'});
    expect(h.calls).not.toContain('editor:prepare-timecode-sync');
    expect(h.main.getHistorySnapshot()).toEqual([]);
  },60000);
  it('waits for a delayed B history report, refuses its rejected retries, then aligns and undoes only B',async()=>{
    const h=await bridge();
    h.main.addTrack('video','A main history');
    await vi.waitFor(()=>expect(h.local.getHistorySnapshot()).toContainEqual({kind:'main',mainEntryId:1}));
    h.local.addTrack('video','A local history');await h.mirror.flushPending();
    const epochA=h.local.getHistoryEpoch();
    h.local.setPlayhead(42);
    h.main.loadProject(structuredClone(b));markSessionDocumentSwitch(h.session,bPath);
    await vi.waitFor(()=>expect(h.events.some(event=>event.metadata.documentEpoch===1)).toBe(true));
    expect(await h.invoke('editor:sync-from-renderer',h.peer,JSON.stringify(h.main.getProject()),bPath)).toMatchObject({success:true});
    h.hold();await h.mirror.flushPending();await h.held.promise;
    expect(h.local.getProject().name).toBe('B');expect(useProjectStore.getState().filePath).toBe(bPath);
    expect(h.local.getHistoryEpoch()).toBeGreaterThan(epochA);expect(h.local.getHistorySnapshot()).toEqual([]);
    // Existing ordinary flush remains independent of the held report.
    await h.mirror.flushPending();
    h.select(); const failed=h.runner.start('r');
    try {
      await delay(50);
      expect(h.runner.running()).toBe(true);
      expect(h.calls).not.toContain('editor:prepare-timecode-sync');
      h.reject();
    } finally { h.gate.resolve(); }
    await failed;
    expect(h.notices.at(-1)).toEqual({kind:'error',code:'mirror-failed'});
    expect(h.rejectedAttempts).toHaveLength(4); // old delayed delivery + three strict attempts
    expect(h.calls).not.toContain('editor:prepare-timecode-sync');
    expect(h.main.getHistorySnapshot()).toEqual([]);
    h.pass();h.select();
    const bState=h.inspect();
    expect(a.timeline.clips.map(c=>c.id)).toEqual(b.timeline.clips.map(c=>c.id));
    expect(a.media.map(m=>m.id)).toEqual(b.media.map(m=>m.id));
    expect(a.media[1]!.path).not.toBe(b.media[1]!.path);
    h.setAfterPrepare(async reply=>{
      expect(reply).toMatchObject({success:true,baseline:{name:'B'},
        document:{filePath:bPath,documentEpoch:bState.documentEpoch,pathReceipt:bState.sessionPathReceipt}});
    });
    const before=structuredClone(h.local.getProject().timeline.clips);
    await h.runner.start('r');
    expect(h.notices.at(-1)).toEqual({kind:'success',changed:true,count:1,shiftedFrames:0});
    expect(h.main.getProject().timeline.clips.find(c=>c.id==='t')!.startFrame).toBe(45);
    expect(h.local.getProject().timeline.clips.find(c=>c.id==='t')!.startFrame).toBe(45);
    expect(h.local.getHistorySnapshot()).toEqual([{kind:'main',mainEntryId:2}]);
    expect(h.events.find(e=>e.metadata.mainEntryId===2)?.metadata).toMatchObject({
      documentEpoch:1,sessionFilePath:bPath,sessionPathKnown:true,sessionPathReceipt:bState.sessionPathReceipt,
    });
    useTimelineStore.getState().undo();
    await vi.waitFor(()=>expect(h.local.getProject().timeline.clips).toEqual(before));
    expect(h.main.getProject().timeline.clips).toEqual(before);
    expect(h.local.getHistorySnapshot()).toEqual([]);
    expect(h.local.getHistoryRedoSnapshot()).toEqual([{kind:'main',mainEntryId:2}]);
    useTimelineStore.getState().redo();
    await vi.waitFor(()=>expect(h.local.getProject().timeline.clips.find(c=>c.id==='t')!.startFrame).toBe(45));
    expect(h.main.getProject().timeline.clips.find(c=>c.id==='t')!.startFrame).toBe(45);
    expect(h.inspect()).toMatchObject({filePath:bPath,documentEpoch:1,data:{name:'B'}});
    expect(useProjectStore.getState().filePath).toBe(bPath);
    expect(await fs.readFile(aPath,'utf8')).toBe(JSON.stringify(a));
    expect(await fs.readFile(bPath,'utf8')).toBe(JSON.stringify(b));
  },60000);

  it.each(['after-prepare','before-finalize'] as const)(
    'refuses an accepted same-path same-byte renderer replacement %s before the replacement broadcast arrives',
    async stage=>{
      const h=await bridge();
      h.local.addTrack('video','Prior local edit');await h.mirror.flushPending();
      const epoch=h.local.getHistoryEpoch();
      expect(h.local.getHistorySnapshot().some(entry=>entry.kind==='local')).toBe(true);
      h.select();
      const initial=h.inspect(), original=structuredClone(h.main.getProject());
      const replace=async()=>{
        h.holdInbound();
        // Actual renderer replacement marker, not a path-only report.
        expect(await h.invoke('editor:sync-from-renderer',h.peer,JSON.stringify(original),aPath,undefined,true))
          .toMatchObject({success:true,sessionPathKnown:true,sessionPathReplacementLineage:true});
        const next=h.inspect();
        expect(next).toMatchObject({filePath:aPath,documentEpoch:initial.documentEpoch,data:original,
          sessionPathReplacementLineage:true});
        expect(next.sessionPathLineage).not.toBe(initial.sessionPathLineage);
        expect(next.sessionPathReceipt).toBeGreaterThan(initial.sessionPathReceipt);
        // The renderer still holds its old live history until the real
        // replacement transport arrives; bytes alone are identical.
        expect(h.local.getHistoryEpoch()).toBe(epoch);
      };
      if(stage==='after-prepare') h.setAfterPrepare(async reply=>{
        expect(reply).toMatchObject({success:true,document:{filePath:aPath,pathReceipt:initial.sessionPathReceipt}});
        await replace();
      });
      else h.setBeforeFinalize(replace);
      try{
        await h.runner.start('r');
        expect(h.notices.at(-1)).toEqual({kind:'error',code:stage==='after-prepare'?'mirror-failed':'stale'});
        expect(h.calls.filter(c=>c==='editor:finalize-timecode-sync')).toHaveLength(stage==='after-prepare'?0:1);
        expect(h.main.getProject()).toEqual(original);expect(h.main.getHistorySnapshot()).toEqual([]);
        expect(h.local.getHistoryEpoch()).toBe(epoch);
      }finally{h.releaseInbound();}
      await h.mirror.flushPending();
      expect(h.local.getHistoryEpoch()).toBeGreaterThan(epoch);
      expect(h.local.getHistorySnapshot()).toEqual([]);
      expect(h.local.getProject()).toEqual(h.main.getProject());
      expect(useProjectStore.getState().filePath).toBe(aPath);
    },60000,
  );

  it.each(['after-prepare','before-finalize'] as const)(
    'refuses a path A→B→A receipt change %s without history or movement',
    async stage=>{
      const h=await bridge();h.select();
      const initial=h.inspect(), original=h.main.getProject();
      const mutate=async()=>{
        const first=await h.invoke('project:set-session-path',h.peer,bPath);
        const second=await h.invoke('project:set-session-path',h.peer,aPath);
        expect(first).toMatchObject({success:true,sessionPathReceipt:initial.sessionPathReceipt!+1});
        expect(second).toMatchObject({success:true,sessionPathReceipt:initial.sessionPathReceipt!+2});
        expect(h.inspect()).toMatchObject({filePath:aPath,documentEpoch:initial.documentEpoch,
          sessionPathReceipt:initial.sessionPathReceipt!+2,data:original});
      };
      if(stage==='after-prepare')h.setAfterPrepare(async reply=>{
        expect(reply).toMatchObject({success:true,document:{filePath:aPath,pathReceipt:initial.sessionPathReceipt}});
        await mutate();
      });
      else h.setBeforeFinalize(mutate);
      await h.runner.start('r');
      // A changed unobserved receipt fails the second strict flush before
      // dispatch; a change after that flush is refused by the real service.
      expect(h.notices.at(-1)).toEqual({kind:'error',code:stage==='after-prepare'?'mirror-failed':'stale'});
      expect(h.calls.filter(c=>c==='editor:finalize-timecode-sync')).toHaveLength(stage==='after-prepare'?0:1);
      expect(h.main.getProject()).toEqual(original);expect(h.main.getHistorySnapshot()).toEqual([]);
      expect(h.local.getHistorySnapshot()).toEqual([]);
    },60000,
  );
});
