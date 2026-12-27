/**
 * IPC-level recovery regression coverage.
 *
 * These tests exercise the real sender/session routing and filesystem writes;
 * the pure path tests above cover the narrower path invariant.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject } from '../../shared/types/project';
import { drainWrites } from '../services/project-writer';
import type * as ProjectWriter from '../services/project-writer';
import { hasPendingSessionProjectSave } from '../session-project-path';
import {
  addWindow,
  createSession,
  removeSession,
  removeWindow,
  resetSessions,
  type SessionWindow,
} from '../sessions';

type MockHandler = (
  event: { sender: { id: number } },
  ...args: unknown[]
) => Promise<unknown>;

const electronState = vi.hoisted(() => ({
  handlers: new Map<string, MockHandler>(),
  userData: '',
  gate: { target: null as string | null, started: null as (() => void) | null, wait: null as Promise<void> | null },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: MockHandler) => {
      electronState.handlers.set(channel, handler);
    },
  },
  app: {
    getPath: () => electronState.userData,
  },
  dialog: { showSaveDialog: async () => ({ canceled: true }) },
  BrowserWindow: { getFocusedWindow: () => null },

}));

vi.mock('../services/project-writer', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectWriter>();
  return {
    ...actual,
    writeProjectFile: async (filePath: string, contents: string) => {
      const gate = electronState.gate;
      if (filePath === gate.target && gate.wait) {
        gate.started?.();
        await gate.wait;
      }
      return actual.writeProjectFile(filePath, contents);
    },
  };
});
const { registerAutosaveHandlers, recoveryFileForSession, parseRecoverySnapshot, inspectRecoveryDirectory } = await import('./autosave');
const { registerProjectHandlers } = await import('./project');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(finish => { resolve = finish; });
  return { promise, resolve };
}

const scratchDirs: string[] = [];
let nextWindowId = 1;

function fakeWindow(id: number): SessionWindow {
  return {
    id,
    isDestroyed: () => false,
    send: () => {},
  };
}

async function makeUserData(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-recovery-ipc-'));
  scratchDirs.push(dir);
  electronState.userData = dir;
  return dir;
}

async function invoke(channel: string, senderId: number, ...args: unknown[]): Promise<unknown> {
  const handler = electronState.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler: ${channel}`);
  return handler({ sender: { id: senderId } }, ...args);
}

function dataFor(name: string): string {
  return JSON.stringify(createEmptyProject(name));
}

beforeAll(() => {
  registerAutosaveHandlers();
});

beforeEach(async () => {
  resetSessions();
  electronState.handlers.clear();
  // Re-register after clearing the mock map; the real application registers
  // once, while each test gets a clean handler table.
  registerAutosaveHandlers();
  registerProjectHandlers();
  electronState.gate = { target: null, started: null, wait: null };
  await makeUserData();
  nextWindowId = 1;
});

afterEach(async () => {
  await drainWrites();
  resetSessions();
  while (scratchDirs.length > 0) {
    await fs.rm(scratchDirs.pop()!, { recursive: true, force: true });
  }
});

describe('recovery IPC session routing', () => {
  it('keeps an atomic hard-conflict checkpoint private to its live window/session and prioritizes it on reload', async () => {
    const owner = createSession(), other = createSession();
    const ownerId = nextWindowId++, peerId = nextWindowId++, otherId = nextWindowId++;
    addWindow(owner.id,fakeWindow(ownerId));
    addWindow(owner.id,fakeWindow(peerId));
    addWindow(other.id,fakeWindow(otherId));
    const token = 'a'.repeat(21), dir = path.join(electronState.userData,'recovery');
    const original = path.join(electronState.userData,'original.vproj');
    await fs.writeFile(original,'original bytes');

    // A renderer token is not a path, cannot select another file, and the
    // separate branch may never claim the original file as its destination.
    for (const bad of ['../escape','', 'a'.repeat(22), null]) {
      expect(await invoke('project:autosave',ownerId,'Retained',null,dataFor('Retained'),bad)).toMatchObject({success:false});
    }
    expect(await invoke('project:autosave',ownerId,'Retained',original,dataFor('Retained'),token)).toMatchObject({success:false});
    expect(await fs.readFile(original,'utf8')).toBe('original bytes');
    expect(await invoke('project:recovery-check',ownerId)).toEqual({hasRecovery:false});

    // The still-live same WebContents reload may check while the last old
    // renderer checkpoint is queued. Discovery waits for its atomic write.
    const preserving = invoke('project:autosave',ownerId,'Retained',null,dataFor('Retained'),token);
    type Found = { hasRecovery: true; recoveryId: string; snapshot: { projectFilePath:null; projectName:string; data:string } };
    const first = await invoke('project:recovery-check',ownerId) as Found;
    expect(await preserving).toMatchObject({success:true});
    expect(first).toMatchObject({hasRecovery:true,snapshot:{projectFilePath:null,projectName:'Retained (local recovery)'}});
    expect(first.recoveryId).toMatch(/^preserved-/);
    expect(first.recoveryId).not.toBe(owner.id);
    expect(await invoke('project:recovery-check',peerId)).toEqual({hasRecovery:false});
    expect(await invoke('project:recovery-check',otherId)).toEqual({hasRecovery:false});
    for (const id of [peerId,otherId]) {
      expect(await invoke('project:recovery-clear',id,first.recoveryId)).toMatchObject({success:false});
    }

    expect(await invoke('project:autosave',ownerId,'Latest',null,dataFor('Latest'),token)).toMatchObject({success:true});
    const preservedPath = recoveryFileForSession(dir,first.recoveryId);
    const preserved = await fs.readFile(preservedPath,'utf8');
    // Check actual recovered bytes from the latest atomic write.
    expect(JSON.parse(JSON.parse(preserved).data).name).toBe('Latest');

    // A normal live-session autosave/clear cannot overwrite this branch.
    expect(await invoke('project:autosave',ownerId,'Live',original,dataFor('Live'))).toMatchObject({success:true});
    expect(await invoke('project:recovery-clear',ownerId,undefined,dataFor('Live'),original)).toMatchObject({success:true});
    expect(await fs.readFile(preservedPath,'utf8')).toBe(preserved);
    expect(await fs.readFile(original,'utf8')).toBe('original bytes');

    // Ordinary unrelated orphan behavior is unchanged, but the current
    // window's retained branch is offered ahead of that unrelated orphan.
    const orphan = createSession(), orphanId = nextWindowId++;
    addWindow(orphan.id,fakeWindow(orphanId));
    expect(await invoke('project:autosave',orphanId,'Other orphan',null,dataFor('Other orphan'))).toMatchObject({success:true});
    removeSession(orphan.id);
    expect(await invoke('project:recovery-check',ownerId)).toMatchObject({hasRecovery:true,recoveryId:first.recoveryId});
    expect(await invoke('project:recovery-check',otherId)).toMatchObject({hasRecovery:true,recoveryId:orphan.id});

    // A detached owner that closes can have its branch handled by its
    // surviving workspace, without exposing it to another live session.
    removeWindow(ownerId);
    expect(await invoke('project:recovery-check',peerId)).toMatchObject({hasRecovery:true,recoveryId:first.recoveryId});
    expect(await invoke('project:recovery-check',otherId)).toMatchObject({hasRecovery:true,recoveryId:orphan.id});
    expect(await invoke('project:recovery-clear',peerId,first.recoveryId)).toMatchObject({success:true});
    expect(await fs.readdir(dir)).not.toContain(`${first.recoveryId}.json`);
  });

  it('writes two live sessions to separate files and discovers the other after a restart', async () => {
    const first = createSession();
    const second = createSession();
    const firstWindowId = nextWindowId++;
    const secondWindowId = nextWindowId++;
    addWindow(first.id, fakeWindow(firstWindowId));
    addWindow(second.id, fakeWindow(secondWindowId));

    await invoke('project:autosave', firstWindowId, 'First', null, dataFor('First'));
    await invoke('project:autosave', secondWindowId, 'Second', null, dataFor('Second'));
    await drainWrites();

    const firstPath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), first.id);
    const secondPath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), second.id);
    expect(await fs.readFile(firstPath, 'utf-8')).toContain('First');
    expect(await fs.readFile(secondPath, 'utf-8')).toContain('Second');
    expect(firstPath).not.toBe(secondPath);

    // A fresh session represents the next process launch. Its UUID is not the
    // crashed file's UUID, but enumeration still finds the orphan.
    resetSessions();
    const next = createSession();
    const nextId = nextWindowId++;
    addWindow(next.id, fakeWindow(nextId));
    const result = await invoke('project:recovery-check', nextId) as {
      hasRecovery: boolean;
      recoveryId?: string;
    };

    expect(result.hasRecovery).toBe(true);
    expect([first.id, second.id]).toContain(result.recoveryId);
    // Both old sessions are no longer live after the simulated restart.
    expect(result.recoveryId).not.toBe(next.id);
  });

  it('does not offer or clear another live session snapshot', async () => {
    const first = createSession();
    const second = createSession();
    const firstWindowId = nextWindowId++;
    const secondWindowId = nextWindowId++;
    addWindow(first.id, fakeWindow(firstWindowId));
    addWindow(second.id, fakeWindow(secondWindowId));

    await invoke('project:autosave', secondWindowId, 'Live second', null, dataFor('Live second'));
    await drainWrites();
    const secondPath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), second.id);

    const check = await invoke('project:recovery-check', firstWindowId) as { hasRecovery: boolean };
    expect(check.hasRecovery).toBe(false);
    await expect(fs.access(secondPath)).resolves.toBeUndefined();

    const clear = await invoke('project:recovery-clear', firstWindowId, second.id) as {
      success: boolean;
    };
    expect(clear.success).toBe(false);
    await expect(fs.access(secondPath)).resolves.toBeUndefined();
  });

  it('removes a specifically selected orphan on discard', async () => {
    const old = createSession();
    const oldWindowId = nextWindowId++;
    addWindow(old.id, fakeWindow(oldWindowId));
    await invoke('project:autosave', oldWindowId, 'Old', null, dataFor('Old'));
    await drainWrites();
    const oldPath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), old.id);
    resetSessions();

    const next = createSession();
    const nextId = nextWindowId++;
    addWindow(next.id, fakeWindow(nextId));
    const check = await invoke('project:recovery-check', nextId) as { recoveryId?: string };
    const result = await invoke('project:recovery-clear', nextId, check.recoveryId) as {
      success: boolean;
    };

    expect(result.success).toBe(true);
    await expect(fs.access(oldPath)).rejects.toThrow();
  });
});

describe('recovery racing a real explicit save', () => {
  it('retains newer same-session recovery even when the older explicit file finishes later', async () => {
    const main = createSession();
    const separate = createSession();
    addWindow(main.id, fakeWindow(1));
    addWindow(main.id, fakeWindow(2));
    addWindow(separate.id, fakeWindow(3));
    const target = path.join(electronState.userData, 'saved.vproj');
    const old = createEmptyProject('Original');
    const newer = {
      ...old,
      timeline: { ...old.timeline, tracks: [...old.timeline.tracks, { ...old.timeline.tracks[0]!, id: 'v2', name: 'Later edit' }] },
    };
    const originalData = JSON.stringify(old);
    const newerData = JSON.stringify(newer);
    const started = deferred();
    const release = deferred();
    electronState.gate = { target, started: started.resolve, wait: release.promise };
    const pending = invoke('project:save', 1, originalData, target);
    const recoveryPath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), main.id);
    const separatePath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), separate.id);
    let recoveredAt = 0;
    try {
      await started.promise;
      expect(hasPendingSessionProjectSave(main)).toBe(true);
      expect(hasPendingSessionProjectSave(separate)).toBe(false);
      await invoke('project:autosave', 2, 'Original', target, newerData);
      await invoke('project:autosave', 3, 'Original', path.join(electronState.userData, 'separate.vproj'), newerData);
      const snapshot = parseRecoverySnapshot(await fs.readFile(recoveryPath, 'utf8'))!;
      recoveredAt = Date.parse(snapshot.savedAt);
      expect(snapshot.racingExplicitSave).toBe(true);
      expect(parseRecoverySnapshot(await fs.readFile(separatePath, 'utf8'))?.racingExplicitSave).toBeUndefined();
      expect(await invoke('project:recovery-clear', 1, undefined, originalData, target)).toMatchObject({ success: true });
      expect(await fs.readFile(recoveryPath, 'utf8')).toContain('Later edit');
    } finally {
      release.resolve();
      await pending;
    }
    expect(hasPendingSessionProjectSave(main)).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe(originalData);
    // Simulate a crash after the older atomic write advances file mtime, but
    // before the renderer receives/acts on its save acknowledgement.
    const later = new Date(recoveredAt + 1000);
    await fs.utimes(target, later, later);
    resetSessions();
    const next = createSession();
    addWindow(next.id, fakeWindow(4));
    const discovery = await inspectRecoveryDirectory(path.join(electronState.userData, 'recovery'), [next.id]);
    expect(discovery.retained).toEqual(expect.arrayContaining([
      expect.objectContaining({ recoveryId: main.id, snapshot: expect.objectContaining({ data: newerData, racingExplicitSave: true }) }),
      expect.objectContaining({ recoveryId: separate.id }),
    ]));
    await expect(fs.access(separatePath)).resolves.toBeUndefined();
  });

  it('clears only matching content, including an untitled recovery just saved as a file', async () => {
    const live = createSession();
    addWindow(live.id, fakeWindow(1));
    addWindow(live.id, fakeWindow(2));
    const target = path.join(electronState.userData, 'saved.vproj');
    const original = dataFor('Original');
    const newer = dataFor('Newer');
    const recoveryPath = recoveryFileForSession(path.join(electronState.userData, 'recovery'), live.id);
    await invoke('project:autosave', 2, 'Newer', null, newer);
    expect(await invoke('project:recovery-clear', 1, undefined, original, target)).toMatchObject({ success: true });
    await expect(fs.access(recoveryPath)).resolves.toBeUndefined();
    expect(await invoke('project:recovery-clear', 1, undefined, newer, target)).toMatchObject({ success: true });
    await expect(fs.access(recoveryPath)).rejects.toThrow();
  });

  it('does not leave a pending marker after a cancelled or invalid save', async () => {
    const live = createSession();
    addWindow(live.id, fakeWindow(1));
    const pathName = path.join(electronState.userData, 'saved.vproj');
    expect(await invoke('project:save', 1, dataFor('Original'))).toMatchObject({ success: false });
    expect(hasPendingSessionProjectSave(live)).toBe(false);
    expect(await invoke('project:save', 1, 'invalid', pathName)).toMatchObject({ success: false });
    expect(hasPendingSessionProjectSave(live)).toBe(false);
    await invoke('project:autosave', 1, 'Original', null, dataFor('Original'));
    const recovered = parseRecoverySnapshot(await fs.readFile(recoveryFileForSession(
      path.join(electronState.userData, 'recovery'), live.id,
    ), 'utf8'));
    expect(recovered?.racingExplicitSave).toBeUndefined();
  });
});
