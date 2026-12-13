/**
 * Per-asset transcript cache (upstream PR #504/#557 cache-backed
 * documents; upstream `TranscriptCache` in
 * Sources/PalmierPro/Transcription/TranscriptCache.swift).
 *
 * Upstream semantics, verified against palmier-io/palmier-pro@main:
 * a disk + memory cache of full `TranscriptionResult`s keyed by FILE
 * IDENTITY alone for the local engine:
 *   key = SHA256("<path>|<mtimeIntervalSince1970>|<size>") hex, first 32
 * chars, stored as "<key>.json" under Caches/<subsystem>/Transcripts.
 * The cloud variant prefixes "cloud|<language>|full" (or
 * "cloud|<language>|<lower>...<upper>" for a windowed range) before the
 * same base. A forced locale on the local path bypasses the cache
 * entirely (never reads, never stores), and a local censorProfanity
 * variant bypasses it too. Local entries store the FULL transcript;
 * windowed reads filter it. `cachedTimelineTranscript` then serves the
 * Index document provider-by-provider (cloud first, then local),
 * requiring cache coverage of EVERY automatic target asset before
 * picking the dominant speech track (most spoken words, > 0).
 *
 * Windows adaptation (documented, deliberate): this port has three
 * engine kinds (local / custom / cloud, `resolveSttEngine`) and a
 * selectable local model, so the Windows key prefixes
 * "<provider>|<model>|<language>|" before upstream's
 * "<path>|<mtimeMs>|<size>" base, and the file name is the same
 * SHA-256 hex truncated to 32 chars, inside a per-asset shard named
 * for the asset path alone so a read touches only its own targets.
 * Language absent reads as "auto"
 * (upstream's cloud default), which keeps a forced-language entry from
 * ever serving an auto-detect read and vice versa — the same
 * no-cross-talk property upstream gets by bypassing the cache for a
 * forced locale. Windows transcriptions are always full-asset, so
 * there is no cloud range component. Stored JSON is
 * {words in SOURCE seconds, provider, model, language, assetPath,
 * size, mtimeMs, storedAtMs}; reads re-narrow every field, so a
 * hand-edited or foreign file is ignored, never served.
 *
 * Scope: WRITE-THROUGH only. `transcribeAssets` persists each
 * transcription after a successful run (never a selected-stream
 * extraction, whose words belong to that stream, not the asset file),
 * but no transcription path READS the cache — an explicit
 * `transcribe_audio` still runs the engine, preserving the #147
 * session-refresh contract. The only reader is
 * `getTranscriptDocumentForIndex`, and only when the executor holds no
 * live session. Writes go through the shared serialized atomic writer
 * and are best-effort: a cache failure never fails a transcription.
 */

import { app } from 'electron';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { atomicWriteFile, enqueueWrite } from '../services/project-writer';
import type { SourceWord } from '../../shared/captions/transcript-session';

/** One asset's cached full-asset source words, narrowed on every read. */
export interface TranscriptCacheEntry {
  version: 1;
  assetPath: string;
  size: number;
  mtimeMs: number;
  provider: string;
  model: string | null;
  language: string | null;
  storedAtMs: number;
  words: SourceWord[];
}

export interface TranscriptCacheIdentity {
  assetPath: string;
  provider: string;
  model?: string | null;
  language?: string | null;
}

const CACHE_VERSION = 1;

/**
 * Electron userData transcripts directory (upstream: Caches/<subsystem>/
 * Transcripts). Null outside a real Electron main (unit tests) — the
 * module must not force `app.getPath` at import time, the same rule
 * marker-settings follows. Tests inject their own directory instead.
 */
export function defaultTranscriptCacheDir(): string | null {
  try {
    if (!app?.getPath) return null;
    const userData = app.getPath('userData');
    return typeof userData === 'string' && userData.length > 0
      ? path.join(userData, 'transcripts')
      : null;
  } catch {
    return null;
  }
}

/**
 * Upstream-shaped cache key: SHA-256 over the variant prefix plus the
 * file-identity base "<path>|<mtimeMs>|<size>", hex truncated to 32
 * chars (upstream truncates the same way). Exported for tests and for
 * the exact-key load below.
 */
