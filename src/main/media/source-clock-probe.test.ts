import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { parseSourceClockProbe, parseSourceClockProbeEvidence, probeSourceClock, probeSourceClockEvidence, verifySourceClockEvidence } from './source-clock-probe';
import { sourceClockSeconds } from '../../shared/media/source-clock';

const execFileAsync = promisify(execFile);
type Json = Record<string, unknown>;

function dump(bytes: Buffer): string {
  let result = '\n';
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const chunk = bytes.subarray(offset, offset + 16);
    const groups = chunk.toString('hex').match(/.{1,4}/g)!.join(' ');
    result += offset.toString(16).padStart(8, '0') + ': ' + groups.padEnd(39)
      + '  ' + '.'.repeat(chunk.length) + '\n';
  }
  return result;
}

function fixture(options: {
  numerator?: number; denominator?: number; quanta?: number;
  flags?: number; frame?: number; label?: string;
} = {}) {
  const {
    numerator = 30000, denominator = 1001, quanta = 30,
    flags = 1, frame = 107892, label,
  } = options;
  const format = { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' };
  const description = Buffer.alloc(20);
  description.writeUInt32BE(flags, 4);
  description.writeUInt32BE(numerator, 8);
  description.writeUInt32BE(denominator, 12);
  description[16] = quanta;
  const payload = Buffer.alloc(4);
  payload.writeInt32BE(frame, 0);
  const timing = {
    avg_frame_rate: numerator + '/' + denominator, time_base: '1/' + numerator,
    start_pts: 0, duration_ts: denominator * 3,
  };
  const video: Json = {
    ...timing, index: 0, codec_type: 'video', codec_tag_string: 'mp4v', disposition: { attached_pic: 0 },
    ...(label !== undefined ? { tags: { timecode: label } } : {}),
  };
  const tmcd: Json = {
    ...timing, index: 1, codec_type: 'data', codec_tag_string: 'tmcd', nb_frames: '1',
    ...(label !== undefined ? { tags: { timecode: label } } : {}),
  };
  const selected: Json = { ...tmcd, extradata_size: description.length, extradata: dump(description) };
  const packet: Json = {
    stream_index: 1, pts: 0, dts: 0, duration: denominator * 3, size: '4', flags: 'K__', data: dump(payload),
  };
  const metadata = { format, streams: [video, tmcd] };
  const result = { format, streams: [selected], packets: [packet] };
  return { metadata, result, video, tmcd, selected, packet, description, payload };
}

type Fixture = ReturnType<typeof fixture>;
function read(f: Fixture) { return parseSourceClockProbe(f.metadata, f.result); }

describe('verified tmcd source-clock reader', () => {
  it('reads explicit raw frame count and exact descriptor rate even without labels', () => {
    const f = fixture();
    expect(read(f)).toEqual({ frameCount: 107892, rate: { numerator: 30000, denominator: 1001 }, dropFrame: true });
    expect(sourceClockSeconds(read(f)!)).toBeCloseTo(3599.9964, 8);
    const zero = fixture({ numerator: 12800, denominator: 512, quanta: 25, flags: 0, frame: 0,
      label: '00:00:00:00' });
    expect(read(zero)?.frameCount).toBe(0);
    expect(read(zero)?.rate).toEqual({ numerator: 12800, denominator: 512 });
    const high = fixture({ numerator: 60000, denominator: 1001, quanta: 60, frame: 35964,
      label: '00:10:00;00' });
    expect(sourceClockSeconds(read(high)!)).toBeCloseTo(599.9994, 8);
    const ndf = fixture({ flags: 0, frame: 18000, label: '00:10:00:00' });
    expect(sourceClockSeconds(read(ndf)!)).toBeCloseTo(600.6, 8);
  });

  it('compares equivalent rational rates and durations, not their string spelling', () => {
    const f = fixture({ label: '01:00:00;00' });
    f.tmcd.avg_frame_rate = '60000/2002';
    f.selected.time_base = '2/60000';
    f.video.time_base = '1/60000';
    f.video.duration_ts = 6006;
    expect(read(f)?.frameCount).toBe(107892);
    f.metadata.streams.push({ index: 2, codec_type: 'audio', start_pts: 0, time_base: '1/48000',
      duration_ts: 4800 });
    expect(read(f)?.frameCount).toBe(107892);
  });

  it('retains exact maximum A/V, video, shortest audio and timecode coverage', () => {
    const f = fixture({ numerator: 25, denominator: 1, quanta: 25, flags: 0, frame: 100 });
    f.tmcd.duration_ts = 5;
    f.selected.duration_ts = 5;
    f.packet.duration = 5;
    f.metadata.streams.push(
      { index: 2, codec_type: 'audio', start_pts: 0, time_base: '1/48000', duration_ts: 7200 },
      { index: 3, codec_type: 'audio', start_pts: 0, time_base: '1/48000', duration_ts: 4800 },
    );
    const evidence = parseSourceClockProbeEvidence(f.metadata, f.result);
    expect(evidence).toEqual({
      clock: { frameCount: 100, rate: { numerator: 25, denominator: 1 }, dropFrame: false },
      duration: { ticks: 7200, timeBase: { numerator: 1, denominator: 48000 } },
      videoDuration: { ticks: 3, timeBase: { numerator: 1, denominator: 25 } },
      audioDuration: { ticks: 4800, timeBase: { numerator: 1, denominator: 48000 } },
      timecodeDuration: { ticks: 5, timeBase: { numerator: 1, denominator: 25 } },
    });
    expect(read(f)).toEqual(evidence?.clock);
  });

  it('rejects missing, ambiguous, shifted or noncontinuous first-pass timing', () => {
    const mutations: Array<(f: Fixture) => void> = [
      f => { f.metadata.streams.pop(); },
      f => { f.metadata.streams.push({ ...f.tmcd, index: 2 }); },
      f => { f.metadata.streams.push({ ...f.video, index: 2 }); },
      f => { f.metadata.streams.push({ index: 2, codec_type: 'data', codec_tag_string: 'tc64' }); },
      f => { f.metadata.streams.push({ index: 2, codec_type: 'data', codec_tag_string: 'rtmd' }); },
      f => { f.tmcd.index = 0; },
      f => { f.video.disposition = { attached_pic: 1 }; },
      f => { f.video.start_pts = 1; },
      f => { f.tmcd.start_pts = 1; },
      f => { f.metadata.streams.push({ index: 2, codec_type: 'audio', start_pts: -1,
        time_base: '1/48000', duration_ts: 4800 }); },
      f => { f.metadata.streams.push({ index: 2, codec_type: 'audio', start_pts: 0,
        time_base: '1/48000', duration_ts: 48000 }); },
      f => { f.metadata.streams.push({ index: 2, codec_type: 'audio', start_pts: 0,
        time_base: '1/48000' }); },
      f => { f.metadata.streams.push({ index: 2, codec_type: 'subtitle', start_pts: 0 }); },
      f => { f.tmcd.nb_frames = '2'; },
      f => { delete f.tmcd.nb_frames; },
      f => { f.tmcd.nb_frames = '1\n'; },
      f => { f.video.duration_ts = undefined; },
      f => { f.tmcd.duration_ts = 3002; f.selected.duration_ts = 3002; f.packet.duration = 3002; },
      f => { f.tmcd.avg_frame_rate = '0/0'; },
      f => { f.tmcd.avg_frame_rate = '2997/100'; },
      f => { f.tmcd.time_base = '1/0'; },
      f => { f.metadata.format.format_name = 'matroska,webm'; },
      f => { f.tmcd.codec_tag_string = 'tc64'; },
    ];
    for (const mutate of mutations) {
      const f = fixture();
      mutate(f);
      expect(read(f)).toBeNull();
    }
    expect(parseSourceClockProbe(null, fixture().result)).toBeNull();
    expect(parseSourceClockProbe(fixture().metadata, 'not JSON')).toBeNull();
  });

  it('rejects wrong stream selection, changed stream metadata, absent or damaged packets', () => {
    const mutations: Array<(f: Fixture) => void> = [
      f => { f.result.streams.push({ ...f.selected, index: 2 }); },
      f => { f.selected.index = 2; },
      f => { f.selected.codec_tag_string = 'tc64'; },
      f => { f.selected.start_pts = 1; },
      f => { f.selected.avg_frame_rate = '2997/100'; },
      f => { f.selected.time_base = '1/60000'; },
      f => { f.selected.duration_ts = 4004; },
      f => { f.selected.nb_frames = '2'; },
      f => { f.result.packets.pop(); },
      f => { f.result.packets.push({ ...f.packet }); },
      f => { f.packet.stream_index = 2; },
      f => { f.packet.pts = 1; },
      f => { f.packet.dts = -1; },
      f => { f.packet.duration = 3002; },
      f => { f.packet.size = '5'; },
      f => { f.packet.flags = 'K_C'; },
      f => { f.packet.flags = 'KD_'; },
      f => { f.packet.flags = 'K__\n'; },
      f => { delete f.packet.data; },
      f => { f.packet.data = dump(f.payload).replace('00000000:', '00000010:'); },
      f => { f.packet.data = dump(f.payload).replace('0001 a574', '0001 a57z'); },
      f => { f.packet.data = dump(Buffer.alloc(5)); },
      f => { f.packet.data = dump(f.payload) + dump(f.payload); },
    ];
    for (const mutate of mutations) {
      const f = fixture();
      mutate(f);
      expect(read(f)).toBeNull();
    }
  });

  it('requires real description bytes, consistent quanta and supported flags', () => {
    const mutations: Array<(f: Fixture) => void> = [
      f => { delete f.selected.extradata; },
      f => { f.selected.extradata_size = 17; },
      f => { f.selected.extradata_size = 4097; },
      f => { f.selected.extradata = dump(f.description).replace('00000010:', '00000020:'); },
      f => { f.description.writeUInt32BE(1, 0); f.selected.extradata = dump(f.description); },
      f => { f.description[17] = 1; f.selected.extradata = dump(f.description); },
      f => { f.description.writeUInt32BE(2997, 8); f.selected.extradata = dump(f.description); },
      f => { f.description.writeUInt32BE(0, 12); f.selected.extradata = dump(f.description); },
      f => { f.description[16] = 29; f.selected.extradata = dump(f.description); },
      f => { f.description.writeUInt32BE(8, 4); f.selected.extradata = dump(f.description); },
      f => { f.description.writeUInt32BE(0x10000, 4); f.selected.extradata = dump(f.description); },
      f => { f.payload.writeInt32BE(-1); f.packet.data = dump(f.payload); },
    ];
    for (const mutate of mutations) {
      const f = fixture({ label: '01:00:00;00' });
      mutate(f);
      expect(read(f)).toBeNull();
    }
    expect(read(fixture({ numerator: 25, denominator: 1, quanta: 25, flags: 1, frame: 0 }))).toBeNull();
    expect(read(fixture({ numerator: 2997, denominator: 100, quanta: 30, flags: 0, frame: 0 }))).toBeNull();
  });

  it('uses labels as consistency checks only, never substitutes a display or FCPXML tag', () => {
    for (const label of ['01:00:00:00', '00:59:59;29', 'bad', '00:01:00;00']) {
      const f = fixture({ label });
      expect(read(f)).toBeNull();
    }
    const conflicting = fixture({ label: '01:00:00;00' });
    conflicting.video.tags = { timecode: '00:00:00;00' };
    expect(read(conflicting)).toBeNull();
    const missingPacket = fixture({ label: '01:00:00;00' });
    delete missingPacket.packet.data;
    expect(read(missingPacket)).toBeNull();
    const malformed = fixture();
    malformed.selected.tags = { timecode: 107892 };
    expect(read(malformed)).toBeNull();
  });

  it('refuses a declared 24-hour wrap inside the footage rather than inventing a day', () => {
    const options = { numerator: 25, denominator: 1, quanta: 25, flags: 2 };
    expect(read(fixture({ ...options, frame: 2159999 }))).toBeNull();
    expect(read(fixture({ ...options, frame: 2160000 }))).toBeNull();
    expect(read(fixture({ ...options, frame: 2159997 }))?.frameCount).toBe(2159997);
  });
});

describe('real source-clock reader through FFmpeg/ffprobe', () => {
  async function makeMov(filePath: string, rate: string, tc?: string, fragmented = false) {
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=' + rate,
      '-frames:v', '3', '-c:v', 'mpeg4', ...(tc ? ['-timecode', tc] : []),
      ...(fragmented ? ['-movflags', '+frag_keyframe+empty_moov'] : []),
      '-f', 'mov', filePath,
    ], { timeout: 10000, windowsHide: true });
  }

  it('reads ordinary generated NDF/DF timecode media using the actual local-file entry point', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-clock-probe-'));
    try {
      const examples = [
        ['25', '00:10:00:00', 15000, 600],
        ['24000/1001', '00:10:00:00', 14400, 600.6],
        ['30000/1001', '00:10:00:00', 18000, 600.6],
        ['30000/1001', '01:00:00;00', 107892, 3599.9964],
        ['60000/1001', '00:10:00;00', 35964, 599.9994],
      ] as const;
      for (const [i, [rate, label, frame, seconds]] of examples.entries()) {
        const movie = path.join(dir, 'source & clock ' + i + '.mov');
        await makeMov(movie, rate, label);
        const clock = await probeSourceClock({ type: 'video', path: movie });
        expect(clock?.frameCount).toBe(frame);
        expect(clock?.dropFrame).toBe(label.includes(';'));
        expect(sourceClockSeconds(clock!)).toBeCloseTo(seconds, 8);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('returns exact media evidence and refuses it after the original file is replaced', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-clock-evidence-'));
    try {
      const movie = path.join(dir, 'original.mov');
      const asset = { type: 'video' as const, path: movie };
      await makeMov(movie, '25', '00:10:00:00');
      const evidence = await probeSourceClockEvidence(asset);
      if (!evidence) throw new Error('Expected actual verified source-clock evidence');
      expect(sourceClockSeconds(evidence.clock)).toBe(600);
      expect(evidence.duration).toEqual(evidence.videoDuration);
      expect(evidence.audioDuration).toBeUndefined();
      expect(evidence.duration.ticks * evidence.duration.timeBase.numerator / evidence.duration.timeBase.denominator)
        .toBeCloseTo(3 / 25, 8);
      expect(evidence.fileIdentity.path).toBe(movie);
      expect(await verifySourceClockEvidence(asset, evidence)).toBe(true);

      // Do not follow a filesystem link instead of opening the authorized
      // original file. Windows symlink creation may require special privileges.
      if (process.platform !== 'win32') {
        const alias = path.join(dir, 'alias.mov');
        await fs.symlink(movie, alias);
        expect(await probeSourceClockEvidence({ type: 'video', path: alias })).toBeNull();
        expect(await verifySourceClockEvidence({ type: 'video', path: alias }, evidence)).toBe(false);
      }

      // Simulate an original file changed while another project's clock is
      // being read. Force distinct metadata even on a coarse filesystem.
      await makeMov(movie, '25', '00:20:00:00');
      await fs.utimes(movie, new Date(0), new Date(0));
      expect(await verifySourceClockEvidence(asset, evidence)).toBe(false);
      const replacement = await probeSourceClockEvidence(asset);
      if (!replacement) throw new Error('Expected replacement clock evidence');
      expect(sourceClockSeconds(replacement.clock)).toBe(1200);
      expect(await verifySourceClockEvidence(asset, replacement)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('requires the clock to cover the audio as well as video', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-clock-probe-'));
    try {
      const covered = path.join(dir, 'covered.mov');
      const tail = path.join(dir, 'audio-tail.mov');
      for (const [movie, videoSeconds] of [[covered, '1'], [tail, '0.1']] as const) {
        await execFileAsync('ffmpeg', [
          '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=64x64:r=30000/1001:d=' + videoSeconds,
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
          '-c:v', 'mpeg4', '-c:a', 'aac', '-timecode', '01:00:00;00', '-f', 'mov', movie,
        ], { timeout: 10000, windowsHide: true });
      }
      expect((await probeSourceClock({ type: 'video', path: covered }))?.frameCount).toBe(107892);
      expect(await probeSourceClock({ type: 'video', path: tail })).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('refuses absent timecode, unknown fragmented coverage and non-media files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-clock-probe-'));
    try {
      const plain = path.join(dir, 'plain.mov');
      const fragment = path.join(dir, 'fragment.mov');
      const invalid = path.join(dir, 'invalid.mov');
      await makeMov(plain, '30000/1001');
      await makeMov(fragment, '30000/1001', '01:00:00;00', true);
      await fs.writeFile(invalid, 'not a movie');
      for (const filePath of [plain, fragment, invalid, dir, path.join(dir, 'missing.mov')]) {
        expect(await probeSourceClock({ type: 'video', path: filePath })).toBeNull();
      }
      for (const filePath of ['https://example.invalid/source.mov', 'relative.mov', '//server/share/source.mov']) {
        expect(await probeSourceClock({ type: 'video', path: filePath })).toBeNull();
      }
      expect(await probeSourceClock({ type: 'audio', path: plain })).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('propagates cancellation before probing', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(probeSourceClock({ type: 'video', path: 'ignored.mov' }, controller.signal))
      .rejects.toThrow('cancelled');
  });
});
