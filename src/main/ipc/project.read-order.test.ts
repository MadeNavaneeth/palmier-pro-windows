import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject } from '../../shared/types/project';
import { atomicWriteFile, drainWrites, enqueueWrite, pendingWriteCount, writeProjectFile } from '../services/project-writer';

type OpenResult = { success: boolean; data?: string; path?: string; error?: string };
const state = vi.hoisted(() => ({
  handlers: new Map<string, () => Promise<OpenResult>>(),
  pickedPath: '',
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (event: unknown) => Promise<OpenResult>) =>
    state.handlers.set(name, () => fn(null)) },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [state.pickedPath] }) },
  BrowserWindow: { getFocusedWindow: () => null },
}));
vi.mock('../services/recent-projects', () => ({
  loadRecentProjects: () => [], recordRecentProject: () => {},
}));
const { registerProjectHandlers } = await import('./project');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function open(filePath: string): Promise<OpenResult> {
  state.pickedPath = filePath;
  const handler = state.handlers.get('project:open');
  if (!handler) throw new Error('Missing project opener');
  return handler();
}
const projectJson = (name: string) => JSON.stringify(createEmptyProject(name));
let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-read-order-'));
  state.handlers.clear();
  registerProjectHandlers();
});
afterEach(async () => {
  await drainWrites();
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
    const same = open(target).then(result => { sameSettled = true; return result; });
    const other = open(otherPath).then(result => { otherSettled = true; return result; });
    try {
      await vi.waitFor(() => expect(pendingWriteCount(target)).toBe(2));
      await vi.waitFor(() => expect(otherSettled).toBe(true));
      expect(sameSettled).toBe(false);
      expect(JSON.parse((await other).data!).name).toBe('Other');
    } finally {
      release.resolve();
      await Promise.allSettled([prior, same, other]);
    }
    expect(await same).toMatchObject({ success: true, path: target, data: newest });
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
    const same = open(target).then(result => { settled = true; return result; });
    try {
      await vi.waitFor(() => expect(pendingWriteCount(target)).toBe(2));
      expect(settled).toBe(false);
    } finally {
      release.resolve();
      await Promise.allSettled([outcome, same]);
    }
    expect(await outcome).toContain('Simulated disk failure');
    expect(await same).toMatchObject({ success: true, data: old, path: target });
    await drainWrites();
    expect(pendingWriteCount()).toBe(0);
  });

  it('allows subsequent writes and reads after a failed load', async () => {
    const target = path.join(dir, 'missing.vproj');
    expect(await open(target)).toMatchObject({ success: false, error: expect.any(String) });
    const saved = projectJson('Created');
    await writeProjectFile(target, saved);
    expect(await open(target)).toMatchObject({ success: true, data: saved, path: target });
    await drainWrites();
    expect(pendingWriteCount()).toBe(0);
  });
});
