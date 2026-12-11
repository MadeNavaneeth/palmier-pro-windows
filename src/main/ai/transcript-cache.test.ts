/**
 * Per-asset transcript cache contracts (upstream TranscriptCache,
 * #504/#557): round-trip persist/load, exact-key invalidation on
 * provider/model/language and on asset file change (size/mtime),
 * malformed entries never served.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as fsSync from 'fs';
import path from 'path';
import os from 'os';
import {
  listTranscriptCacheEntries,
  loadTranscriptCacheEntry,
  narrowTranscriptCacheEntry,
  storeTranscriptCacheEntry,
  transcriptCacheKey,
} from './transcript-cache';
import type { SourceWord } from '../../shared/captions/transcript-session';

const WORDS: SourceWord[] = [
  { word: 'Hello', startSec: 0, endSec: 0.5 },
  { word: 'world.', startSec: 0.6, endSec: 1.0 },
];

let tmpDir = '';
let cacheDir = '';
let wavPath = '';

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-transcript-cache-'));
  cacheDir = path.join(tmpDir, 'transcripts');
  wavPath = path.join(tmpDir, 'a.wav');
  await fs.writeFile(wavPath, Buffer.alloc(64));
});

afterEach(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
});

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
    const loaded = loadTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base',
    });
    expect(loaded?.words).toEqual(WORDS);
    expect(loaded?.provider).toBe('local');
    expect(loaded?.model).toBe('base');
    expect(loaded?.language).toBeNull();
    const stat = fsSync.statSync(wavPath);
    expect(loaded?.size).toBe(stat.size);
    expect(loaded?.mtimeMs).toBe(stat.mtimeMs);
    expect(listTranscriptCacheEntries(cacheDir)).toHaveLength(1);
  });

  it('misses on provider, model, or language mismatch', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', language: 'en', words: WORDS,
    });
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'cloud', model: 'base', language: 'en' })).toBeNull();
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'large', language: 'en' })).toBeNull();
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base', language: 'de' })).toBeNull();
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' })).toBeNull();
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base', language: 'en' })?.words).toEqual(WORDS);
  });

  it('misses after the asset file changes size or mtime', async () => {
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', words: WORDS,
    });
    await fs.appendFile(wavPath, Buffer.alloc(16));
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' })).toBeNull();

    // Same size, different mtime: re-store, then touch the mtime only.
    await storeTranscriptCacheEntry(cacheDir, {
      assetPath: wavPath, provider: 'local', model: 'base', words: WORDS,
    });
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(wavPath, future, future);
    expect(loadTranscriptCacheEntry(cacheDir, { assetPath: wavPath, provider: 'local', model: 'base' })).toBeNull();
  });

  it('never serves a malformed or hand-moved entry', async () => {
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, 'broken.json'), '{not json');
    await fs.writeFile(path.join(cacheDir, `${transcriptCacheKey({
      assetPath: wavPath, provider: 'local', size: 64, mtimeMs: 1,
    })}.json`), JSON.stringify({ version: 1, words: 'nope' }));
    expect(listTranscriptCacheEntries(cacheDir)).toEqual([]);
    expect(narrowTranscriptCacheEntry({ version: 2 })).toBeNull();
    expect(narrowTranscriptCacheEntry(null)).toBeNull();
    expect(loadTranscriptCacheEntry(path.join(tmpDir, 'missing-dir'), {
      assetPath: wavPath, provider: 'local',
    })).toBeNull();
  });
});