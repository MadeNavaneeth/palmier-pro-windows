import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Project, type ProjectOpenBaseline, type ProjectOpenPreparedResult, type ProjectOpenCommitResult } from '../../shared/types/project';
import { addWindow, createSession, resetSessions } from '../sessions';
import { atomicWriteFile, drainWrites, enqueueWrite, pendingWriteCount, writeProjectFile } from '../services/project-writer';

type MockHandler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;
const state = vi.hoisted(() => ({
  handlers: new Map<string, MockHandler>(),
  pickedPath: '',
  recent: [] as string[],
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: MockHandler) => state.handlers.set(name, fn) },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [state.pickedPath] }) },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
}));
vi.mock('../services/recent-projects', () => ({
  loadRecentProjects: () => state.recent.slice(),
  recordRecentProject: (filePath: string) => state.recent.unshift(filePath),
}));
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));
const { registerProjectHandlers } = await import('./project');
const { registerEditorSyncHandlers } = await import('./editor-sync');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function invoke(channel: string, senderId: number, ...args: unknown[]): unknown {
  const handler = state.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler: ${channel}`);
  return handler({ sender: { id: senderId } }, ...args);
}

function mainState(senderId = 1): { success: boolean; data: Project; filePath: string | null; documentEpoch: number } {
  return invoke('editor:get-state', senderId) as ReturnType<typeof mainState>;
}

function prepare(filePath: string, senderId = 1): Promise<ProjectOpenPreparedResult> {
  state.pickedPath = filePath;
  const current = mainState(senderId);
  if (!current.success) throw new Error('No live session for picker test');
  const baseline: ProjectOpenBaseline = {
    documentEpoch: current.documentEpoch,
    filePath: current.filePath,
    data: JSON.stringify(current.data),
  };
  return Promise.resolve(invoke('project:open', senderId, baseline) as ProjectOpenPreparedResult);
}

function commit(token: string, senderId = 1): Promise<ProjectOpenCommitResult> {
  return Promise.resolve(invoke('project:commit-open', senderId, token) as ProjectOpenCommitResult);
}

function discard(token: string, senderId = 1): { success: boolean } {
  return invoke('project:discard-open', senderId, token) as { success: boolean };
}
const projectJson = (name: string) => JSON.stringify(createEmptyProject(name));
let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-read-order-'));
  resetSessions();
  state.handlers.clear();
  state.recent.length = 0;
  state.pickedPath = '';
  // A later picker in the same session intentionally supersedes its earlier
  // preparation. Distinct sessions exercise independent destination queues.
  for (const id of [1, 2]) {
    const session = createSession();
    addWindow(session.id, { id, isDestroyed: () => false, send: () => {} });
  }
  registerProjectHandlers();
  registerEditorSyncHandlers();
});
afterEach(async () => {
  await drainWrites();
  resetSessions();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('project picker read ordering', () => {
  it('reads the latest queued atomic save but does not block another file', async () => {
    const target = path.join(dir, 'same.vproj');
    const otherPath = path.join(dir, 'other.vproj');
    await fs.writeFile(target, projectJson('Old'));
    await fs.writeFile(otherPath, projectJson('Other'));
    const newest = projectJson('Newest');
    const entered = deferred(), release = deferred();
    const prior = enqueueWrite(target, async () => {
      entered.resolve();
      await release.promise;
      await atomicWriteFile(target, newest);
    });
    await entered.promise;
    let sameSettled = false, otherSettled = false;
    const same = prepare(target, 1).then(result => { sameSettled = true; return result; });
    const other = prepare(otherPath, 2).then(result => { otherSettled = true; return result; });
    try {
      await vi.waitFor(() => expect(pendingWriteCount(target)).toBe(2));
      await vi.waitFor(() => expect(otherSettled).toBe(true));
      expect(sameSettled).toBe(false);
      const otherSelected = await other;
      expect(otherSelected).toMatchObject({ success: true, path: otherPath });
      expect(JSON.parse(otherSelected.data!).name).toBe('Other');
      expect(mainState(1).filePath).toBeNull();
      expect(mainState(2).filePath).toBeNull();
      expect(state.recent).toEqual([]);
      if (!otherSelected.success) throw new Error('Could not prepare the independent project');
      // The unrelated session can commit while the same-target read waits.
      expect(await commit(otherSelected.openToken, 2)).toMatchObject({ success: true, path: otherPath });
      expect(mainState(2)).toMatchObject({ filePath: otherPath, data: { name: 'Other' } });
      expect(mainState(1).filePath).toBeNull();
      expect(state.recent).toEqual([otherPath]);
    } finally {
      release.resolve();
      await Promise.allSettled([prior, same, other]);
    }
    const selected = await same;
    expect(selected).toMatchObject({ success: true, path: target, data: newest });
    expect(mainState(1).filePath).toBeNull();
    expect(state.recent).toEqual([otherPath]);
    if (!selected.success) throw new Error('Could not prepare the queued project');
    expect(await commit(selected.openToken, 1)).toMatchObject({ success: true, path: target });
    expect(mainState(1)).toMatchObject({ filePath: target, data: { name: 'Newest' } });
    expect(mainState(2)).toMatchObject({ filePath: otherPath, data: { name: 'Other' } });
    expect(state.recent).toEqual([target, otherPath]);
    await drainWrites();
    expect(pendingWriteCount()).toBe(0);
  });

  it('reads existing bytes after a failed queued save and drains the queue', async () => {
    const target = path.join(dir, 'existing.vproj');
    const old = projectJson('Existing');
    await fs.writeFile(target, old);
    const entered = deferred(), release = deferred();
    const prior = enqueueWrite(target, async () => {
      entered.resolve();
      await release.promise;
      throw new Error('Simulated disk failure');
    });
    // Attach rejection handling before the release to avoid an unhandled rejection.
    const outcome = prior.catch(err => String(err));
    await entered.promise;
    let settled = false;
    const same = prepare(target).then(result => { settled = true; return result; });
    try {
      await vi.waitFor(() => expect(pendingWriteCount(target)).toBe(2));
      expect(settled).toBe(false);
    } finally {
      release.resolve();
      await Promise.allSettled([outcome, same]);
    }
    expect(await outcome).toContain('Simulated disk failure');
    const selected = await same;
    expect(selected).toMatchObject({ success: true, data: old, path: target });
    expect(mainState().filePath).toBeNull();
    expect(state.recent).toEqual([]);
    if (!selected.success) throw new Error('Could not prepare the previous on-disk project');
    expect(discard(selected.openToken)).toEqual({ success: true });
    expect(await commit(selected.openToken)).toMatchObject({ success: false });
    expect(mainState().filePath).toBeNull();
    expect(state.recent).toEqual([]);
    await drainWrites();
    expect(pendingWriteCount()).toBe(0);
  });

  it('allows subsequent writes and reads after a failed load', async () => {
    const target = path.join(dir, 'missing.vproj');
    expect(await prepare(target)).toMatchObject({ success: false, error: expect.any(String) });
    expect(mainState().filePath).toBeNull();
    expect(state.recent).toEqual([]);
    const saved = projectJson('Created');
    await writeProjectFile(target, saved);
    const selected = await prepare(target);
    expect(selected).toMatchObject({ success: true, data: saved, path: target });
    expect(mainState().filePath).toBeNull();
    if (!selected.success) throw new Error('Could not prepare the created project');
    expect(await commit(selected.openToken)).toMatchObject({ success: true, path: target });
    expect(mainState()).toMatchObject({ filePath: target, data: { name: 'Created' } });
    expect(state.recent).toEqual([target]);
    await drainWrites();
    expect(pendingWriteCount()).toBe(0);
  });
});
