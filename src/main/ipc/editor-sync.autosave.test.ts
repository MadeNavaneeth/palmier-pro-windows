import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorController } from '../../shared/editor/controller';
import { createEmptyProject, type Project } from '../../shared/types/project';
import { useTimelineStore } from '../../renderer/store/timeline';
import { useProjectStore } from '../../renderer/store/project';
import { startAutosave, subscribeAutosaveChanges } from '../../renderer/hooks/useAutosave';
import { createEditorSync, type EditorSync } from '../../renderer/hooks/useEditorSync';
import { addWindow, createSession, resetSessions, type SessionWindow } from '../sessions';
import { consumeSessionProjectPathAnnouncement, recordSessionProjectPath } from '../session-project-path';

type Handler = (event: { sender: { id:number } }, ...args: unknown[]) => unknown;
const mocks=vi.hoisted(()=>({handlers:new Map<string,Handler>()}));
vi.mock('electron',()=>({
  ipcMain:{handle:(channel:string,handler:Handler)=>mocks.handlers.set(channel,handler)},
  BrowserWindow:{fromWebContents:()=>null},
}));
vi.mock('../ai/executor',()=>({ToolExecutor:class {}}));
const {attachSessionEditorPush,registerEditorSyncHandlers}=await import('./editor-sync');

function invoke(channel:string,id:number,...args:unknown[]):unknown {
  const handler=mocks.handlers.get(channel);
  if(!handler)throw new Error(`Missing handler ${channel}`);
  return handler({sender:{id}},...args);
}

