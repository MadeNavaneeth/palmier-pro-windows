/**
 * `project:get-recent`, the list behind it, and the launch sweep that depends on it.
 *
 * The endpoint returned `[]` for its whole life, and the gap behind it is that
 * crash residue beside a user's project is only ever pruned by the *next* save
 * into that same folder — which, after a crash, may never come. These tests
 * cover the whole path rather than the pieces: a real save or open through the
 * real handler, into a store, out through the endpoint, and into a sweep that
 * removes residue laid down the way a crash lays it down.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject, type Project, type ProjectOpenBaseline, type ProjectOpenPreparedResult, type ProjectOpenCommitResult } from '../../shared/types/project';
import { addWindow, createSession, resetSessions } from '../sessions';
import { sessionProjectPathOf } from '../session-project-path';
import { PROCESS_START_MS, isAtomicWriteTempName } from '../services/project-writer';

type MockHandler = (event: unknown, ...args: unknown[]) => unknown;

const electronState = vi.hoisted(() => ({
  handlers: new Map<string, MockHandler>(),
  openPaths: [] as string[],
  savePath: undefined as string | undefined,
}));

// A working key/value store, not a stub: the reachability claim is that a path
// survives a write and a later read, so the mock has to actually keep it.
const storeState = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  names: [] as string[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: MockHandler) => {
      electronState.handlers.set(channel, handler);
    },
  },
  dialog: {
    showSaveDialog: async () => ({ canceled: false, filePath: electronState.savePath }),
    showOpenDialog: async () => ({ canceled: false, filePaths: electronState.openPaths }),
  },
  BrowserWindow: { getFocusedWindow: () => ({ id: 1 }), fromWebContents: () => null },
  app: { getPath: () => 'C:\\palmier-userdata' },
}));

vi.mock('electron-store', () => ({
  default: class MockStore {
    constructor(opts: { name?: string } = {}) {
      storeState.names.push(opts.name ?? '(default)');
    }

    get(key: string): unknown {
      return storeState.data.get(key);
    }

    set(key: string, value: unknown): void {
      storeState.data.set(key, value);
    }
  },
}));

// Project file/registry/recents handlers remain real; no agent execution is needed.
vi.mock('../ai/executor', () => ({ ToolExecutor: class {} }));

const { registerProjectHandlers } = await import('./project');
const { registerEditorSyncHandlers } = await import('./editor-sync');
const { loadRecentProjects, recordRecentProject, sweepRecentProjectResidue } =
  await import('../services/recent-projects');

const PROJECT_JSON = JSON.stringify({ name: 'cut', timeline: { clips: [] } });

const scratchDirs: string[] = [];

async function scratchDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-recent-'));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Crash residue, laid down exactly the way a hard kill between the writer's
 * `fs.open` and `fs.rename` leaves it: the writer's own staging name beside the
 * destination, holding a partial document, with an mtime from before this
 * process started.
 */
async function writeCrashResidue(dir: string, basename: string, ageMs = -60_000): Promise<string> {
  const name = `.${basename}.${process.pid}.7.0badc0de.tmp`;
  expect(isAtomicWriteTempName(name)).toBe(true);
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, '{"name":"cut","timeline":{"cli', 'utf-8');
  const when = new Date(PROCESS_START_MS + ageMs);
  await fs.utimes(filePath, when, when);
  return filePath;
}

async function backdate(filePath: string, ageMs: number): Promise<void> {
  const when = new Date(PROCESS_START_MS + ageMs);
  await fs.utimes(filePath, when, when);
}

function save(projectJson: string, filePath: string): Promise<{ success: boolean; path?: string; error?: string }> {
  const handler = electronState.handlers.get('project:save');
  if (!handler) throw new Error('project:save was never registered');
  return handler(null, projectJson, filePath) as Promise<{ success: boolean; path?: string; error?: string }>;
}

type Sender = { id: number };

function newSender(): Sender {
  const session = createSession();
  const sender = { id: 1 };
  addWindow(session.id, { ...sender, isDestroyed: () => false, send: () => {} });
  return sender;
}

