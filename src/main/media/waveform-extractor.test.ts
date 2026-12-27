import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WaveformPeakAccumulator } from './waveform-extractor';
import { registerAudioHandlers } from './audio-envelope';

type Handler = (event: unknown, ...args: unknown[]) => Promise<{
  success: boolean; peaks?: number[]; ranges?: Array<{ startSec: number; endSec: number }>; error?: string;
}>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
}));
vi.mock('./silence-settings', () => ({ loadSilenceSettings: () => undefined, saveSilenceSettings: () => undefined }));

function pcmFloats(samples: number[]): Buffer {
  const bytes = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => bytes.writeFloatLE(sample, index * 4));
  return bytes;
}

describe('streaming waveform peak accumulator', () => {
  it('keeps absolute sample peaks across unaligned chunks and maps the upstream -50 dB floor to bar height', () => {
    const bytes = pcmFloats([0, -1, 0.1, 0, 0.01, 0.001, -2, NaN, Infinity, 0]);
    const accumulator = new WaveformPeakAccumulator();
    for (let i = 0; i < bytes.length; i += 3) accumulator.append(bytes.subarray(i, i + 3));
    const peaks = accumulator.finish(5);
    expect(peaks).toHaveLength(5);
    expect(peaks[0]).toBe(1);
    expect(peaks[1]).toBeCloseTo(0.6, 5);
    expect(peaks[2]).toBeCloseTo(0.2, 5);
    expect(peaks[3]).toBe(1);
    expect(peaks[4]).toBe(0);
  });

  it('preserves peaks and the partial final span across repeated bounded compaction', () => {
    const total = 480_005;
    const bytes = Buffer.alloc(total * 4);
    bytes.writeFloatLE(-1, 0);
    bytes.writeFloatLE(0.01, 239_999 * 4);
    bytes.writeFloatLE(-0.75, 240_000 * 4);
    bytes.writeFloatLE(0.1, (total - 1) * 4);
    const accumulator = new WaveformPeakAccumulator();
    for (let offset = 0; offset < bytes.length; offset += 65_537) {
      accumulator.append(bytes.subarray(offset, offset + 65_537));
    }
    const peaks = accumulator.finish(3);
    expect(peaks[0]).toBe(1);
    expect(peaks[1]).toBeCloseTo(1 + 20 * Math.log10(0.75) / 50, 5);
    expect(peaks[2]).toBeCloseTo(0.6, 5);
  });

  it('uses the true decoded length when the final compaction group is partial', () => {
    const bytes = Buffer.alloc(240_001 * 4);
    // After compaction, [133332, 133334) straddles the real boundary
    // at 5 * 240001 / 9. Rounding the source to 240002 would put this
    // maximum in only the earlier bar.
    bytes.writeFloatLE(-1, 133_332 * 4);
    const accumulator = new WaveformPeakAccumulator();
    accumulator.append(bytes);
    expect(accumulator.finish(9)).toEqual([0, 0, 0, 0, 1, 1, 0, 0, 0]);
  });

  it('returns exact bar counts for short or empty inputs and rejects incomplete PCM', () => {
    const empty = new WaveformPeakAccumulator();
    expect(empty.finish(8)).toEqual(new Array(8).fill(0));
    const short = new WaveformPeakAccumulator();
    short.append(pcmFloats([0, -1]));
    expect(short.finish(8)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    short.append(Buffer.from([0, 0, 0]));
    expect(() => short.finish(8)).toThrow('Incomplete waveform PCM sample.');
    expect(() => empty.finish(513)).toThrow('Invalid waveform bucket count.');
  });
});

/** Deterministic local PCM WAV containing only zeroes and isolated samples. */
function impulseWav(rate: number, impulses: Array<[number, number]>): Buffer {
  const dataBytes = rate * 2; // exactly one second of mono signed-16-bit PCM
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (const [index, sample] of impulses) wav.writeInt16LE(sample, 44 + index * 2);
  return wav;
}

describe('waveform IPC with actual synthetic PCM decode', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-waveform-'));
    registerAudioHandlers();
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('retains single-sample transients at their source positions and below-floor silence', async () => {
    const file = path.join(dir, 'native-rate impulses.wav');
    await fs.writeFile(file, impulseWav(48_000, [
      [6_001, -32_768], [12_003, 32], [30_009, -3_277], [47_999, 16_384],
    ]));
    const result = await handlers.get('audio:waveform')!({}, file, 8);
    expect(result.success).toBe(true);
    const peaks = result.peaks!;
    expect(peaks).toHaveLength(8);
    expect(peaks[1]).toBeCloseTo(1, 5);
    expect(peaks[5]).toBeCloseTo(0.6, 3);
    expect(peaks[7]).toBeCloseTo(1 + 20 * Math.log10(0.5) / 50, 5);
    for (const index of [0, 2, 3, 4, 6]) expect(peaks[index]).toBe(0);
  }, 60_000);

  it('keeps a visible transient while unchanged RMS silence detection treats the low-energy hop as quiet', async () => {
    const file = path.join(dir, 'low-energy impulse.wav');
    await fs.writeFile(file, impulseWav(16_000, [[9_000, -3_277]]));
    const waveform = await handlers.get('audio:waveform')!({}, file, 8);
    const silence = await handlers.get('audio:detect-silence')!({}, file);
    expect(silence).toEqual({ success: true, ranges: [{ startSec: 0, endSec: 1 }] });
    expect(waveform.success).toBe(true);
    expect(waveform.peaks![4]).toBeCloseTo(0.6, 3);
  }, 60_000);
});
