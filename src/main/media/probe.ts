/**
 * Media probing via ffprobe — pure main-process utility, no Electron.
 *
 * Split out of ipc/media.ts so non-IPC consumers (the generation importer in
 * the Agent executor) can use it without pulling Electron into unit tests.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { pickTimecodeFromTags } from '../../shared/media/timecode';

const execFileAsync = promisify(execFile);

export interface MediaProbeResult {
  path: string;
  filename: string;
  duration: number; // seconds
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  fileSize: number;
  type: 'video' | 'audio' | 'image';
  /** Embedded SMPTE start timecode, when the container carries one (#154). */
  startTimecode?: string;
}

/** Subset of one ffprobe stream entry that this module reads. */
interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  tags?: Record<string, string>;
}

/** Subset of ffprobe's container-level `format` object that this module reads. */
interface FfprobeFormat {
  duration?: string;
  tags?: Record<string, string>;
}

/** Subset of ffprobe's JSON document that this module reads. */
interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asTags(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const tags: Record<string, string> = {};
  for (const [key, tag] of Object.entries(record)) {
    if (typeof tag === 'string') tags[key] = tag;
  }
  return tags;
}

function asStream(value: unknown): FfprobeStream {
  const stream = asRecord(value) ?? {};
  return {
    codec_type: asString(stream.codec_type),
    codec_name: asString(stream.codec_name),
    width: asNumber(stream.width),
    height: asNumber(stream.height),
    r_frame_rate: asString(stream.r_frame_rate),
    sample_rate: asString(stream.sample_rate),
    channels: asNumber(stream.channels),
    tags: asTags(stream.tags),
  };
}

/** parseInt over a JSON field ffprobe may omit; a missing field stays NaN. */
function parseInteger(value: string | number | undefined): number {
  return parseInt(String(value));
}

/**
 * Narrow parsed ffprobe JSON to the fields this module reads.
 *
 * ffprobe's output crosses a process boundary and is parsed as unknown JSON,
 * so every consumed field is checked here. Absent or wrongly-typed fields read
 * as undefined, which is how ffprobe already reports fields it has no value
 * for, and callers treat them as optional.
 */
export function parseFfprobeOutput(value: unknown): FfprobeOutput {
  const data = asRecord(value);
  if (!data) return {};
  const format = asRecord(data.format);
  return {
    streams: Array.isArray(data.streams) ? data.streams.map(asStream) : undefined,
    format: format
      ? { duration: asString(format.duration), tags: asTags(format.tags) }
      : undefined,
  };
}

export async function probeMedia(filePath: string): Promise<MediaProbeResult> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  const data = parseFfprobeOutput(JSON.parse(stdout));
  const format = data.format;
  const videoStream = data.streams?.find((s) => s.codec_type === 'video');
  const audioStream = data.streams?.find((s) => s.codec_type === 'audio');

  const ext = path.extname(filePath).toLowerCase();
  const imageExts = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];
  const audioExts = ['.mp3', '.wav', '.aac', '.ogg', '.flac', '.m4a'];

  let type: 'video' | 'audio' | 'image' = 'video';
  if (imageExts.includes(ext)) type = 'image';
  else if (audioExts.includes(ext) || (!videoStream && audioStream)) type = 'audio';

  const fpsStr = videoStream?.r_frame_rate || '0/1';
  const [num, den] = fpsStr.split('/').map(Number);
  const fps = den ? num / den : 0;

  const stat = await fs.stat(filePath);
  const timecode = pickTimecodeFromTags(videoStream?.tags, format?.tags);

  return {
    path: filePath,
    filename: path.basename(filePath),
    duration: parseFloat(format?.duration ?? '') || 0,
    width: videoStream ? parseInteger(videoStream.width) : undefined,
    height: videoStream ? parseInteger(videoStream.height) : undefined,
    fps: fps > 0 ? Math.round(fps * 100) / 100 : undefined,
    codec: videoStream?.codec_name,
    audioCodec: audioStream?.codec_name,
    sampleRate: audioStream ? parseInteger(audioStream.sample_rate) :
      undefined,
    channels: audioStream?.channels,
    fileSize: stat.size,
    type,
    ...(timecode ? { startTimecode: timecode } : {}),
  };
}

// ─── Embedded audio-track enumeration (#429) ────────────────────────────────

/**
 * One embedded audio stream of a media file, as ffprobe sees it. This is
 * the stable identity a positional trackIndex request is resolved to
 * (upstream PR #429 validates the index once and carries a stable track
 * id thereafter): trackIndex is the caller's 0-based position among the
 * audio streams, while streamIndex/streamId anchor to the stream itself
 * in the file, so downstream ffmpeg mapping (0:<streamIndex>) does not
 * depend on how the neighbouring streams are enumerated.
 */
