/**
 * Held actual MediaBin import callbacks across a committed project open.
 * The event props are captured from React's real server-rendered component;
 * only the reply is held, not the real main IPC/ffprobe/project machinery.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as JSXRuntime from 'react/jsx-runtime';
import type * as JSXDevRuntime from 'react/jsx-dev-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { pathToFileURL } from 'url';
import type { PalmierAPI } from '../../preload/index';
import { createEmptyProject, type Project } from '../../shared/types/project';
import type { MediaProbeResult } from '../media/probe';
import { useTimelineStore } from '../../renderer/store/timeline';
import { useProjectStore } from '../../renderer/store/project';
import { createEditorSync, type EditorSync } from '../../renderer/hooks/useEditorSync';
import { startAutosave } from '../../renderer/hooks/useAutosave';
import { addWindow, createSession, resetSessions, type Session } from '../sessions';
import { recordSessionProjectPath } from '../session-project-path';
import { drainWrites } from '../services/project-writer';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
type EventCallback = (...args: unknown[]) => unknown;
type Mode = 'drop' | 'picker' | 'xml';
const state = vi.hoisted(() => {
  const callbacks = new Map<string, EventCallback>();
  return {
    handlers: new Map<string, Handler>(),
    listeners: new Map<string, Set<EventCallback>>(),
    exposed: new Map<string, unknown>(),
    callbacks,
    userData: '', source: '', selectedProject: '', selectedXml: '',
    hold: null as null | { channel: string; seen: (value: unknown) => void; wait: Promise<void> },
    holdCommit: null as null | { seen: (value: unknown) => void; wait: Promise<void> },
    refuseCommit: false,
    failAuthorityPull: false,
    observe(type: unknown, value: unknown) {
      if (typeof type !== 'string' || typeof value !== 'object' || value === null) return;
      const props = value as Record<string, unknown>;
      if (typeof props.onDrop === 'function' && props.onDrop.name === 'handleFileDrop') {
        callbacks.set('drop', props.onDrop as EventCallback);
      }
      if (typeof props.onClick !== 'function') return;
      if (props['data-tour-anchor'] === 'import') callbacks.set('picker', props.onClick as EventCallback);
      if (props['data-import-xml'] !== undefined) callbacks.set('xml', props.onClick as EventCallback);
    },
  };
});
vi.mock('react/jsx-runtime', async (load) => {
  const runtime = await load<typeof JSXRuntime>();
  return {
    ...runtime,
    jsx: (...args: Parameters<typeof runtime.jsx>) => {
      state.observe(args[0], args[1]);
      return runtime.jsx(...args);
    },
    jsxs: (...args: Parameters<typeof runtime.jsxs>) => {
      state.observe(args[0], args[1]);
      return runtime.jsxs(...args);
    },
  };
});
vi.mock('react/jsx-dev-runtime', async (load) => {
  const runtime = await load<typeof JSXDevRuntime>();
  return {
    ...runtime,
    jsxDEV: (...args: Parameters<typeof runtime.jsxDEV>) => {
      state.observe(args[0], args[1]);
      return runtime.jsxDEV(...args);
    },
  };
});
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler) => state.handlers.set(channel, fn) },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      const handler = state.handlers.get(channel);
      if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
      if (channel === 'project:commit-open' && state.refuseCommit) {
        // Expire the actual one-use token via its real handler; no fake
        // refused commit receipt or changed project data.
        const discard = state.handlers.get('project:discard-open');
        if (!discard) throw new Error('Missing actual discard-open handler');
        await discard({ sender: { id: 1 } }, args[0]);
      }
      const reply = await handler({ sender: { id: 1 } }, ...args);
      if (channel === 'editor:get-state' && state.failAuthorityPull) {
        throw new Error('Actual authority reply could not be delivered');
      }
      const commit = state.holdCommit;
      if (channel === 'project:commit-open' && commit) {
        commit.seen(reply);
        await commit.wait;
      }
      const hold = state.hold;
      if (hold?.channel === channel) {
        hold.seen(reply);
        await hold.wait;
      }
      return reply;
    },
    on: (channel: string, listener: EventCallback) => {
      let set = state.listeners.get(channel);
      if (!set) state.listeners.set(channel, set = new Set());
      set.add(listener);
    },
    removeListener: (channel: string, listener: EventCallback) => state.listeners.get(channel)?.delete(listener),
  },
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => state.exposed.set(key, api) },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showOpenDialog: async (_window: unknown, opts: { title?: string }) => ({
    canceled: false,
    filePaths: [opts.title === 'Import Media' ? state.source
      : opts.title === 'Import Final Cut XML' ? state.selectedXml : state.selectedProject],
  }) },
  app: { getPath: () => state.userData },
  webUtils: { getPathForFile: (file: { path?: string }) => file.path ?? '' },
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));
vi.mock('../services/recent-projects', () => ({
  recordRecentProject: () => {},
  loadRecentProjects: () => [],
}));
const { registerProjectHandlers } = await import('./project');
const { registerMediaHandlers } = await import('./media');
const { registerAutosaveHandlers, recoveryFileForSession } = await import('./autosave');
const { registerEditorSyncHandlers, attachSessionEditorPush } = await import('./editor-sync');
const { MediaBin } = await import('../../renderer/components/MediaBin');
await import('../../preload/index');
const api = state.exposed.get('palmier') as PalmierAPI;
const toolsAvailable = ['ffmpeg', 'ffprobe'].every(tool => {
  const result = spawnSync(tool, ['-version'], { windowsHide: true, timeout: 10_000, killSignal: 'SIGKILL' });
  if (result.error && (result.error as NodeJS.ErrnoException).code !== 'ENOENT') throw result.error;
  return result.status === 0;
});
if (process.env.CI && !toolsAvailable) throw new Error('FFmpeg/ffprobe unavailable in import document CI fixture');

let dir = '', aPath = '', bPath = '', recoveryPath = '';
let session: Session, sync: EditorSync | undefined, stopAutosave: (() => void) | undefined;
let releaseImport: (() => void) | undefined, activeImport: Promise<unknown> | undefined;
let releaseCommit: (() => void) | undefined;
let activeOpen: Promise<{ opened: boolean; error?: string }> | undefined;
const local = () => useTimelineStore.getState().controller;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function fixture(name: 'A' | 'B'): Project {
  const project = createEmptyProject(name);
  project.media = [{
    id: 'reused-asset', path: path.join(dir, `${name}-original.wav`),
    filename: `${name}-original.wav`, type: 'audio', duration: 60, fileSize: 1,
    addedAt: '2026-01-01T00:00:00.000Z', audioCodec: 'pcm_s16le',
  }];
  if (name === 'B') project.settings.fps = 60;
  return project;
}

async function readRecovery(): Promise<string | undefined> {
  try { return await fs.readFile(recoveryPath, 'utf8'); }
  catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function holdRealImport(mode: Mode): Promise<void> {
  state.callbacks.clear();
  const markup = renderToStaticMarkup(React.createElement(MediaBin));
  expect(markup).toContain('data-tour-anchor="import"');
  const action = state.callbacks.get(mode);
  if (!action) throw new Error(`Missing actual MediaBin ${mode} callback`);
  let reached!: (result: unknown) => void;
  const reply = new Promise<unknown>(resolve => { reached = resolve; });
  const wait = new Promise<void>(resolve => { releaseImport = resolve; });
  const channel = mode === 'drop' ? 'media:import-paths' : mode === 'picker' ? 'media:import' : 'media:fcpxml-open';
  state.hold = { channel, seen: reached, wait };
  activeImport = Promise.resolve(mode === 'drop'
    ? action({ preventDefault() {}, dataTransfer: { types: ['Files'], files: [{ path: state.source }] } })
    : action());
  const response = await Promise.race([reply, activeImport.then(() => {
    throw new Error(`MediaBin ${mode} completed before the expected held IPC reply`);
  })]) as {
    success: boolean;
    files?: MediaProbeResult[];
    plan?: { clips: unknown[]; sequences?: unknown[] };
    assets?: Array<{ probe: MediaProbeResult | null }>;
  };
  expect(response.success).toBe(true);
  if (mode === 'xml') {
    expect(response.assets?.[0]?.probe?.path).toBe(state.source);
    expect((response.plan?.clips.length ?? 0) + (response.plan?.sequences?.length ?? 0)).toBeGreaterThan(0);
  } else {
    expect(response.files?.[0]?.path).toBe(state.source);
    expect(response.files?.[0]?.duration).toBeGreaterThan(0);
  }
}

async function holdActualOpenCommit(refused = false): Promise<void> {
  state.refuseCommit = refused;
  let reached!: (result: unknown) => void;
  const reply = new Promise<unknown>(resolve => { reached = resolve; });
  const wait = new Promise<void>(resolve => { releaseCommit = resolve; });
  state.holdCommit = { seen: reached, wait };
  activeOpen = useProjectStore.getState().openExisting().then(
    () => ({ opened: true }),
    (error: unknown) => ({ opened: false, error: error instanceof Error ? error.message : String(error) }),
  );
  // The main handler has already actually committed/refused before its
  // reply is held. This is not just a paused file chooser.
  expect(await Promise.race([reply, activeOpen.then(() => {
    throw new Error('Open completed before the expected held commit receipt');
  })])).toMatchObject({ success: !refused });
}

async function releaseImportDuringOpen(): Promise<void> {
  const old = structuredClone(local().getProject());
  const history = local().getHistorySnapshot();
  const revision = useProjectStore.getState().documentSwitchRevision;
  let completed = false;
  void activeImport!.then(() => { completed = true; }, () => { completed = true; });
  releaseImport?.();
  await sleep(30);
  expect(completed).toBe(false);
  expect(local().getProject()).toEqual(old);
  expect(local().getHistorySnapshot()).toEqual(history);
  expect(useProjectStore.getState()).toMatchObject({
    name: 'A', filePath: aPath, hasUnsavedChanges: false, documentSwitchRevision: revision,
  });
}

describe.skipIf(!toolsAvailable)('actual MediaBin import response document identity', () => {
  beforeEach(async () => {
    state.handlers.clear(); state.listeners.clear(); state.callbacks.clear(); state.hold = null;
    state.holdCommit = null; state.refuseCommit = false; state.failAuthorityPull = false;
    resetSessions();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-media-import-doc-'));
    state.userData = dir;
    state.source = path.join(dir, 'synthetic.mp4');
    state.selectedXml = path.join(dir, 'old-A.fcpxml');
    aPath = path.join(dir, 'A.vproj'); bPath = path.join(dir, 'B.vproj');
    state.selectedProject = bPath;
    // Synthetic black video only; real installed FFmpeg and probe process.
    execFileSync('ffmpeg', ['-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=25:d=0.48',
      '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', state.source], {
      windowsHide: true, timeout: 20_000, killSignal: 'SIGKILL',
    });
    const sourceUrl = pathToFileURL(state.source).href;
    await fs.writeFile(state.selectedXml, `<?xml version="1.0"?>
<fcpxml version="1.11"><resources><format id="r1" frameDuration="1/30s" width="16" height="16"/>
<asset id="r2" name="A clip" start="0s" duration="1s" hasVideo="1" format="r1">
<media-rep kind="original-media" src="${sourceUrl}"/></asset></resources>
<library><event name="A event"><project name="A import"><sequence format="r1" duration="1s">
<spine><asset-clip ref="r2" name="A clip" offset="0s" start="0s" duration="1s"/></spine>
</sequence></project></event></library></fcpxml>`);
    const a = fixture('A'), b = fixture('B');
    await Promise.all([fs.writeFile(aPath, JSON.stringify(a)), fs.writeFile(bPath, JSON.stringify(b))]);

    vi.stubGlobal('window', {
      palmier: api, localStorage: { getItem: () => null, setItem: () => {} },
      addEventListener: () => {}, removeEventListener: () => {}, location: { search: '' },
    });
    session = createSession();
    session.controller.loadProject(a);
    recordSessionProjectPath(session, aPath);
    addWindow(session.id, { id: 1, isDestroyed: () => false, send: (channel, ...args) => {
      for (const listener of state.listeners.get(channel) ?? []) listener({}, ...args);
    } });
    addWindow(session.id, { id: 2, isDestroyed: () => false, send: () => {} });
    registerProjectHandlers(); registerMediaHandlers(); registerAutosaveHandlers(); registerEditorSyncHandlers();
    attachSessionEditorPush(session);
    recoveryPath = recoveryFileForSession(path.join(dir, 'recovery'), session.id);

    const controller = local();
    controller.loadProject(session.controller.getProject());
    useTimelineStore.getState().syncFromController();
    useProjectStore.setState({
      name: 'A', filePath: aPath, isLoaded: true, hasUnsavedChanges: false,
      sessionIdentityUnverified: false, documentSwitchRevision: 0, confirmedSavePathRevision: 0,
      openCoordinator: null, undoRefusal: null, droppedSync: null, openRefusal: null,
    });
    sync = createEditorSync({
      controller,
      pullSessionState: async () => {
        const result = await api.editor.getState();
        return { ...result, project: result.data };
      },
      pushSnapshot: (...args) => api.editor.syncState(...args),
      onApply: cb => api.on('editor:apply-from-main', cb),
      reportSessionPath: (...args) => api.project.setSessionPath(...args),
      reportHistory: registration => api.editor.reportHistory(registration),
      requestMainHistory: (direction, id) => direction === 'undo' ? api.editor.undo(id) : api.editor.redo(id),
    });
    await sync.ready;
    stopAutosave = startAutosave(controller, 20);
    expect(useProjectStore.getState().hasUnsavedChanges).toBe(false);
  }, 45_000);

  afterEach(async () => {
    releaseImport?.(); releaseCommit?.();
    state.failAuthorityPull = false;
    await Promise.allSettled([activeImport, activeOpen]);
    activeImport = undefined; releaseImport = undefined; state.hold = null;
    activeOpen = undefined; releaseCommit = undefined; state.holdCommit = null;
    stopAutosave?.(); stopAutosave = undefined;
    sync?.dispose(); sync = undefined;
    await drainWrites();
    resetSessions(); vi.unstubAllGlobals();
    if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 45_000);

  it.each(['drop', 'picker', 'xml'] as const)('does not apply a completed A %s reply after actually opening B', async mode => {
    await holdRealImport(mode);
    await useProjectStore.getState().openExisting();
    await sleep(70);
    const before = structuredClone(local().getProject());
    const history = local().getHistorySnapshot(), redo = local().getHistoryRedoSnapshot();
    const epoch = local().getHistoryEpoch(), revision = useProjectStore.getState().documentSwitchRevision;
    const main = await api.editor.getState();
    const mainEpoch = session.controller.getHistoryEpoch(), mainHistory = main.mainHistory;
    const recovery = await readRecovery();
    expect(before.name).toBe('B');
    expect(before.media.map(asset => [asset.id, asset.filename])).toEqual([['reused-asset', 'B-original.wav']]);
    expect(history).toEqual([]);
    expect(useProjectStore.getState()).toMatchObject({ filePath: bPath, hasUnsavedChanges: false });
    expect(main).toMatchObject({ filePath: bPath, data: before });

    releaseImport?.();
    await activeImport;
    await sync!.flushPending();
    await sleep(70);

    expect(local().getProject()).toEqual(before);
    expect(local().getHistorySnapshot()).toEqual(history);
    expect(local().getHistoryRedoSnapshot()).toEqual(redo);
    expect(local().getHistoryEpoch()).toBe(epoch);
    expect(useProjectStore.getState()).toMatchObject({
      name: 'B', filePath: bPath, hasUnsavedChanges: false, documentSwitchRevision: revision,
    });
    expect(await api.editor.getState()).toMatchObject({ filePath: bPath, data: before, mainHistory });
    expect(session.controller.getHistoryEpoch()).toBe(mainEpoch);
    expect(await readRecovery()).toBe(recovery);
  }, 15000);

  it.each(['drop', 'picker', 'xml'] as const)('still applies a valid %s reply after an ordinary same-document edit', async mode => {
    await holdRealImport(mode);
    const controller = local();
    const epoch = controller.getHistoryEpoch(), revision = useProjectStore.getState().documentSwitchRevision;
    controller.addTrack('video', 'Unrelated local edit');
    await sync!.flushPending();
    const before = controller.getHistorySnapshot();
    releaseImport?.();
    await activeImport;
    await sync!.flushPending();
    expect(controller.getProject().name).toBe('A');
    expect(controller.getProject().timeline.tracks.some(track => track.name === 'Unrelated local edit')).toBe(true);
    expect(controller.getProject().media.map(asset => asset.path)).toContain(state.source);
    expect(controller.getHistorySnapshot().length).toBeGreaterThan(before.length);
    if (mode === 'xml') expect(controller.getProject().timeline.clips).toHaveLength(1);
    expect(controller.getHistoryEpoch()).toBe(epoch);
    expect(useProjectStore.getState()).toMatchObject({
      filePath: aPath, hasUnsavedChanges: true, documentSwitchRevision: revision,
    });
    expect((await api.editor.getState()).data).toEqual(controller.getProject());
    await vi.waitFor(async () => {
      const snapshot = JSON.parse((await readRecovery()) ?? '{}') as { data?: string; projectFilePath?: string };
      expect(snapshot.projectFilePath).toBe(aPath);
      expect((JSON.parse(snapshot.data ?? '{}') as Project).media.map(asset => asset.path)).toContain(state.source);
    }, { timeout: 3000 });
  }, 15000);
  it.each(['drop', 'picker', 'xml'] as const)('does not let an old A %s completion win over an already committed B while its receipt is held', async mode => {
    await holdRealImport(mode);
    await holdActualOpenCommit();
    const accepted = await api.editor.getState();
    expect(accepted).toMatchObject({filePath:bPath, data:{name:'B'}});
    expect(local().getProject().name).toBe('A');
    expect(useProjectStore.getState().sessionIdentityUnverified).toBe(false);
    const recovery = await readRecovery();

    await releaseImportDuringOpen();
    releaseCommit?.();
    expect(await activeOpen).toEqual({ opened:true });
    await activeImport;
    await sync!.flushPending();
    await sleep(70);

    expect(local().getProject()).toEqual(accepted.data);
    expect(local().getHistorySnapshot()).toEqual([]);
    expect(local().getHistoryRedoSnapshot()).toEqual([]);
    expect(useProjectStore.getState()).toMatchObject({
      name:'B', filePath:bPath, hasUnsavedChanges:false,
    });
    expect((await api.editor.getState()).data).toEqual(accepted.data);
    expect((await api.editor.getState()).filePath).toBe(bPath);
    expect(await readRecovery()).toBe(recovery);
  }, 30000);

  it('resumes the old A import after a definitively refused Open leaves the same document', async () => {
    await holdRealImport('drop');
    await holdActualOpenCommit(true);
    expect((await api.editor.getState()).filePath).toBe(aPath);
    const epoch = local().getHistoryEpoch(), revision = useProjectStore.getState().documentSwitchRevision;
    await releaseImportDuringOpen();
    releaseCommit?.();
    expect(await activeOpen).toMatchObject({ opened:false });
    await activeImport;
    await sync!.flushPending();
    expect(local().getProject().name).toBe('A');
    expect(local().getProject().media.map(asset => asset.path)).toContain(state.source);
    expect(local().getHistoryEpoch()).toBe(epoch);
    expect(useProjectStore.getState()).toMatchObject({
      filePath:aPath, hasUnsavedChanges:true, documentSwitchRevision:revision,
    });
    expect((await api.editor.getState()).data).toEqual(local().getProject());
  }, 30000);

  it('refuses old media authoring when the committed Open cannot verify its authority receipt', async () => {
    await holdRealImport('drop');
    await holdActualOpenCommit();
    const old = structuredClone(local().getProject());
    const accepted = await api.editor.getState();
    const recovery = await readRecovery();
    expect(accepted).toMatchObject({filePath:bPath, data:{name:'B'}});
    await releaseImportDuringOpen();
    state.failAuthorityPull = true;
    releaseCommit?.();
    expect(await activeOpen).toMatchObject({ opened:false, error:expect.stringMatching(/could not be verified/i) });
    await activeImport;
    state.failAuthorityPull = false;
    await sleep(70);
    expect(local().getProject()).toEqual(old);
    expect(local().getHistorySnapshot()).toEqual([]);
    expect(useProjectStore.getState()).toMatchObject({filePath:aPath, hasUnsavedChanges:false});
    expect(useProjectStore.getState().openCoordinator?.asyncDocumentAuthority?.()).toBe(false);
    expect(await api.editor.getState()).toMatchObject({filePath:bPath, data:accepted.data});
    expect(await readRecovery()).toBe(recovery);
  }, 30000);

});