export function transcriptCacheKey(identity: TranscriptCacheIdentity & { size: number; mtimeMs: number }): string {
  const base = `${identity.assetPath}|${identity.mtimeMs}|${identity.size}`;
  const prefix = `${identity.provider}|${identity.model ?? ''}|${identity.language ?? 'auto'}`;
  return createHash('sha256').update(`${prefix}|${base}`, 'utf8').digest('hex').slice(0, 32);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Narrow an untrusted parsed JSON value to a cache entry, or null. */
export function narrowTranscriptCacheEntry(raw: unknown): TranscriptCacheEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== CACHE_VERSION) return null;
  if (typeof record.assetPath !== 'string' || record.assetPath.length === 0) return null;
  if (!isFiniteNumber(record.size) || record.size < 0) return null;
  if (!isFiniteNumber(record.mtimeMs)) return null;
  if (typeof record.provider !== 'string' || record.provider.length === 0) return null;
  if (!(record.model === null || record.model === undefined || typeof record.model === 'string')) return null;
  if (!(record.language === null || record.language === undefined || typeof record.language === 'string')) return null;
  if (!isFiniteNumber(record.storedAtMs)) return null;
  if (!Array.isArray(record.words)) return null;
  const words: SourceWord[] = [];
  for (const item of record.words) {
    if (typeof item !== 'object' || item === null) return null;
    const word = item as Record<string, unknown>;
    if (typeof word.word !== 'string' || word.word.length === 0) return null;
    if (!isFiniteNumber(word.startSec) || !isFiniteNumber(word.endSec)) return null;
    words.push({ word: word.word, startSec: word.startSec, endSec: word.endSec });
  }
  return {
    version: CACHE_VERSION,
    assetPath: record.assetPath,
    size: record.size,
    mtimeMs: record.mtimeMs,
    provider: record.provider,
    model: typeof record.model === 'string' ? record.model : null,
    language: typeof record.language === 'string' ? record.language : null,
    storedAtMs: record.storedAtMs,
    words,
  };
}

/**
 * The shard directory holding every cached variant of one asset: a
 * hash of the asset PATH only, so the Index reads that asset's own
 * entries instead of the whole transcription history. The file name
 * inside still carries the full identity key (path + size + mtime +
 * provider/model/language), so every version of a source file stays
 * grouped in one shard instead of scattering across the cache.
 */
function assetShardDir(dir: string, assetPath: string): string {
  return path.join(dir, createHash('sha256').update(assetPath, 'utf8').digest('hex').slice(0, 32));
}

/**
 * Persist one asset's transcription. The identity the caller captured
 * BEFORE the engine read the source is verified here, and the store is
 * skipped when the file no longer matches: otherwise words from the
 * replaced file would be filed under the replacement's key and served
 * for it. Callers that omit the capture keep the store-time stat, and
 * a null capture (unreadable source) has nothing to verify, so it
 * skips. Best effort: throws only on stat failure, which callers
 * swallow (the cache must never fail a transcription).
 */
export async function storeTranscriptCacheEntry(
  dir: string,
  input: TranscriptCacheIdentity & {
    words: readonly SourceWord[];
    expectedIdentity?: { size: number; mtimeMs: number } | null;
  },
): Promise<void> {
  const stat = await fs.stat(input.assetPath);
  if (input.expectedIdentity !== undefined
    && (input.expectedIdentity === null
      || stat.size !== input.expectedIdentity.size
      || stat.mtimeMs !== input.expectedIdentity.mtimeMs)) {
    return;
  }
  const entry: TranscriptCacheEntry = {
    version: CACHE_VERSION,
    assetPath: input.assetPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    provider: input.provider,
    model: input.model ?? null,
    language: input.language ?? null,
    storedAtMs: Date.now(),
    words: input.words.map((w) => ({ word: w.word, startSec: w.startSec, endSec: w.endSec })),
  };
  const key = transcriptCacheKey(entry);
  const filePath = path.join(assetShardDir(dir, entry.assetPath), `${key}.json`);
  // Serialized per destination: two concurrent transcriptions of one
  // asset are both accepted, and the later accepted result must win on
  // disk rather than whichever flush finishes last. A failed store is
  // contained by the queue and does not block the next.
  await enqueueWrite(filePath, () => atomicWriteFile(filePath, `${JSON.stringify(entry)}\n`));
}

