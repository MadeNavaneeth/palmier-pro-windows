/**
 * Read the narrow modern QuickTime TimeCode32 (tmcd) source-clock case.
 *
 * No renderer/Agent IPC is added here. A future sync caller must first resolve
 * a video asset from its authorized project, then use the original file path.
 * A label from the media library or FCPXML is not source-clock evidence.
 */
import { execFile } from 'child_process';
import fs from 'fs/promises';
import type { Stats } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { sourceClockFromFrameCount, sourceClockFromLabel, type SourceClock,
  type SourceClockRate } from '../../shared/media/source-clock';
import type { MediaAsset } from '../../shared/types/project';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_OUTPUT = 256 * 1024;
const MAX_STREAMS = 64;
const MAX_DESCRIPTION_BYTES = 4096;

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : undefined;
}

/** FFprobe represents some integer fields as strings. Never coerce other types. */
function uint(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() === value && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function positiveInt(value: unknown): number | null {
  const parsed = uint(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function rational(value: unknown): SourceClockRate | null {
  if (typeof value !== 'string') return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  if (!match || match[0] !== value) return null;
  const numerator = positiveInt(match[1]);
  const denominator = positiveInt(match[2]);
  return numerator !== null && denominator !== null ? { numerator, denominator } : null;
}

function equalRate(a: SourceClockRate, b: SourceClockRate): boolean {
  return BigInt(a.numerator) * BigInt(b.denominator)
    === BigInt(b.numerator) * BigInt(a.denominator);
}

function movFormat(data: RecordValue): boolean {
  const format = record(data.format);
  if (typeof format?.format_name !== 'string' || !format.format_name.split(',').includes('mov')) {
    return false;
  }
  // With -nofind_stream_info the demuxer may not publish format.start_time.
  // We independently require all A/V and the timecode stream origins to be zero.
  const start = format.start_time;
  return start === undefined || (typeof start === 'string' && start.trim() === start && /^-?0(?:\.0+)?$/.test(start));
}

function streamArray(data: RecordValue): RecordValue[] | null {
  if (!Array.isArray(data.streams) || data.streams.length > MAX_STREAMS) return null;
  const result: RecordValue[] = [];
  const seen = new Set<number>();
  for (const value of data.streams) {
    const stream = record(value);
    const index = uint(stream?.index);
    if (!stream || index === null || seen.has(index) || typeof stream.codec_type !== 'string') {
      return null;
    }
    seen.add(index);
    result.push(stream);
  }
  return result;
}

/** Exact declared editable-media duration; never reconstructed from rounded fps. */
export interface SourceClockSpan {
  ticks: number;
  timeBase: SourceClockRate;
}

/** Verified timecode and media coverage; structural evidence for the pure planner. */
export interface SourceClockProbeEvidence {
  clock: SourceClock;
  /** Maximum declared duration of all editable video/audio streams. */
  duration: SourceClockSpan;
  videoDuration: SourceClockSpan;
  /** Conservative shortest declared audio duration when stream selection is unknown. */
  audioDuration?: SourceClockSpan;
  timecodeDuration: SourceClockSpan;
}

/** File stamps remain main-process-only, tied to the authorized original path. */
export interface SourceClockFileIdentity {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface VerifiedSourceClock extends SourceClockProbeEvidence {
  fileIdentity: SourceClockFileIdentity;
}

function compareSpans(a: SourceClockSpan, b: SourceClockSpan): number {
  const left = BigInt(a.ticks) * BigInt(a.timeBase.numerator) * BigInt(b.timeBase.denominator);
  const right = BigInt(b.ticks) * BigInt(b.timeBase.numerator) * BigInt(a.timeBase.denominator);
  return left < right ? -1 : left > right ? 1 : 0;
}

interface ProbePlan {
  index: number;
  rate: SourceClockRate;
  timeBase: SourceClockRate;
  duration: number;
  labels: unknown[];
  mediaDuration: SourceClockSpan;
  videoDuration: SourceClockSpan;
  audioDuration?: SourceClockSpan;
}

function streamLabels(...streams: RecordValue[]): unknown[] {
  return streams.map(stream => record(stream.tags)?.timecode).filter(value => value !== undefined);
}

/**
 * First pass reads only stream metadata. Require one unambiguous ordinary
 * video and one tmcd data stream, starting at source time zero. This first
 * implementation refuses edited/multi-sample/unknown-coverage timecode
 * tracks instead of treating their first timecode as continuous for trims.
 */
function inspectMetadata(value: unknown): ProbePlan | null {
  const data = record(value);
  if (!data || !movFormat(data)) return null;
  const streams = streamArray(data);
  if (!streams) return null;
  if (streams.some(stream => !['video', 'audio', 'data'].includes(stream.codec_type as string))) return null;
  const videos = streams.filter(stream => stream.codec_type === 'video');
  const dataStreams = streams.filter(stream => stream.codec_type === 'data');
  if (videos.length !== 1 || dataStreams.length !== 1) return null;
  const [video] = videos;
  const [tmcd] = dataStreams;
  if (uint(record(video.disposition)?.attached_pic) !== 0
      || uint(video.start_pts) !== 0 || uint(tmcd.start_pts) !== 0
      || tmcd.codec_tag_string !== 'tmcd' || uint(tmcd.nb_frames) !== 1
      || streams.some(stream => stream !== tmcd && (stream.codec_tag_string === 'tmcd' || stream.codec_tag_string === 'tc64'))) {
    return null;
  }
  const index = uint(tmcd.index);
  const rate = rational(tmcd.avg_frame_rate);
  const timeBase = rational(tmcd.time_base);
  const duration = positiveInt(tmcd.duration_ts);
  if (index === null || !rate || !timeBase || duration === null) return null;

  // The declared single sample must cover every editable A/V stream, not
  // just the video: an audio tail can extend the asset beyond the clock.
  // Compare exact seconds, not rounded fps or duration.
  const clockSpan = { ticks: duration, timeBase };
  let mediaDuration: SourceClockSpan | undefined;
  let videoDuration: SourceClockSpan | undefined;
  let audioDuration: SourceClockSpan | undefined;
  for (const stream of streams) {
    if (stream === tmcd) continue;
    const base = rational(stream.time_base);
    const end = positiveInt(stream.duration_ts);
    if (uint(stream.start_pts) !== 0 || !base || end === null) return null;
    const span = { ticks: end, timeBase: base };
    if (compareSpans(clockSpan, span) < 0) return null;
    if (!mediaDuration || compareSpans(span, mediaDuration) > 0) mediaDuration = span;
    if (stream === video) videoDuration = span;
    if (stream.codec_type === 'audio' && (!audioDuration || compareSpans(span, audioDuration) < 0)) {
      audioDuration = span;
    }
  }
  if (!mediaDuration || !videoDuration) return null;
  return {
    index, rate, timeBase, duration, labels: streamLabels(video, tmcd),
    mediaDuration, videoDuration, ...(audioDuration ? { audioDuration } : {}),
  };
}

/** Decodes only the explicitly bounded ffprobe hex column, never the ASCII column. */
function readHexDump(value: unknown, size: number): Buffer | null {
  if (typeof value !== 'string' || size <= 0 || size > MAX_DESCRIPTION_BYTES
      || value.length > Math.ceil(size / 16) * 70 + 4) return null;
  const lines = value.split(/\r?\n/);
  if (lines[0] === '') lines.shift();
  if (lines.at(-1) === '') lines.pop();
  if (lines.length !== Math.ceil(size / 16)) return null;
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < lines.length; i++) {
    const offset = i * 16;
    const count = Math.min(16, size - offset);
    const line = lines[i];
    const prefix = offset.toString(16).padStart(8, '0') + ': ';
    if (!line.startsWith(prefix) || line.length !== 51 + count || line.slice(49, 51) !== '  ') {
      return null;
    }
    const hexColumn = line.slice(10, 49).trimEnd();
    if (!/^(?:[0-9a-f]{4} )*(?:[0-9a-f]{2}|[0-9a-f]{4})$/i.test(hexColumn)) return null;
    const hex = hexColumn.replace(/ /g, '');
    if (hex.length !== count * 2) return null;
    Buffer.from(hex, 'hex').copy(bytes, offset);
  }
  return bytes;
}

/**
 * FFmpeg's MOV demuxer exports tmcd sample-description bytes after the
 * generic sample-entry fields: reserved, flags, timescale, frame duration,
 * quanta, reserved byte. The modern TimeCode32 media sample is a big-endian
 * signed frame number (Apple TN2310). Refuse unsupported tape counters,
 * negative values, unknown flags and rounded/inconsistent rate or quanta.
 */
function readDescription(stream: RecordValue): {
  rate: SourceClockRate; flags: number;
} | null {
  const size = uint(stream.extradata_size);
  if (size === null || size < 18 || size > MAX_DESCRIPTION_BYTES) return null;
  const bytes = readHexDump(stream.extradata, size);
  if (!bytes || bytes.readUInt32BE(0) !== 0 || bytes[17] !== 0) return null;
  const flags = bytes.readUInt32BE(4);
  const numerator = bytes.readUInt32BE(8);
  const denominator = bytes.readUInt32BE(12);
  const quanta = bytes[16];
  if (flags > 7 || numerator === 0 || denominator === 0 || quanta === 0) return null;
  const rate = { numerator, denominator };
  if (!equalRate(rate, { numerator: quanta, denominator: 1 })
      && !equalRate(rate, { numerator: quanta * 1000, denominator: 1001 })) return null;
  return { rate, flags };
}

/** Validate a metadata pass and its exact-stream first-packet result. */
export function parseSourceClockProbeEvidence(metadata: unknown, selectedPacket: unknown): SourceClockProbeEvidence | null {
  const plan = inspectMetadata(metadata);
  const data = record(selectedPacket);
  if (!plan || !data || !movFormat(data)) return null;
  const streams = streamArray(data);
  if (!streams || streams.length !== 1 || !Array.isArray(data.packets) || data.packets.length !== 1) {
    return null;
  }
  const [stream] = streams;
  const rate = rational(stream.avg_frame_rate);
  const timeBase = rational(stream.time_base);
  const packet = record(data.packets[0]);
  if (uint(stream.index) !== plan.index || stream.codec_type !== 'data' || stream.codec_tag_string !== 'tmcd'
      || uint(stream.start_pts) !== 0 || uint(stream.nb_frames) !== 1
      || positiveInt(stream.duration_ts) !== plan.duration || !rate || !equalRate(rate, plan.rate)
      || !timeBase || !equalRate(timeBase, plan.timeBase)
      || !packet || uint(packet.stream_index) !== plan.index || uint(packet.pts) !== 0 || uint(packet.dts) !== 0
      || uint(packet.duration) !== plan.duration || uint(packet.size) !== 4
      || typeof packet.flags !== 'string' || packet.flags.trim() !== packet.flags
      || !/^[K_]+$/.test(packet.flags)) return null;

  const description = readDescription(stream);
  const bytes = readHexDump(packet.data, 4);
  if (!description || !bytes || !equalRate(description.rate, plan.rate)) return null;
  const clock = sourceClockFromFrameCount(
    bytes.readInt32BE(0), description.rate, (description.flags & 1) !== 0,
  );
  if (!clock) return null;

  // A stream label is only a cross-check. It cannot stand in for a packet,
  // sample description, or independently known exact clock rate.
  for (const label of [...plan.labels, ...streamLabels(stream)]) {
    if (typeof label !== 'string') return null;
    const taggedClock = sourceClockFromLabel(label, clock.rate);
    if (!taggedClock || taggedClock.frameCount !== clock.frameCount || taggedClock.dropFrame !== clock.dropFrame) {
      return null;
    }
  }

  // Never infer which day a wrapped clock belongs to or accept a source whose
  // visible span crosses the declared 24-hour wrap using constant arithmetic.
  if (description.flags & 2) {
    const boundary = sourceClockFromLabel(clock.dropFrame ? '24:00:00;00' : '24:00:00:00', clock.rate);
    if (!boundary || clock.frameCount >= boundary.frameCount) return null;
    const remaining = BigInt(boundary.frameCount - clock.frameCount)
      * BigInt(plan.timeBase.denominator) * BigInt(clock.rate.denominator);
    const consumed = BigInt(plan.duration)
      * BigInt(plan.timeBase.numerator) * BigInt(clock.rate.numerator);
    if (consumed > remaining) return null;
  }
  return {
    clock,
    duration: plan.mediaDuration,
    videoDuration: plan.videoDuration,
    ...(plan.audioDuration ? { audioDuration: plan.audioDuration } : {}),
    timecodeDuration: { ticks: plan.duration, timeBase: plan.timeBase },
  };
}

/** Existing clock-only parser for callers that do not place clips. */
export function parseSourceClockProbe(metadata: unknown, selectedPacket: unknown): SourceClock | null {
  return parseSourceClockProbeEvidence(metadata, selectedPacket)?.clock ?? null;
}

const PROBE_OPTIONS = [
  '-v', 'error', '-max_alloc', '67108864',
  '-f', 'mov', '-protocol_whitelist', 'file',
  '-enable_drefs', '0', '-use_absolute_path', '0',
  '-nofind_stream_info', '-probesize', '1048576', '-analyzeduration', '1000000',
  '-of', 'json',
] as const;
const FORMAT_ENTRIES = 'format=format_name,start_time';
const STREAM_ENTRIES = 'stream=index,codec_type,codec_tag_string,avg_frame_rate,time_base,start_pts,duration_ts,nb_frames';
const LABEL_ENTRIES = 'stream_tags=timecode';

async function runProbe(filePath: string, args: string[], signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const running = execFileAsync('ffprobe',
    [...PROBE_OPTIONS, ...args, '-i', filePath], {
      encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_OUTPUT,
      windowsHide: true, killSignal: 'SIGKILL', signal,
    });
  const child = running.child;
  // Node's promisified execFile can reject on AbortError before child close.
  // A caller's bounded admission must not be released with a live process.
  const closed = child
    ? new Promise<void>(resolve => { child.once('close', () => resolve()); })
    : Promise.resolve();
  try {
    const { stdout, stderr } = await running;
    signal?.throwIfAborted();
    if (stderr.trim()) return null;
    return JSON.parse(stdout) as unknown;
  } finally {
    await closed;
  }
}

/** A fully qualified local original path; no current-drive root, UNC/device
 * namespace, Win32 alternate stream or DOS device alias. This is a lexical
 * guard; a path/stat sandwich is best-effort identity, not an access token. */
export function isSourceClockLocalPath(value: unknown, platform: NodeJS.Platform = process.platform): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false;
  if (platform !== 'win32') return path.posix.isAbsolute(value) && !value.startsWith('//');
  const windows = value.replace(/\//g, '\\');
  // Keep this narrow reader's native drive-only scope; no namespace paths.
  if (!/^[a-z]:\\/i.test(windows)) return false;
  const tail = windows.slice(3);
  if (!tail || /[<>:"|?*\x00-\x1f]/.test(tail)) return false;
  const dosDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;
  return !tail.split('\\').some(part => dosDevice.test(part.split('.')[0].trimEnd()));
}

function fileIdentityOf(filePath: string, stat: Stats): SourceClockFileIdentity {
  return {
    path: filePath, dev: stat.dev, ino: stat.ino, size: stat.size,
    mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
  };
}

function matchesIdentity(stat: Stats, identity: SourceClockFileIdentity): boolean {
  return stat.isFile() && stat.size > 0 && stat.dev === identity.dev && stat.ino === identity.ino
    && stat.size === identity.size && stat.mtimeMs === identity.mtimeMs && stat.ctimeMs === identity.ctimeMs;
}

/** Recheck an earlier verified asset after the whole multi-file probe window,
 * immediately before the caller's guarded synchronous placement. No IPC path
 * is accepted; the caller must again resolve the live original project asset.
 * A stat comparison is best-effort identity, not a filesystem transaction. */
export async function verifySourceClockEvidence(
  asset: Pick<MediaAsset, 'path' | 'type'>,
  evidence: VerifiedSourceClock,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (!asset || asset.type !== 'video' || !isSourceClockLocalPath(asset.path)
      || asset.path !== evidence.fileIdentity.path) return false;
  try {
    const live = await fs.lstat(asset.path);
    signal?.throwIfAborted();
    return matchesIdentity(live, evidence.fileIdentity);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/**
 * Main-process only: the caller must resolve this asset from its authorized
 * project, not construct it from a user/tool/IPC path. Local regular original
 * video files only; no URL, UNC/device namespace, proxy, or external MOV refs.
 * Each subprocess has explicit time/output/probe/allocation limits. The
 * selected second pass emits at most one packet; work to reach it can still
 * involve demuxing, bounded by the process timeout rather than one file read.
 */
export async function probeSourceClockEvidence(
  asset: Pick<MediaAsset, 'path' | 'type'>,
  signal?: AbortSignal,
): Promise<VerifiedSourceClock | null> {
  signal?.throwIfAborted();
  if (!asset) return null;
  const filePath = asset.path;
  if (asset.type !== 'video' || !isSourceClockLocalPath(filePath)) return null;

  try {
    const before = await fs.lstat(filePath);
    signal?.throwIfAborted();
    if (!before.isFile() || before.size <= 0) return null;
    const fileIdentity = fileIdentityOf(filePath, before);
    const metadata = await runProbe(filePath, [
      '-show_format', '-show_streams',
      '-show_entries', [FORMAT_ENTRIES, STREAM_ENTRIES, 'stream_disposition=attached_pic', LABEL_ENTRIES].join(':'),
    ], signal);
    const plan = inspectMetadata(metadata);
    if (!plan) return null;
    const selectedPacket = await runProbe(filePath, [
      '-select_streams', String(plan.index), '-read_intervals', '%+#1',
      '-show_format', '-show_streams', '-show_packets', '-show_data',
      '-show_entries', [FORMAT_ENTRIES, STREAM_ENTRIES + ',extradata,extradata_size',
        LABEL_ENTRIES, 'packet=stream_index,pts,dts,duration,size,data,flags'].join(':'),
    ], signal);
    const after = await fs.lstat(filePath);
    signal?.throwIfAborted();
    // Don't use a clock read from a file replaced/edited between the two passes.
    if (!matchesIdentity(after, fileIdentity)) return null;
    const parsed = parseSourceClockProbeEvidence(metadata, selectedPacket);
    return parsed ? { ...parsed, fileIdentity } : null;
  } catch {
    signal?.throwIfAborted();
    // Optional sync evidence: missing tool/file, timeout, malformed JSON and
    // unsupported media are honest refusals, not guessed source clocks.
    return null;
  }
}

/** Compatibility clock-only entry point; placement must use full verified evidence. */
export async function probeSourceClock(
  asset: Pick<MediaAsset, 'path' | 'type'>,
  signal?: AbortSignal,
): Promise<SourceClock | null> {
  return (await probeSourceClockEvidence(asset, signal))?.clock ?? null;
}
