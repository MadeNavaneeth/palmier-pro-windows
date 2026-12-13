/**
 * Per-asset transcript cache contracts (upstream TranscriptCache,
 * #504/#557): round-trip persist/load, exact-key invalidation on
 * provider/model/language and on asset file change (size/mtime),
 * pre-read identity verification, serialized same-key stores, sharded
 * reads scoped to the requested assets, malformed entries never served.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, promises as fsp } from 'fs';
import path from 'path';
import os from 'os';
import {
  defaultTranscriptCacheDir,
  listTranscriptCacheEntries,
  loadTranscriptCacheEntry,
  narrowTranscriptCacheEntry,
  readTranscriptCacheEntriesForAssets,
  resolveTranscriptCacheDir,
  statAssetIdentity,
  storeTranscriptCacheEntry,
  transcriptCacheKey,
} from './transcript-cache';
import type { SourceWord } from '../../shared/captions/transcript-session';

const WORDS: SourceWord[] = [
  { word: 'Hello', startSec: 0, endSec: 0.5 },
  { word: 'world.', startSec: 0.6, endSec: 1.0 },
];

const OTHER_WORDS: SourceWord[] = [
  { word: 'Second', startSec: 0, endSec: 0.4 },
  { word: 'take.', startSec: 0.5, endSec: 0.9 },
];

let tmpDir = '';
let cacheDir = '';
let wavPath = '';
let otherWavPath = '';

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcript-cache-'));
  cacheDir = path.join(tmpDir, 'transcripts');
  wavPath = path.join(tmpDir, 'a.wav');
  otherWavPath = path.join(tmpDir, 'b.wav');
  await fs.writeFile(wavPath, Buffer.alloc(64));
  await fs.writeFile(otherWavPath, Buffer.alloc(64));
});

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
});

/** Every `<shard>/<key>.json` path currently under the cache directory. */
async function entryFiles(): Promise<string[]> {
  const files: string[] = [];
  for (const shard of await fs.readdir(cacheDir).catch(() => [])) {
    const shardDir = path.join(cacheDir, shard);
    for (const name of await fs.readdir(shardDir).catch(() => [])) {
      if (name.endsWith('.json')) files.push(path.join(shardDir, name));
    }
  }
  return files;
}

describe('transcript cache key', () => {
  const base = { assetPath: '/x/a.wav', size: 64, mtimeMs: 1234.5 };

  it('is a 32-char hex string (upstream SHA-256 prefix shape)', () => {
    expect(transcriptCacheKey({ ...base, provider: 'local' })).toMatch(/^[0-9a-f]{32}$/);
  });

  it('differs across provider, model, language, path, size, and mtime', () => {
    const key = transcriptCacheKey({ ...base, provider: 'local', model: 'base', language: 'en' });
    expect(transcriptCacheKey({ ...base, provider: 'cloud', model: 'base', language: 'en' })).not.toBe(key);
    expect(transcriptCacheKey({ ...base, provider: 'local', model: 'large', language: 'en' })).not.toBe(key);
    expect(transcriptCacheKey({ ...base, provider: 'local', model: 'base', language: 'de' })).not.toBe(key);
    expect(transcriptCacheKey({ ...base, provider: 'local', model: 'base' })).not.toBe(key);
    expect(transcriptCacheKey({ ...base, assetPath: '/x/b.wav', provider: 'local', model: 'base', language: 'en' })).not.toBe(key);
    expect(transcriptCacheKey({ ...base, size: 65, provider: 'local', model: 'base', language: 'en' })).not.toBe(key);
    expect(transcriptCacheKey({ ...base, mtimeMs: 1235.5, provider: 'local', model: 'base', language: 'en' })).not.toBe(key);
  });
});

describe('store/load round trip', () => {
  it('persists source words and loads them back under the exact key', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', language: undefined, words: WORDS,
    });
    const loaded = await loadTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base',
    });
    expect(loaded?.words).toEqual(WORDS);
    expect(loaded?.provider).toBe('local');
    expect(loaded?.model).toBe('base');
    expect(loaded?.language).toBeNull();
    const stat = await fs.stat(wavPath);
    expect(loaded?.size).toBe(stat.size);
    expect(loaded?.mtimeMs).toBe(stat.mtimeMs);
    expect(await listTranscriptCacheEntries(cacheDir)).toHaveLength(1);
  });

  it('misses on provider, model, or language mismatch', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', language: 'en', words: WORDS,
    });
    expect(await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'cloud', model: 'base', language: 'en' })).toBeNull();
    expect(await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'large', language: 'en' })).toBeNull();
    expect(await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base', language: 'de' })).toBeNull();
    expect(await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' })).toBeNull();
    expect((await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base', language: 'en' }))?.words).toEqual(WORDS);
  });

  it('misses after the asset file changes size or mtime', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', words: WORDS,
    });
    await fs.appendFile(wavPath, Buffer.alloc(16));
    expect(await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' })).toBeNull();

    // Same size, different mtime: re-store, then touch the mtime only.
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', words: WORDS,
    });
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(wavPath, future, future);
    expect(await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' })).toBeNull();
  });

  it('never serves a malformed or hand-moved entry', async () => {
    await fs.mkdir(path.join(cacheDir, 'deadbeef'), { recursive: true });
    await fs.writeFile(path.join(cacheDir, 'broken.json'), '{not json');
    await fs.writeFile(
      path.join(cacheDir, 'deadbeef', `${transcriptCacheKey({ assetPath: wavPath, provider: 'local', size: 64, mtimeMs: 1 })}.json`),
      JSON.stringify({ version: 1, words: 'nope' }),
    );
    expect(await listTranscriptCacheEntries(cacheDir)).toEqual([]);
    expect(narrowTranscriptCacheEntry({ version: 2 })).toBeNull();
    expect(narrowTranscriptCacheEntry(null)).toBeNull();
    expect(await loadTranscriptCacheEntry(path.join(tmpDir, 'missing-dir'), {
      assetPath: wavPath, provider: 'local',
    })).toBeNull();
  });
});

