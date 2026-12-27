/**
 * Recovery discovery coverage (#211) and per-session isolation (#137).
 *
 * The path rule remains pure and small; these cases exercise the filesystem
 * discovery contract that makes a crashed session discoverable after its UUID
 * is gone, while keeping live-session files and hostile directory contents out
 * of the pruning pass.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createEmptyProject } from '../../shared/types/project';
import {
  inspectRecoveryDirectory,
  MAX_ORPHAN_RECOVERY_FILES,
  parseRecoverySnapshot,
  recoveryFileForSession,
  recoverySessionIdFromFileName,
} from './autosave';
import type { RecoverySnapshot } from './autosave';
import { PROCESS_START_MS, enqueueWrite, pendingWriteCount } from '../services/project-writer';

const DIR = path.join('userData', 'recovery');
const scratchDirs: string[] = [];

afterEach(async () => {
  while (scratchDirs.length > 0) {
    await fs.rm(scratchDirs.pop()!, { recursive: true, force: true });
  }
});

async function scratchDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-recovery-'));
  scratchDirs.push(dir);
  return dir;
}

function snapshot(
  savedAt: string,
  projectName = 'Recovered project',
  projectFilePath: string | null = null,
): RecoverySnapshot {
  return {
    savedAt,
    projectFilePath,
    projectName,
    data: JSON.stringify(createEmptyProject(projectName)),
  };
}

async function writeSnapshot(
  dir: string,
  id: string,
  value: RecoverySnapshot | string,
): Promise<void> {
  await fs.writeFile(
    path.join(dir, `${id}.json`),
    typeof value === 'string' ? value : JSON.stringify(value),
    'utf-8',
  );
}

describe('per-session recovery paths (#137 Slice 1)', () => {
  it('gives two sessions two files', () => {
    const a = recoveryFileForSession(DIR, 'session-aaaa');
    const b = recoveryFileForSession(DIR, 'session-bbbb');

    expect(a).not.toBe(b);
    expect(a).toBe(path.join(DIR, 'session-aaaa.json'));
    expect(b).toBe(path.join(DIR, 'session-bbbb.json'));
  });

  it('keeps one session on one stable file', () => {
    expect(recoveryFileForSession(DIR, 's1')).toBe(recoveryFileForSession(DIR, 's1'));
  });

  it('accepts the ids this process mints (crypto.randomUUID)', () => {
    const minted = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(recoveryFileForSession(DIR, minted)).toBe(path.join(DIR, `${minted}.json`));
    expect(() => recoveryFileForSession(DIR, minted)).not.toThrow();
  });

  it('refuses an id that could steer the path', () => {
    for (const bad of ['', '../evil', 'a/b', 'a\\b', 'a b', 'a..b', 'a.json/..']) {
      expect(() => recoveryFileForSession(DIR, bad)).toThrow(
        'Invalid session id for recovery path.',
      );
    }
  });

  it('recognizes only safe recovery filenames', () => {
    expect(recoverySessionIdFromFileName('session-a.json')).toBe('session-a');
    expect(recoverySessionIdFromFileName('session-a.JSON')).toBeNull();
    expect(recoverySessionIdFromFileName('../session-a.json')).toBeNull();
    expect(recoverySessionIdFromFileName('session-a.json.bak')).toBeNull();
  });
});

describe('orphaned recovery discovery', () => {
  it('finds a crashed session despite a different current UUID', async () => {
    const dir = await scratchDir();
    await writeSnapshot(dir, 'crashed-session', snapshot('2026-01-02T12:00:00.000Z'));

    const discovery = await inspectRecoveryDirectory(dir, ['new-session']);

    expect(discovery.candidate?.recoveryId).toBe('crashed-session');
    expect(discovery.candidate?.snapshot.projectName).toBe('Recovered project');
  });

  it('prunes only an older snapshot proved redundant by the actual valid saved project', async () => {
    const dir = await scratchDir();
    const projectPath = path.join(dir, 'saved.vproj');
    const old = snapshot('2026-01-02T00:00:00.000Z', 'Recovered project', projectPath);
    const saved = JSON.parse(old.data);
    // Real explicit-save formatting and timestamp/view-only differences
    // are not distinct authored work (same rule as a successful save clear).
    saved.updatedAt = '2026-01-03T00:00:00.000Z';
    saved.timeline.playheadFrame = 21;
    await fs.writeFile(projectPath, JSON.stringify(saved, null, 2), 'utf-8');
    const later = new Date('2026-01-03T00:00:00.000Z');
    await fs.utimes(projectPath, later, later);

    await writeSnapshot(dir, 'older-than-save', old);
    const stale = await inspectRecoveryDirectory(dir, []);
    expect(stale.candidate).toBeNull();
    await expect(fs.access(path.join(dir, 'older-than-save.json'))).rejects.toThrow();

    await writeSnapshot(
      dir,
      'newer-than-save',
      snapshot('2026-01-04T00:00:00.000Z', 'Recovered project', projectPath),
    );
    const fresh = await inspectRecoveryDirectory(dir, []);
    expect(fresh.candidate).toMatchObject({recoveryId:'newer-than-save',snapshot:{projectFilePath:null}});
  });

  it.each(['distinct', 'malformed', 'oversized', 'missing', 'directory', 'unsupported-extension', 'relative'] as const)(
    'preserves an older %s source as an explicitly unsaved recovery copy', async kind => {
      const dir = await scratchDir();
      const target = kind === 'relative' ? 'relative.vproj'
        : path.join(dir, kind === 'unsupported-extension' ? 'saved.json' : 'saved.vproj');
      const old = snapshot('2026-01-02T00:00:00.000Z', 'Recovered project', target);
      if (kind === 'directory') await fs.mkdir(target);
      else if (kind !== 'missing' && kind !== 'relative') {
        await fs.writeFile(target, kind === 'malformed' ? '{}' : kind === 'distinct'
          ? JSON.stringify(createEmptyProject('A distinct saved branch')) : old.data);
        if (kind === 'oversized') await fs.truncate(target, 16 * 1024 * 1024 + 1);
        const later = new Date('2026-01-03T00:00:00.000Z');
        await fs.utimes(target, later, later);
      }
      await writeSnapshot(dir, 'old-branch', old);
      const orphan = path.join(dir, 'old-branch.json');
      const original = await fs.readFile(orphan, 'utf8');
      const discovery = await inspectRecoveryDirectory(dir, []);
      expect(discovery.candidate).toMatchObject({
        recoveryId:'old-branch',
        snapshot:{projectFilePath:null,projectName:'Recovered project (recovery copy)',data:old.data},
      });
      expect(await fs.readFile(orphan,'utf8')).toBe(original);
      if (kind === 'oversized') expect((await fs.stat(target)).size).toBe(16 * 1024 * 1024 + 1);
    },
  );

  it('does not read through a redirected parent directory to prove redundancy', async () => {
    const dir = await scratchDir();
    const real = path.join(dir,'real-projects'), linked = path.join(dir,'linked-projects');
    await fs.mkdir(real);
    await fs.symlink(real, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const original = path.join(real,'saved.vproj'), target = path.join(linked,'saved.vproj');
    const old = snapshot('2026-01-02T00:00:00.000Z', 'Recovered project', target);
    await fs.writeFile(original,old.data);
    const later = new Date('2026-01-03T00:00:00.000Z');
    await fs.utimes(original,later,later);
    await writeSnapshot(dir,'redirected',old);
    expect((await inspectRecoveryDirectory(dir,[])).candidate).toMatchObject({
      recoveryId:'redirected',snapshot:{projectFilePath:null,data:old.data},
    });
    expect(await fs.readFile(original,'utf8')).toBe(old.data);
    await expect(fs.access(path.join(dir,'redirected.json'))).resolves.toBeUndefined();
  });

  it.each(['older','newer'] as const)('retains a copy when the %s snapshot source cannot be opened for comparison', async age => {
    const dir = await scratchDir(), target = path.join(dir,'saved.vproj');
    const old = snapshot(age === 'older' ? '2026-01-02T00:00:00.000Z' : '2026-01-04T00:00:00.000Z', 'Recovered project', target);
    await fs.writeFile(target,old.data);
    const later = new Date('2026-01-03T00:00:00.000Z');
    await fs.utimes(target,later,later);
    await writeSnapshot(dir,'unreadable',old);
    // Inject EACCES only at the physical source handle; the real recovery
    // snapshot remains readable and discovery must never remove it.
    const actual = fs.open;
    const open = vi.spyOn(fs,'open').mockImplementation(async (filePath, flags, mode) => {
      if (filePath === target && flags === 'r') throw Object.assign(new Error('Permission denied'),{code:'EACCES'});
      return actual(filePath, flags, mode);
    });
    try {
      expect((await inspectRecoveryDirectory(dir,[])).candidate).toMatchObject({
        recoveryId:'unreadable',snapshot:{projectFilePath:null,data:old.data},
      });
      await expect(fs.access(path.join(dir,'unreadable.json'))).resolves.toBeUndefined();
    } finally { open.mockRestore(); }
  });

  it.each(['disk-newer','disk-older'] as const)('compares only after an earlier same-target writer settles (%s), without re-entering the queue', async initialAge => {
    const dir = await scratchDir(), target = path.join(dir,'saved.vproj');
    const old = snapshot('2026-01-02T00:00:00.000Z', 'Recovered project', target);
    await fs.writeFile(target,old.data);
    const later = new Date('2026-01-03T00:00:00.000Z');
    const initialTime = initialAge === 'disk-newer' ? later : new Date('2026-01-01T00:00:00.000Z');
    await fs.utimes(target,initialTime,initialTime);
    await writeSnapshot(dir,'queued',old);

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const winning = JSON.stringify(createEmptyProject('Different concurrent save'));
    const writing = enqueueWrite(target, async () => {
      await held;
      await fs.writeFile(target,winning);
      await fs.utimes(target,later,later);
    });
    let done = false;
    const discovering = inspectRecoveryDirectory(dir,[]).then(value => { done = true; return value; });
    try {
      // The outer scan may have read the older mtime, but the actual
      // content comparison must queue behind the writer.
      await vi.waitFor(() => expect(pendingWriteCount(target)).toBe(2),{timeout:5000});
      expect(done).toBe(false);
      release();
      await writing;
      expect((await discovering).candidate).toMatchObject({
        recoveryId:'queued',snapshot:{projectFilePath:null,data:old.data},
      });
      expect(await fs.readFile(target,'utf8')).toBe(winning);
    } finally {
      release();
      await Promise.allSettled([writing,discovering]);
    }
  });


  it.each(['distinct','malformed','invalid-core','identical'] as const)(
    'offers a newer snapshot as an unsaved copy even when the named file is %s', async kind => {
      const dir = await scratchDir(), target = path.join(dir,'saved.vproj');
      const recovered = snapshot('2026-01-04T00:00:00.000Z','Newer recovery',target);
      const invalid = createEmptyProject('Invalid settings'); invalid.settings.width = 0;
      const actual = kind === 'malformed' ? '{}' : kind === 'invalid-core' ? JSON.stringify(invalid)
        : kind === 'distinct' ? JSON.stringify(createEmptyProject('Different saved branch')) : recovered.data;
      await fs.writeFile(target,actual);
      const earlier = new Date('2026-01-03T00:00:00.000Z');
      await fs.utimes(target,earlier,earlier);
      await writeSnapshot(dir,'newer-recovery',recovered);
      expect((await inspectRecoveryDirectory(dir,[])).candidate).toMatchObject({
        recoveryId:'newer-recovery',snapshot:{projectFilePath:null,data:recovered.data},
      });
      expect(await fs.readFile(target,'utf8')).toBe(actual);
      await expect(fs.access(path.join(dir,'newer-recovery.json'))).resolves.toBeUndefined();
    },
  );

  it('keeps proved old recovery if another same-target writer queues during the stable proof read', async () => {
    const dir = await scratchDir(), target = path.join(dir,'saved.vproj');
    const old = snapshot('2026-01-02T00:00:00.000Z','Redundant before next write',target);
    await fs.writeFile(target,old.data);
    const later = new Date('2026-01-03T00:00:00.000Z');
    await fs.utimes(target,later,later);
    await writeSnapshot(dir,'proof-held',old);
    const orphan=path.join(dir,'proof-held.json');
    const orphanBytes=await fs.readFile(orphan,'utf8');

    let release!: () => void, reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { reached = resolve; });
    const actualOpen=fs.open;
    const open=vi.spyOn(fs,'open').mockImplementation(async (filePath,flags,mode) => {
      const handle=await actualOpen(filePath,flags,mode);
      if(filePath===target && flags==='r'){
        const read=handle.read.bind(handle);
        let first=true;
        Object.defineProperty(handle,'read',{value:async(...args:unknown[])=>{
          if(first){first=false;reached();await held;}
          return Reflect.apply(read,handle,args);
        }});
      }
      return handle;
    });
    const discovering=inspectRecoveryDirectory(dir,[]);
    let writing:Promise<void>|undefined;
    try {
      expect(await Promise.race([reading.then(()=>true),discovering.then(()=>false)])).toBe(true);
      const winning=JSON.stringify(createEmptyProject('Later distinct save'));
      writing=enqueueWrite(target,async()=>{await fs.writeFile(target,winning);await fs.utimes(target,later,later);});
      expect(pendingWriteCount(target)).toBe(2);
      release();
      await writing;
      expect((await discovering).candidate).toMatchObject({
        recoveryId:'proof-held',snapshot:{projectFilePath:null,data:old.data},
      });
      expect(await fs.readFile(orphan,'utf8')).toBe(orphanBytes);
      expect(await fs.readFile(target,'utf8')).toBe(winning);
    } finally {
      release();
      await Promise.allSettled([discovering,writing]);
      open.mockRestore();
    }
  });

  it('keeps the actual redundant unlink inside the target queue until it completes', async () => {
    const dir=await scratchDir(), target=path.join(dir,'saved.vproj');
    const old=snapshot('2026-01-02T00:00:00.000Z','Redundant',target);
    await fs.writeFile(target,old.data);
    const later=new Date('2026-01-03T00:00:00.000Z');await fs.utimes(target,later,later);
    await writeSnapshot(dir,'unlink-held',old);
    const orphan=path.join(dir,'unlink-held.json');
    let release!:()=>void,reached!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    const removing=new Promise<void>(resolve=>{reached=resolve;});
    const actualRm=fs.rm;
    const rm=vi.spyOn(fs,'rm').mockImplementation(async(filePath,options)=>{
      if(filePath===orphan){reached();await held;}
      return actualRm(filePath,options);
    });
    const discovering=inspectRecoveryDirectory(dir,[]);
    let writing:Promise<void>|undefined;
    try {
      expect(await Promise.race([removing.then(()=>true),discovering.then(()=>false)])).toBe(true);
      expect(pendingWriteCount(target)).toBe(1);
      const winning=JSON.stringify(createEmptyProject('Save requested during unlink'));
      let completed=false;
      writing=enqueueWrite(target,async()=>{await fs.writeFile(target,winning);completed=true;});
      expect(pendingWriteCount(target)).toBe(2);
      expect(completed).toBe(false);
      expect(await fs.readFile(target,'utf8')).toBe(old.data);
      release();
      expect((await discovering).candidate).toBeNull();
      await writing;
      await expect(fs.access(orphan)).rejects.toThrow();
      expect(await fs.readFile(target,'utf8')).toBe(winning);
    } finally {
      release();
      await Promise.allSettled([discovering,writing]);
      rm.mockRestore();
    }
  });

  it('keeps recovery when its millisecond timestamp cannot order it against the real file', async () => {
    const dir = await scratchDir();
    const projectPath = path.join(dir, 'saved.vproj');
    const timestamp = new Date('2026-01-03T00:00:00.000Z');
    await fs.writeFile(projectPath, '{}', 'utf-8');
    await fs.utimes(projectPath, timestamp, timestamp);
    await writeSnapshot(dir, 'equal-millisecond', snapshot(timestamp.toISOString(), 'Later edit', projectPath));
    expect((await inspectRecoveryDirectory(dir, [])).candidate).toMatchObject({
      recoveryId:'equal-millisecond',snapshot:{projectFilePath:null},
    });
  });

  it('never prunes a live session while another window discovers recovery', async () => {
    const dir = await scratchDir();
    await writeSnapshot(dir, 'live-session', snapshot('2026-01-01T00:00:00.000Z'));
    await writeSnapshot(dir, 'orphaned-session', snapshot('2026-01-02T00:00:00.000Z'));
    await writeSnapshot(dir, 'corrupt-session', '{not json');

    const discovery = await inspectRecoveryDirectory(
      dir,
      ['live-session'],
      (id) => id === 'live-session',
    );

    expect(discovery.candidate?.recoveryId).toBe('orphaned-session');
    await expect(fs.access(path.join(dir, 'live-session.json'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(dir, 'corrupt-session.json'))).rejects.toThrow();
  });

  it('offers only the newest orphan and bounds retained snapshots', async () => {
    const dir = await scratchDir();
    for (let index = 0; index < MAX_ORPHAN_RECOVERY_FILES + 3; index += 1) {
      await writeSnapshot(
        dir,
        `orphan-${index}`,
        snapshot(new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()),
      );
    }

    const discovery = await inspectRecoveryDirectory(dir, []);

    expect(discovery.candidate?.recoveryId).toBe(`orphan-${MAX_ORPHAN_RECOVERY_FILES + 2}`);
    expect(discovery.retained).toHaveLength(MAX_ORPHAN_RECOVERY_FILES);
    expect((await fs.readdir(dir)).sort()).toHaveLength(MAX_ORPHAN_RECOVERY_FILES);
  });

  it('ignores corrupt and non-project snapshots safely', () => {
    expect(parseRecoverySnapshot('{not json')).toBeNull();
    expect(parseRecoverySnapshot(JSON.stringify({
      savedAt: new Date().toISOString(),
      projectFilePath: null,
      projectName: 'Bad',
      data: JSON.stringify({ name: 'not a project' }),
    }))).toBeNull();
  });
});

describe('abandoned atomic-write staging residue', () => {
  /** Exactly what project-writer stages while writing the recovery `<id>.json`. */
  function stagedName(id: string): string {
    return `.${id}.json.${process.pid}.3.0badc0de.tmp`;
  }

  /** Place an entry's mtime `offsetMs` from the moment this process loaded. */
  async function ageEntry(filePath: string, offsetMs: number): Promise<void> {
    const when = new Date(PROCESS_START_MS + offsetMs);
    await fs.utimes(filePath, when, when);
  }

  async function writeStaged(dir: string, name: string, offsetMs: number): Promise<string> {
    const filePath = path.join(dir, name);
    await fs.writeFile(filePath, 'half-written snapshot', 'utf-8');
    await ageEntry(filePath, offsetMs);
    return filePath;
  }

  it('removes staging residue abandoned before this process started', async () => {
    const dir = await scratchDir();
    const staged = await writeStaged(dir, stagedName('crashed-session'), -60_000);
    await writeSnapshot(dir, 'crashed-session', snapshot('2026-01-02T12:00:00.000Z'));

    const discovery = await inspectRecoveryDirectory(dir, []);

    // A hard kill between the writer's open and rename is all it takes to leave
    // that file behind, and nothing else in the pipeline would ever remove it.
    await expect(fs.access(staged)).rejects.toThrow();
    // The real snapshot beside the residue is untouched by the sweep.
    expect(discovery.candidate?.recoveryId).toBe('crashed-session');
    expect(await fs.readdir(dir)).toEqual(['crashed-session.json']);
  });

  it('never removes a staging file that a live write is still using', async () => {
    const dir = await scratchDir();
    // A write in this process created its staging file after this process
    // started. That is the whole reason the sweep is age-gated.
    const staged = await writeStaged(dir, stagedName('live-session'), 60_000);

    const discovery = await inspectRecoveryDirectory(dir, []);

    await expect(fs.access(staged)).resolves.toBeUndefined();
    expect(discovery.candidate).toBeNull();
  });

  it('leaves files that only resemble staging residue alone', async () => {
    const dir = await scratchDir();
    const nearMisses = [
      'crashed-session.json.1234.9.0badc0de.tmp',     // no leading dot
      '.crashed-session.json.1234.9.0badc0de.tmp.bak', // trailing suffix
      '.crashed-session.json.1234.9.0badc0de',        // no .tmp suffix
      '.crashed-session.json.1234.9.0badc0.tmp',       // 6 hex digits, not 8
      '.crashed-session.json.1234.9.0badc0de1.tmp',    // 9 hex digits, not 8
      '.crashed-session.json.1234.9.0BADC0DE.tmp',     // the writer emits lowercase
      '.crashed-session.json.pid.9.0badc0de.tmp',      // the pid is always numeric
      '.crashed-session.json.1234.0badc0de.tmp',       // counter segment missing
      '..1234.9.0badc0de.tmp',                         // nothing was staged against
      '.crashed-session.json',                         // an unrelated dotted name
    ];
    const paths: string[] = [];
    for (const name of nearMisses) {
      paths.push(await writeStaged(dir, name, -60_000));
    }
    // A directory that borrows the shape is not writer residue either.
    const stagedDirectory = path.join(dir, stagedName('borrowed-shape'));
    await fs.mkdir(stagedDirectory);
    await ageEntry(stagedDirectory, -60_000);

    await inspectRecoveryDirectory(dir, []);

    for (const filePath of [...paths, stagedDirectory]) {
      await expect(fs.access(filePath)).resolves.toBeUndefined();
    }
  });

  it('does not let staging residue take a slot in the orphan cap', async () => {
    const dir = await scratchDir();
    for (let index = 0; index < MAX_ORPHAN_RECOVERY_FILES + 3; index += 1) {
      await writeSnapshot(
        dir,
        `orphan-${index}`,
        snapshot(new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()),
      );
    }
    for (let index = 0; index < 5; index += 1) {
      await writeStaged(dir, stagedName(`orphan-${index}`), -60_000);
    }
    const inFlight = await writeStaged(dir, stagedName('recent-session'), 60_000);

    const discovery = await inspectRecoveryDirectory(dir, []);

    // The cap bounds recoverable snapshots. Residue is neither retained nor
    // retained *instead of* a snapshot: the newest orphan still wins, and the
    // sweep collected the abandoned staging files around it.
    expect(discovery.candidate?.recoveryId).toBe(`orphan-${MAX_ORPHAN_RECOVERY_FILES + 2}`);
    expect(discovery.retained).toHaveLength(MAX_ORPHAN_RECOVERY_FILES);
    const entries = (await fs.readdir(dir)).sort();
    expect(entries.filter((name) => name.endsWith('.json')))
      .toHaveLength(MAX_ORPHAN_RECOVERY_FILES);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([path.basename(inFlight)]);
  });
});
