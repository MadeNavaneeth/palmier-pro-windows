import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Project } from '../../shared/types/project';
import { useProjectStore } from '../../renderer/store/project';
import { useTimelineStore } from '../../renderer/store/timeline';
import { createEditorSync, type EditorSync } from '../../renderer/hooks/useEditorSync';
import { addWindow, createSession, resetSessions, type Session, type SessionWindow } from '../sessions';
import { markSessionDocumentSwitch, recordSessionProjectPath } from '../session-project-path';
import { drainWrites } from '../services/project-writer';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
const state = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: Handler) => state.handlers.set(name, handler) },
  app: { getPath: () => os.tmpdir() },
  dialog: { showSaveDialog: async () => { throw new Error('Unexpected Save As'); } },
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
let listener: ((payload: unknown, metadata?: unknown) => void) | undefined;
const events: Array<{ name: string; metadata: Record<string, unknown> }> = [];
const pushes: string[] = [];
const pathReports: Array<string | null> = [];
const initial = () => useTimelineStore.getState().controller;

function win(id: number): SessionWindow {
  return { id, isDestroyed: () => false, send: (channel, payload, metadata) => {
    if (id === 1 && channel === 'editor:apply-from-main') {
      events.push({ name: JSON.parse(String(payload)).name, metadata: metadata as Record<string, unknown> });
      listener?.(payload, metadata);
    }
  } };
}

function main() {
  return invoke('editor:get-state', 1) as { success: boolean; data: Project; filePath: string | null; documentEpoch: number; sequence?: number };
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
  state.handlers.clear(); events.length = 0; pushes.length = 0; pathReports.length = 0;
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
  useProjectStore.setState({ name:'A', filePath:aPath, isLoaded:true, hasUnsavedChanges:false, sessionIdentityUnverified:false, droppedSync:null, undoRefusal:null });
  vi.stubGlobal('window', { palmier: {
    project: {
      save: (json: string, p?: string) => Promise.resolve(invoke('project:save', 1, json, p)),
      recoveryClear: async () => ({ success: true }),
      setSessionPath: (p: string | null) => Promise.resolve(invoke('project:set-session-path', 1, p)),
    },
  } });
  sync = createEditorSync({
    controller: local,
    pullSessionState: async () => {
      const m = main();
      return { project: m.data, filePath: m.filePath, documentEpoch: m.documentEpoch, sequence: m.sequence };
    },
    pushSnapshot: (payload, filePath, history) => {
      pushes.push(payload);
      return Promise.resolve(invoke('editor:sync-from-renderer', 1, payload, filePath, history));
    },
    onApply: cb => { listener = cb; return () => { listener = undefined; }; },
    reportSessionPath: p => {
      pathReports.push(p);
      return Promise.resolve(invoke('project:set-session-path', 1, p));
    },
    reportHistory: registration => Promise.resolve(invoke('editor:report-history', 1, registration)),
  });
  await sync.ready;
  // Real local history exists to distinguish adoption from a mere name change.
  local.addTrack('video','Local A editing history');
  await sync.flushPending();
  events.length = 0; pushes.length = 0; pathReports.length = 0;
});
afterEach(async () => {
  sync?.dispose(); listener = undefined; await drainWrites(); resetSessions(); vi.unstubAllGlobals();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('cursor yield preserves authoritative document identity across queues', () => {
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
      await useProjectStore.getState().save();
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
      await useProjectStore.getState().save();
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