describe('store-time identity verification', () => {
  it('skips the store when the file changed after its identity was captured', async () => {
    const captured = await statAssetIdentity(wavPath);
    expect(captured).not.toBeNull();
    await fs.appendFile(wavPath, Buffer.alloc(16));
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', words: WORDS, expectedIdentity: captured,
    });
    expect(await listTranscriptCacheEntries(cacheDir)).toEqual([]);

    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', words: WORDS, expectedIdentity: await statAssetIdentity(wavPath),
    });
    expect(await listTranscriptCacheEntries(cacheDir)).toHaveLength(1);
  });

  it('skips the store when no identity could be captured', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', words: WORDS, expectedIdentity: null,
    });
    expect(await listTranscriptCacheEntries(cacheDir)).toEqual([]);
  });

  it('serializes concurrent stores for one asset so the later accepted result wins', async () => {
    // The store stats the asset before it enqueues, and same-file stat
    // completions can invert. Gate the second stat behind the first so
    // the first store reaches the queue first; both stores stay
    // concurrent, and the large first payload still shows an unserialized
    // pair finishing out of order (its slow flush would overwrite the
    // later result).
    const statModule = fsp as unknown as { stat: typeof fsp.stat };
    const realStat = statModule.stat;
    let statCalls = 0;
    let releaseSecondStat: (() => void) | null = null;
    const secondStatGate = new Promise<void>((resolve) => {
      releaseSecondStat = resolve;
    });
    statModule.stat = (async (target: string, options?: unknown) => {
      statCalls += 1;
      if (statCalls === 1) {
        const value = await realStat(target as never, options as never);
        releaseSecondStat?.();
        return value;
      }
      await secondStatGate;
      return realStat(target as never, options as never);
    }) as unknown as typeof fsp.stat;

    const large: SourceWord[] = Array.from({ length: 20_000 }, (_, i) => ({
      word: `w${i}`, startSec: i, endSec: i + 0.5,
    }));
    try {
      await Promise.all([
        storeTranscriptCacheEntry(cacheDir, {
          assetPath: wavPath, provider: 'local', model: 'base', words: large,
        }),
        storeTranscriptCacheEntry(cacheDir, {
          assetPath: wavPath, provider: 'local', model: 'base', words: OTHER_WORDS,
        }),
      ]);
    } finally {
      statModule.stat = realStat;
    }

    const loaded = await loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' });
    expect(loaded?.words).toEqual(OTHER_WORDS);
    expect(await entryFiles()).toHaveLength(1);
  });
});

describe('target-scoped reads', () => {
  it('reads only the requested assets, not the whole cache', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', words: WORDS,
    });
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: otherWavPath, provider: 'local', words: OTHER_WORDS,
    });

    const entries = await readTranscriptCacheEntriesForAssets(cacheDir, [wavPath]);
    expect(entries.map((entry) => entry.assetPath)).toEqual([wavPath]);
    expect(entries[0]?.words).toEqual(WORDS);
    expect(await readTranscriptCacheEntriesForAssets(cacheDir, [wavPath, otherWavPath])).toHaveLength(2);
    expect(await readTranscriptCacheEntriesForAssets(path.join(tmpDir, 'missing-dir'), [wavPath])).toEqual([]);
  });

  it('does not serve an entry moved into another asset\'s shard', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', words: WORDS,
    });
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: otherWavPath, provider: 'local', words: OTHER_WORDS,
    });
    const byAssetPath = new Map<string, string>();
    for (const file of await entryFiles()) {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { assetPath: string };
      byAssetPath.set(parsed.assetPath, file);
    }
    const targetShard = path.dirname(byAssetPath.get(wavPath)!);
    await fs.copyFile(byAssetPath.get(otherWavPath)!, path.join(targetShard, 'foreign.json'));

    const entries = await readTranscriptCacheEntriesForAssets(cacheDir, [wavPath]);
    expect(entries.map((entry) => entry.assetPath)).toEqual([wavPath]);
    expect(entries).toHaveLength(1);
  });
});

describe('cache directory resolution', () => {
  it('honors an injected resolver, including a null that disables the cache', () => {
    expect(resolveTranscriptCacheDir(() => null)).toBeNull();
    expect(resolveTranscriptCacheDir(() => cacheDir)).toBe(cacheDir);
    expect(resolveTranscriptCacheDir(undefined)).toBe(defaultTranscriptCacheDir());
  });
});