/** Parsed, narrowed entry at `filePath`, or null when missing, torn, or foreign. */
async function readEntryFile(filePath: string): Promise<TranscriptCacheEntry | null> {
  try {
    return narrowTranscriptCacheEntry(JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown);
  } catch {
    return null;
  }
}

/**
 * Exact-key load: the entry stored for this provider/model/language
 * variant of the asset's CURRENT file identity, or null on any
 * mismatch (different provider, model, or language; file changed
 * since the store; missing or malformed entry). This is the
 * invalidation contract: no silent stale transcripts.
 */
export async function loadTranscriptCacheEntry(
  dir: string,
  identity: TranscriptCacheIdentity,
): Promise<TranscriptCacheEntry | null> {
  let stat: { size: number; mtimeMs: number };
  try {
    stat = await fs.stat(identity.assetPath);
  } catch {
    return null;
  }
  const key = transcriptCacheKey({ ...identity, size: stat.size, mtimeMs: stat.mtimeMs });
  const entry = await readEntryFile(path.join(assetShardDir(dir, identity.assetPath), `${key}.json`));
  if (!entry) return null;
  // Defense in depth: the filename already encodes the identity, but a
  // hand-moved file must not serve under a key it was not written for.
  if (entry.assetPath !== identity.assetPath
    || entry.provider !== identity.provider
    || entry.model !== (identity.model ?? null)
    || entry.language !== (identity.language ?? null)
    || entry.size !== stat.size
    || entry.mtimeMs !== stat.mtimeMs) {
    return null;
  }
  return entry;
}

/**
 * Every narrowed entry stored for one of `assetPaths` (missing
 * directory or shard = no entries). This is the Index serve path,
 * which mirrors upstream's provider-by-provider coverage scan and
 * therefore needs every variant of the current target assets: cost
 * follows the targets, not the user's whole transcription history,
 * and the reads are asynchronous so a large cache never blocks main.
 */
export async function readTranscriptCacheEntriesForAssets(
  dir: string,
  assetPaths: Iterable<string>,
): Promise<TranscriptCacheEntry[]> {
  const paths = [...new Set(assetPaths)];
  const perAsset = await Promise.all(paths.map(async (assetPath) => {
    const shardDir = assetShardDir(dir, assetPath);
    let names: string[];
    try {
      names = await fs.readdir(shardDir);
    } catch {
      return [];
    }
    const entries = await Promise.all(names
      .filter((name) => name.endsWith('.json'))
      .map((name) => readEntryFile(path.join(shardDir, name))));
    // A hand-moved entry must not serve under an asset it was not
    // written for; the shard is a lookup shortcut, not proof.
    return entries.filter((entry): entry is TranscriptCacheEntry =>
      entry !== null && entry.assetPath === assetPath);
  }));
  return perAsset.flat();
}

/** Every narrowed entry in `dir` across all asset shards (missing directory = none). */
export async function listTranscriptCacheEntries(dir: string): Promise<TranscriptCacheEntry[]> {
  let shards: string[];
  try {
    shards = await fs.readdir(dir);
  } catch {
    return [];
  }
  const perShard = await Promise.all(shards.map(async (shard) => {
    const shardDir = path.join(dir, shard);
    let names: string[];
    try {
      names = await fs.readdir(shardDir);
    } catch {
      return [];
    }
    const entries = await Promise.all(names
      .filter((name) => name.endsWith('.json'))
      .map((name) => readEntryFile(path.join(shardDir, name))));
    return entries.filter((entry): entry is TranscriptCacheEntry => entry !== null);
  }));
  return perShard.flat();
}

/** Current file identity for an asset path, or null when unreadable. */
export async function statAssetIdentity(assetPath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const stat = await fs.stat(assetPath);
    return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

/**
 * The transcript cache directory: the injected resolver when the caller
 * supplies one (its null disables the cache), otherwise Electron's
 * userData location. Only an absent resolver falls back to the default,
 * which is the contract the executor's dependency documents.
 */
export function resolveTranscriptCacheDir(injected?: () => string | null): string | null {
  return injected ? injected() : defaultTranscriptCacheDir();
}