export interface AudioTrackInfo {
  /** 0-based position among the file's audio streams (0 = first audio). */
  trackIndex: number;
  /** Absolute ffprobe stream index — stable for this file. */
  streamIndex: number;
  /** ffprobe stream id (e.g. "0x2") when the container provides one. */
  streamId?: string;
  codec?: string;
  channels?: number;
  sampleRate?: number;
  language?: string;
  title?: string;
}

/** Pure ffprobe-JSON to audio-track list conversion (unit-testable). */
export function parseAudioTracks(data: unknown): AudioTrackInfo[] {
  const streams = (data as { streams?: unknown } | null)?.streams;
  if (!Array.isArray(streams)) return [];
  const tracks: AudioTrackInfo[] = [];
  streams.forEach((stream, position) => {
    const s = stream as Record<string, unknown>;
    if (s?.codec_type !== 'audio') return;
    const indexNum = Number(s.index);
    const channelsNum = Number(s.channels);
    const sampleRateNum = Number(s.sample_rate);
    const tags = (s.tags ?? {}) as Record<string, unknown>;
    const language = typeof tags.language === 'string' && tags.language ? tags.language : undefined;
    const title = typeof tags.title === 'string' && tags.title ? tags.title : undefined;
    const streamId = typeof s.id === 'string' && s.id
      ? s.id
      : (typeof s.id === 'number' && Number.isFinite(s.id) ? String(s.id) : undefined);
    tracks.push({
      trackIndex: tracks.length,
      streamIndex: Number.isInteger(indexNum) && indexNum >= 0 ? indexNum : position,
      ...(streamId ? { streamId } : {}),
      ...(typeof s.codec_name === 'string' && s.codec_name ? { codec: s.codec_name } : {}),
      ...(Number.isFinite(channelsNum) && channelsNum > 0 ? { channels: channelsNum } : {}),
      ...(Number.isFinite(sampleRateNum) && sampleRateNum > 0 ? { sampleRate: sampleRateNum } : {}),
      ...(language ? { language } : {}),
      ...(title ? { title } : {}),
    });
  });
  return tracks;
}

/** Enumerate a file's embedded audio streams via ffprobe. */
export async function probeAudioTracks(filePath: string): Promise<AudioTrackInfo[]> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_streams',
    filePath,
  ]);
  return parseAudioTracks(JSON.parse(stdout));
}

/** Resolve a validated positional index to its stable track record. */
export function resolveAudioTrack(
  tracks: readonly AudioTrackInfo[],
  trackIndex: number,
): AudioTrackInfo | undefined {
  if (!Number.isInteger(trackIndex) || trackIndex < 0) return undefined;
  return tracks.find((t) => t.trackIndex === trackIndex);
}

/**
 * The stable id a resolved track carries internally: the container's own
 * ffprobe stream id when present, else its absolute stream index.
 */
export function audioTrackStableId(track: AudioTrackInfo): string {
  return track.streamId ?? ('stream-' + track.streamIndex);
}

/** Human-readable available-track list for refusal messages. */
export function describeAudioTracks(tracks: readonly AudioTrackInfo[]): string {
  if (tracks.length === 0) return 'no audio tracks';
  return tracks.map((t) => {
    const parts = ['stream ' + t.streamIndex];
    if (t.streamId) parts.push(t.streamId);
    if (t.codec) parts.push(t.codec);
    if (t.channels) parts.push(t.channels + 'ch');
    if (t.language) parts.push('"' + t.language + '"');
    if (t.title) parts.push('"' + t.title + '"');
    return t.trackIndex + ' (' + parts.join(', ') + ')';
  }).join(', ');
}

/** Pure ffmpeg argument builder for extracting one resolved audio stream. */
export function extractAudioTrackArgs(
  filePath: string,
  track: AudioTrackInfo,
  destPath: string,
): string[] {
  return [
    '-y', '-i', filePath,
    '-map', '0:' + track.streamIndex,
    '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
    destPath,
  ];
}

/**
 * Extract one resolved audio stream to a standalone 16 kHz mono WAV (the
 * shape both transcription engines accept). On success the caller owns
 * the returned temp path and must remove it after use; on failure any
 * partial file this call wrote is removed here and the original error
 * rethrown (the caller never learns the dest path on failure, so its
 * cleanup blocks cannot remove a partial WAV).
 */
export async function extractAudioTrack(
  filePath: string,
  track: AudioTrackInfo,
  destPath?: string,
  deps: { runFfmpeg?: (args: string[]) => Promise<unknown> } = {},
): Promise<string> {
  const dest = destPath ?? path.join(os.tmpdir(), 'palmier-track-' + randomUUID() + '.wav');
  try {
    await (deps.runFfmpeg ?? ((args: string[]) => execFileAsync('ffmpeg', args)))(
      extractAudioTrackArgs(filePath, track, dest),
    );
  } catch (err) {
    await fs.rm(dest, { force: true }).catch(() => undefined);
    throw err;
  }
  return dest;
}