let sync:EditorSync|undefined;
let cleanup: (()=>void)|undefined;
beforeEach(()=>{
  vi.useFakeTimers();
  resetSessions();
  mocks.handlers.clear();
});
afterEach(()=>{
  cleanup?.();
  cleanup=undefined;
  sync?.dispose();
  sync=undefined;
  resetSessions();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('recovery subscription for verified silent peer adoption',()=>{
  it.each(['clean','dirty','cursor-only'] as const)('refreshes recovery scheduling after an authority read outlasts the debounce (%s)',async mode=>{
    const session=createSession(), controller=session.controller;
    const aPath='/synthetic/A.vproj';
    controller.loadProject(createEmptyProject('A'));
    recordSessionProjectPath(session,aPath);
    const local=useTimelineStore.getState().controller;
    local.loadProject(structuredClone(controller.getProject()));
    useTimelineStore.getState().syncFromController();
    useProjectStore.setState({name:'A',filePath:aPath,isLoaded:true,hasUnsavedChanges:false,
      sessionIdentityUnverified:false,droppedSync:null,undoRefusal:null,
      documentSwitchRevision:0,confirmedSavePathRevision:0,openCoordinator:null});
    let listener: ((payload:unknown,metadata?:unknown)=>void)|undefined;
    const windowFor=(id:number):SessionWindow=>({id,isDestroyed:()=>false,send:(channel,payload,metadata)=>{
      if(id!==1||channel!=='editor:apply-from-main')return;
      const tag=metadata as Record<string,unknown>;
      // The real sibling write is accepted by main; this window receives the
      // legacy metadata shape, forcing the actual bounded authority pull.
      listener?.(payload,tag.source==='renderer'?{source:'renderer',sequence:tag.sequence}:tag);
    }});
    addWindow(session.id,windowFor(1));
    addWindow(session.id,windowFor(2));
    registerEditorSyncHandlers();
    attachSessionEditorPush(session);

    let pulls=0;
    let releaseAuthority!:()=>void;
    const authority=new Promise<void>(resolve=>{releaseAuthority=resolve;});
    const pushes:string[]=[];
    sync=createEditorSync({
      controller:local,
      pullSessionState:async()=>{
        pulls++;
        if(pulls>1)await authority;
        const live=invoke('editor:get-state',1) as {
          data:Project;filePath:string|null;documentEpoch:number;sequence:number;
          sessionPathReceipt:number;sessionPathKnown:boolean;sessionPathLineage?:number;sessionPathSavePromotion?:true;sessionPathReplacementLineage?:true;
          mainHistory:{undo:number[];redo:number[]};
        };
        return {project:live.data,filePath:live.filePath,documentEpoch:live.documentEpoch,
          sequence:live.sequence,sessionPathReceipt:live.sessionPathReceipt,sessionPathKnown:live.sessionPathKnown,
          sessionPathLineage:live.sessionPathLineage,sessionPathSavePromotion:live.sessionPathSavePromotion,sessionPathReplacementLineage:live.sessionPathReplacementLineage,mainHistory:live.mainHistory};
      },
      pushSnapshot:async(payload,filePath,history)=>{
        pushes.push(payload);
        return invoke('editor:sync-from-renderer',1,payload,filePath,history);
      },
      onApply:cb=>{listener=cb;return()=>{listener=undefined;};},
      reportSessionPath:async filePath=>{
        consumeSessionProjectPathAnnouncement(session,filePath);
        return {success:true};
      },
      reportHistory:async registration=>invoke('editor:report-history',1,registration),
    });
    await sync.ready;
    pushes.length=0;
    if(mode==='dirty')useProjectStore.setState({hasUnsavedChanges:true});

    const recovery:Project[]=[];
    const autosave=vi.fn(async (_name:string,_path:string|null,data:string)=>{
      recovery.push(JSON.parse(data) as Project);
      return {success:true};
    });
    const recoveryClear=vi.fn(async()=>({success:true}));
    vi.stubGlobal('window',{palmier:{project:{autosave,recoveryClear}},
      addEventListener:vi.fn(), removeEventListener:vi.fn()});
    // Real #245 production autosave subscription, debounce, and dirty gate;
    // simulate only the write/recoveryClear transport to avoid disk I/O.
    cleanup=startAutosave(local,12);
    local.setPlayhead(42);
    await vi.advanceTimersByTimeAsync(0);

    const sibling=new EditorController(structuredClone(controller.getProject()));
    if(mode!=='cursor-only')sibling.addTrack('video','Accepted peer edit');
    sibling.setPlayhead(20);
    expect(await invoke('editor:sync-from-renderer',2,sibling.serialize(),aPath)).toMatchObject({success:true});
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(true);
    const flush=sync.flushPending();
    try {
      await vi.advanceTimersByTimeAsync(12);
      expect(pulls).toBe(2);
      expect(recovery).toHaveLength(mode==='dirty'?1:0);
      if(mode==='dirty')expect(recovery[0]?.timeline.playheadFrame).toBe(42);

      releaseAuthority();
      await flush;
      await vi.advanceTimersByTimeAsync(12);
      expect(local.getProject()).toEqual(controller.getProject());
      expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
      expect(pushes).toHaveLength(0);
      if(mode==='cursor-only'){
        expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
        expect(recovery).toHaveLength(0);
      }else{
        expect(useProjectStore.getState().hasUnsavedChanges).toBe(true);
        expect(recovery).toHaveLength(mode==='dirty'?2:1);
        expect(recovery.at(-1)).toEqual(controller.getProject());
        expect(recovery.at(-1)?.timeline.tracks.some(t=>t.name==='Accepted peer edit')).toBe(true);
      }
      // Cleanup must also cancel a store-only fallback queued in this turn.
      const writes=recovery.length;
      local.setProjectSilent(structuredClone(local.getProject()));
      useTimelineStore.getState().syncFromController();
      cleanup();
      cleanup=undefined;
      await vi.advanceTimersByTimeAsync(12);
      expect(recovery).toHaveLength(writes);
      expect(recoveryClear).not.toHaveBeenCalled();
    }finally{releaseAuthority();}
  });

  it('coalesces normal controller/store notifications and cancels a queued silent fallback on disposal',async()=>{
    const local=useTimelineStore.getState().controller;
    local.loadProject(createEmptyProject('Coalesce'));
    useTimelineStore.getState().syncFromController();
    const schedule=vi.fn();
    cleanup=subscribeAutosaveChanges(local,schedule);
    local.setPlayhead(17);await vi.advanceTimersByTimeAsync(0);
    expect(schedule).toHaveBeenCalledTimes(1);
    const silent=structuredClone(local.getProject());silent.timeline.playheadFrame=18;
    local.setProjectSilent(silent);useTimelineStore.getState().syncFromController();
    await vi.advanceTimersByTimeAsync(0);expect(schedule).toHaveBeenCalledTimes(2);
    local.setProjectSilent(structuredClone(silent));useTimelineStore.getState().syncFromController();
    cleanup();cleanup=undefined;
    await vi.advanceTimersByTimeAsync(0);expect(schedule).toHaveBeenCalledTimes(2);
  });
});
