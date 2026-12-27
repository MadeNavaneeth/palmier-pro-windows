/**
 * Timeline waveform extraction. Match the public upstream peak/noise-floor
 * behavior without changing the RMS envelope used for silence detection.
 */
import { spawn } from 'child_process';

// The IPC returns at most 512 bars. Keep a finer, bounded intermediate grid
// and merge adjacent complete buckets by maximum when it fills. Streaming
// native-rate PCM avoids a duration probe, a second decode, and resampling
// away transients. The last partial bucket retains its real sample span.
const MAX_PEAK_GROUPS = 240_000;
const NOISE_FLOOR_DB = -50;
const DECODE_TIMEOUT_MS = 120_000;

function peakHeight(magnitude: number): number {
  if (!(magnitude > 0)) return 0;
  // Upstream stores quietness (1 at the floor, 0 at full-scale); a Windows
  // timeline bar is height, so use its complement.
  return Math.min(1, Math.max(0, 1 - (20 * Math.log10(magnitude)) / NOISE_FLOOR_DB));
}

/** Consume mono little-endian Float32 PCM split at arbitrary pipe boundaries. */
export class WaveformPeakAccumulator {
  private readonly groups = new Float32Array(MAX_PEAK_GROUPS);
  private groupCount = 0;
  private groupSamples = 1;
  private partialCount = 0;
  private partialPeak = 0;
  private sampleCount = 0;
  private carry = Buffer.alloc(0);

  append(chunk: Buffer): void {
    const bytes = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    const usable = bytes.length - (bytes.length % 4);
    for (let offset = 0; offset < usable; offset += 4) {
      const magnitude = Math.abs(bytes.readFloatLE(offset));
      if (Number.isFinite(magnitude) && magnitude > this.partialPeak) {
        this.partialPeak = magnitude;
      }
      this.sampleCount += 1;
      this.partialCount += 1;
      if (this.partialCount === this.groupSamples) {
        this.groups[this.groupCount++] = this.partialPeak;
        this.partialCount = 0;
        this.partialPeak = 0;
        if (this.groupCount === this.groups.length) {
          // The capacity is even; every merged group still spans exactly
          // twice the previous number of samples and preserves its maximum.
          for (let i = 0; i < this.groupCount / 2; i += 1) {
            this.groups[i] = Math.max(this.groups[i * 2], this.groups[i * 2 + 1]);
          }
          this.groupCount /= 2;
          this.groupSamples *= 2;
        }
      }
    }
    // Retain only the incomplete sample, not its entire stdout buffer.
    this.carry = Buffer.from(bytes.subarray(usable));
  }

  finish(buckets: number): number[] {
    if (!Number.isSafeInteger(buckets) || buckets < 1 || buckets > 512) {
      throw new Error('Invalid waveform bucket count.');
    }
    if (this.carry.length !== 0) throw new Error('Incomplete waveform PCM sample.');
    if (this.sampleCount === 0) return new Array<number>(buckets).fill(0);

    const groupCount = this.groupCount + (this.partialCount > 0 ? 1 : 0);
    const denominator = buckets * this.groupSamples;
    const peaks: number[] = [];
    for (let bar = 0; bar < buckets; bar += 1) {
      // Include any positively overlapping source group. Once compacted, its
      // peak cannot be localized more precisely. Use the actual decoded
      // sample count, not a rounded envelope length or metadata duration.
      const first = Math.floor((bar * this.sampleCount) / denominator);
      const last = Math.min(groupCount, Math.ceil(((bar + 1) * this.sampleCount) / denominator));
      let peak = 0;
      for (let i = first; i < last; i += 1) {
        peak = Math.max(peak, i === this.groupCount ? this.partialPeak : this.groups[i]);
      }
      peaks.push(peakHeight(peak));
    }
    return peaks;
  }
}

/** Decode the first audio track at its native sample rate, as upstream does. */
export function extractWaveformPeaks(filePath: string, buckets: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const accumulator = new WaveformPeakAccumulator();
    const proc = spawn('ffmpeg', [
      '-nostdin', '-v', 'error', '-i', filePath, '-map', '0:a:0',
      '-ac', '1', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let closed = false;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      if (closed || failure) return;
      // Keep the promise pending until the child and its stdio have closed.
      // A kill request (or an error event) does not prove the process is gone.
      failure = error;
      if (proc.pid !== undefined) {
        try { proc.kill('SIGKILL'); } catch { /* wait for the actual close */ }
      }
    };
    const timer = setTimeout(() => stop(new Error('Waveform extraction timed out')), DECODE_TIMEOUT_MS);

    proc.stdout.on('data', (chunk: Buffer) => {
      if (closed || failure) return;
      try {
        accumulator.append(chunk);
      } catch (error: unknown) {
        stop(error instanceof Error ? error : new Error(String(error)));
      }
    });
    proc.stdout.on('error', stop);
    // Node also emits close after a spawn error. Keep listening for errors:
    // a failed kill can emit another error before close.
    proc.on('error', stop);
    proc.once('close', (code) => {
      closed = true;
      clearTimeout(timer);
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0) {
        reject(new Error(`FFmpeg waveform extraction failed (code ${code})`));
        return;
      }
      try {
        resolve(accumulator.finish(buckets));
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}