function invoke(channel: string, sender: Sender, ...args: unknown[]): unknown {
  const handler = electronState.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler: ${channel}`);
  return handler({ sender }, ...args);
}

function mainState(sender: Sender): { success: boolean; data: Project; filePath: string | null; documentEpoch: number } {
  return invoke('editor:get-state', sender) as ReturnType<typeof mainState>;
}

function prepare(sender: Sender): Promise<ProjectOpenPreparedResult> {
  const current = mainState(sender);
  if (!current.success) throw new Error('No live project session for picker test');
  const baseline: ProjectOpenBaseline = {
    documentEpoch: current.documentEpoch,
    filePath: current.filePath,
    data: JSON.stringify(current.data),
  };
  return Promise.resolve(invoke('project:open', sender, baseline) as ProjectOpenPreparedResult);
}

function commit(sender: Sender, token: string): Promise<ProjectOpenCommitResult> {
  return Promise.resolve(invoke('project:commit-open', sender, token) as ProjectOpenCommitResult);
}

function discard(sender: Sender, token: string): { success: boolean } {
  return invoke('project:discard-open', sender, token) as { success: boolean };
}

function recent(): Promise<string[]> {
  const handler = electronState.handlers.get('project:get-recent');
  if (!handler) throw new Error('project:get-recent was never registered');
  return handler(null) as Promise<string[]>;
}

beforeEach(() => {
  electronState.handlers.clear();
  electronState.openPaths = [];
  electronState.savePath = undefined;
  storeState.data.clear();
  // `storeState.names` is NOT cleared: the recent-projects store is a module
  // singleton, so its constructor runs once for the whole suite and clearing
  // this would erase the only record that it was ever built.
  registerProjectHandlers();
  registerEditorSyncHandlers();
});

afterEach(async () => {
  resetSessions();
  while (scratchDirs.length > 0) {
    await fs.rm(scratchDirs.pop()!, { recursive: true, force: true });
  }
});

describe('project:get-recent returns what this app actually opened or saved', () => {
  it('records a saved project, through the real handler, and reads it back', async () => {
    const dir = await scratchDir();
    const target = path.join(dir, 'project.vproj');

    expect(await recent()).toEqual([]);
    expect(await save(PROJECT_JSON, target)).toEqual({ success: true, path: target });

    // The file really is on disk, so this is the app's own I/O and not a claim.
    expect(JSON.parse(await fs.readFile(target, 'utf-8')).name).toBe('cut');
    expect(await recent()).toEqual([target]);
  });

  it('records an opened project, through the real handler', async () => {
    const dir = await scratchDir();
    const target = path.join(dir, 'opened.vproj');
    const legacy = createEmptyProject('cut');
    legacy.version = 1;
    // Valid older projects can exceed modern settings UI edit caps.
    legacy.settings = { ...legacy.settings, width: 9000, height: 4500, fps: 300 };
    const original = JSON.stringify(legacy, null, 2);
    await fs.writeFile(target, original, 'utf-8');
    electronState.openPaths = [target];

    const sender = newSender();
    const prepared = await prepare(sender);
    expect(prepared).toMatchObject({ success: true, path: target, data: original });
    expect(mainState(sender).filePath).toBeNull();
    expect(await recent()).toEqual([]);

    if (!prepared.success) throw new Error('Could not prepare the legacy project');
    const committed = await commit(sender, prepared.openToken);
    expect(committed).toMatchObject({ success: true, path: target });
    expect(mainState(sender)).toMatchObject({
      success: true, filePath: target,
      data: { name: 'cut', version: 2, settings: { width: 9000, height: 4500, fps: 300 } },
    });
    expect(await recent()).toEqual([target]);
  });

  it('does not record a successfully prepared project if the selection is discarded', async () => {
    const dir = await scratchDir();
    const target = path.join(dir, 'discarded.vproj');
    const original = JSON.stringify(createEmptyProject('discarded'));
    await fs.writeFile(target, original, 'utf-8');
    electronState.openPaths = [target];
    const sender = newSender();
    const prepared = await prepare(sender);
    expect(prepared).toMatchObject({ success: true, path: target, data: original });
    if (!prepared.success) throw new Error('Could not prepare the discarded project');
    expect(await recent()).toEqual([]);
    expect(mainState(sender).filePath).toBeNull();
    expect(discard(sender, prepared.openToken)).toEqual({ success: true });
    expect(await commit(sender, prepared.openToken)).toMatchObject({ success: false });
    expect(mainState(sender).filePath).toBeNull();
    expect(await recent()).toEqual([]);
  });

  it.each([
    ['broken JSON', '{'],
    ['empty object', '{}'],
    ['null', 'null'],
    ['null track', JSON.stringify({ ...createEmptyProject(), timeline: { ...createEmptyProject().timeline, tracks: [null] } })],
    ['zero frame rate', JSON.stringify({ ...createEmptyProject(), settings: { ...createEmptyProject().settings, fps: 0 } })],
    ['missing settings', JSON.stringify({ ...createEmptyProject(), settings: {} })],
  ])('preserves the open session and recents when the selected file contains %s', async (_kind, invalid) => {
    const dir = await scratchDir();
    const prior = path.join(dir, 'prior.vproj');
    const candidate = path.join(dir, 'candidate.vproj');
    const session = createSession();
    const sender = { id: 1 };
    addWindow(session.id, { ...sender, isDestroyed: () => false, send: () => {} });
    const original = JSON.stringify(createEmptyProject('previous'));
    await fs.writeFile(prior, original, 'utf-8');
    electronState.openPaths = [prior];
    const prepared = await prepare(sender);
    expect(prepared).toMatchObject({ success: true, data: original, path: prior });
    expect(sessionProjectPathOf(session)).toBeNull();
    expect(await recent()).toEqual([]);
    if (!prepared.success) throw new Error('Could not prepare the previous project');
    expect(await commit(sender, prepared.openToken)).toMatchObject({ success: true, path: prior });
    expect(sessionProjectPathOf(session)).toBe(prior);
    expect(session.controller.getProject().name).toBe('previous');
    expect(await recent()).toEqual([prior]);
    await fs.writeFile(candidate, invalid, 'utf-8');
    electronState.openPaths = [candidate];
    expect(await prepare(sender)).toMatchObject({ success: false, error: expect.any(String) });
    expect(sessionProjectPathOf(session)).toBe(prior);
    expect(session.controller.getProject().name).toBe('previous');
    expect(await recent()).toEqual([prior]);
  });

  it('records nothing when the file I/O failed', async () => {
    const dir = await scratchDir();
    // A directory where the project file should be makes the rename fail.
    const blocked = path.join(dir, 'blocked.vproj');
    await fs.mkdir(blocked);

    expect((await save(PROJECT_JSON, blocked)).success).toBe(false);
    electronState.openPaths = [blocked];
    const sender = newSender();
    expect((await prepare(sender)).success).toBe(false);
    expect(mainState(sender).filePath).toBeNull();

    expect(await recent()).toEqual([]);
  });

  it('orders most-recent-first and keeps one entry per file', async () => {
    const dir = await scratchDir();
    const a = path.join(dir, 'a.vproj');
    const b = path.join(dir, 'b.vproj');
    const c = path.join(dir, 'c.vproj');

    await save(PROJECT_JSON, a);
    await save(PROJECT_JSON, b);
    await save(PROJECT_JSON, a);

    expect(await recent()).toEqual([a, b]);
    // Deduplicated on disk too, not only on read: a duplicate would spend one
    // of the twenty slots on a file already in the list.
    expect(storeState.data.get('recentProjects')).toEqual([a, b]);

    await save(PROJECT_JSON, c);
    expect(await recent()).toEqual([c, a, b]);
  });

  it('refuses a path that is not an absolute .vproj', () => {
    // The handlers cannot produce one of these — the save handler appends the
    // extension and the open dialog filters on it — so the guard is exercised
    // directly rather than through a path that does not exist.
    recordRecentProject('relative.vproj');
    recordRecentProject(path.join(os.tmpdir(), 'not-a-project.txt'));
    recordRecentProject(`${os.tmpdir()}\\x.vproj\0.vproj`);
    recordRecentProject(`${os.tmpdir()}\\x.vproj\0.vproj`);
    expect(loadRecentProjects()).toEqual([]);
    // Nothing was written either: the guard is on the way in, not only on the
    // way out, so a junk path never occupies a slot in the store at all.
    expect(storeState.data.get('recentProjects')).toBeUndefined();
  });

  it('re-bounds and re-deduplicates a store that was hand-edited', async () => {
    const dir = await scratchDir();
    const many = Array.from({ length: 50 }, (_, i) => path.join(dir, `p${i}.vproj`));
    // A repeat *inside* the first twenty, so read-side dedupe has to be what
    // removes it rather than the bound cutting it off; plus a longer tail, a
    // non-project and a non-string to exercise the other two guards.
    storeState.data.set('recentProjects', [
      many[0],
      many[0],
      ...many.slice(1, 20),
      ...many,
      'junk.txt',
      null,
    ]);

    const list = loadRecentProjects();
    expect(list).toHaveLength(20);
    expect(list).toEqual(many.slice(0, 20));
  });

  it('treats a differently-cased path as the same project', async () => {
    const dir = await scratchDir();
    const lower = path.join(dir, 'cut.vproj');
    // Case in the stem only: the save handler's own extension test is
    // case-sensitive and would append `.vproj` to an upper-case extension,
    // making a different file entirely.
    const shouty = path.join(dir, 'CUT.vproj');

    await save(PROJECT_JSON, lower);
    await save(PROJECT_JSON, shouty);

    // Windows paths are case-insensitive, so these are one file and must not
    // take two slots — and must not cost the sweep two passes over one folder.
    expect(await recent()).toEqual([shouty]);
  });

  it('stays bounded, dropping the oldest rather than growing', async () => {
    const dir = await scratchDir();
    const saved: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const target = path.join(dir, `p${i}.vproj`);
      await save(PROJECT_JSON, target);
      saved.push(target);
    }

    const list = await recent();
    expect(list).toHaveLength(20);
    expect(list).toEqual(saved.slice(-20).reverse());
    // Bounded on disk too, not just on read.
    expect(storeState.data.get('recentProjects')).toHaveLength(20);
  });

  it('refuses entries a corrupt or hand-edited store contains', async () => {
    const dir = await scratchDir();
    const good = path.join(dir, 'good.vproj');
    storeState.data.set('recentProjects', [
      good,
      'relative/path.vproj',
      path.join(dir, 'not-a-project.txt'),
      `${good}\0evil`,
      'C:\\palmier-userdata\\x'.repeat(900) + '.vproj',
      42,
      null,
    ]);

    expect(loadRecentProjects()).toEqual([good]);
  });
});

describe('the launch sweep removes residue a crash left', () => {
  it('finds and removes it in a folder the list names', async () => {
    const dir = await scratchDir();
    const target = path.join(dir, 'project.vproj');
    await save(PROJECT_JSON, target);

    // The crash: a staging file from a previous run, plus the user's own files.
    const residue = await writeCrashResidue(dir, 'project.vproj');
    const notes = path.join(dir, 'notes.txt');
    const other = path.join(dir, 'other.vproj');
    await fs.writeFile(notes, 'user data', 'utf-8');
    await fs.writeFile(other, PROJECT_JSON, 'utf-8');
    await backdate(notes, -120_000);
    await backdate(other, -120_000);

    // A staging file this process is writing, which must survive.
    const inFlight = path.join(dir, `.project.vproj.${process.pid}.9.0badc0de.tmp`);
    await fs.writeFile(inFlight, 'mid-write', 'utf-8');

    await sweepRecentProjectResidue();

    await expect(fs.access(residue)).rejects.toThrow();
    expect((await fs.readdir(dir)).sort()).toEqual([
      path.basename(inFlight),
      'notes.txt',
      'other.vproj',
      'project.vproj',
    ]);
    expect(await fs.readFile(notes, 'utf-8')).toBe('user data');
    expect(JSON.parse(await fs.readFile(other, 'utf-8')).name).toBe('cut');
  });

  it('sweeps each named folder once, however many projects are in it', async () => {
    const dir = await scratchDir();
    const first = path.join(dir, 'one.vproj');
    const second = path.join(dir, 'two.vproj');
    await save(PROJECT_JSON, first);
    await save(PROJECT_JSON, second);
    expect(await recent()).toHaveLength(2);

    const residue = await writeCrashResidue(dir, 'two.vproj');
    const spy = vi.spyOn(fs, 'readdir');

    await sweepRecentProjectResidue();

    await expect(fs.access(residue)).rejects.toThrow();
    // One directory, so one readdir — not one per entry.
    expect(spy.mock.calls.filter((call) => call[0] === dir)).toHaveLength(1);
    spy.mockRestore();
  });

  it('is bounded: an unlisted folder, and a subfolder of a listed one, are left alone', async () => {
    const listed = await scratchDir();
    const unlisted = await scratchDir();
    const target = path.join(listed, 'project.vproj');
    await save(PROJECT_JSON, target);

    const listedResidue = await writeCrashResidue(listed, 'project.vproj');
    const unlistedResidue = await writeCrashResidue(unlisted, 'elsewhere.vproj');
    // No recursion: a subfolder of a listed folder is not itself listed.
    const sub = path.join(listed, 'sub');
    await fs.mkdir(sub);
    const subResidue = await writeCrashResidue(sub, 'nested.vproj');

    await sweepRecentProjectResidue();

    await expect(fs.access(listedResidue)).rejects.toThrow();
    await expect(fs.access(unlistedResidue)).resolves.toBeUndefined();
    await expect(fs.access(subResidue)).resolves.toBeUndefined();
  });

  it('does nothing at all when nothing has been recorded', async () => {
    const dir = await scratchDir();
    const residue = await writeCrashResidue(dir, 'project.vproj');

    await expect(sweepRecentProjectResidue()).resolves.toBeUndefined();

    // No list means no directory to sweep, so residue stays — which is the
    // pre-existing behaviour, not a regression.
    await expect(fs.access(residue)).resolves.toBeUndefined();
  });
});

describe('the stored shape', () => {
  it('is a bounded path list in its own store file, keyed under one name', async () => {
    const dir = await scratchDir();
    await save(PROJECT_JSON, path.join(dir, 'a.vproj'));

    // Its own electron-store file, so it is not part of any .vproj and cannot
    // travel with one.
    expect(storeState.names).toContain('palmier-recent-projects');
    expect(storeState.names).not.toContain('palmier-export-history');
    expect([...storeState.data.keys()]).toEqual(['recentProjects']);
    expect(storeState.data.get('recentProjects')).toEqual([path.join(dir, 'a.vproj')]);
  });
});
