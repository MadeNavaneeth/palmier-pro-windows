/**
 * Source-window audio extraction (#562).
 *
 * Save as audio is a source operation: bake the visible source trim and
 * constant speed, not clip fades, gain, track delay or the timeline mix.
 * Library extraction and unit-speed clip extraction keep their legacy argv.
 */
import { clipTrimSeconds, effectiveSpeed, type ClipSourceWindow } from './source-time';
import { MAX_FRAME } from '../utils/safe-number';

export interface AudioExtractionWindow {
  startSec: number;
  endSec: number;
  retime?: { timelineFrames: number; fps: number; speed: number };
}

interface RetimePlan {
  durationSec: number;
  tempo: number;
  fps: number;
}

export interface PlannedAudioExtractionWindow {
  startSec: number;
  endSec: number;
  retime?: RetimePlan;
}

export function clipAudioExtractionWindow(clip: ClipSourceWindow, fps: number): AudioExtractionWindow {
  const trim = clipTrimSeconds(clip, fps);
  const speed = effectiveSpeed(clip.speed);
  return {
    startSec: trim.start,
    endSec: trim.end,
    ...(speed === 1 ? {} : { retime: { timelineFrames: clip.durationFrames, fps, speed } }),
  };
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Validate the untrusted window at main's boundary, before process work. */
export function planAudioExtractionWindow(value: unknown): PlannedAudioExtractionWindow | undefined {
  if (value === undefined || value === null) return undefined;
  if (!record(value)) throw new Error('Invalid extraction window');
  const { startSec, endSec, retime } = value;
  if (!finite(startSec) || !finite(endSec) || startSec < 0 || endSec <= startSec) {
    throw new Error('Invalid extraction window');
  }
  if (retime === undefined) return { startSec, endSec };
  const invalid = () => new Error('Invalid audio extraction retime');
  if (!record(retime)) throw invalid();
  const { timelineFrames, fps, speed } = retime;
  if (!finite(timelineFrames) || !Number.isInteger(timelineFrames)
    || timelineFrames < 1 || timelineFrames > MAX_FRAME
    || !finite(fps) || fps < 1 || fps > 1000
    || !finite(speed) || speed < 0.25 || speed > 4 || speed === 1) throw invalid();

  // setClipSpeed and trim/ripple quantize outPoint to a project frame.
  // An older absent/inverted outPoint uses clipTrimSeconds' unrounded
  // fallback. Accept only these two bounded representations; a stale or
  // hostile arbitrary source/duration ratio is not a new speed request.
  const startFrame = startSec * fps;
  const endFrame = endSec * fps;
  if (!finite(startFrame) || !finite(endFrame) || startFrame > MAX_FRAME || endFrame > MAX_FRAME + 0.00001) {
    throw invalid();
  }
  const measured = endFrame - startFrame;
  const expected = timelineFrames * speed;
  const rounded = Math.round(expected);
  const epsilon = Math.max(1, endFrame, expected) * Number.EPSILON * 16;
  const sourceFrames = rounded > 0 && Math.abs(measured - rounded) <= epsilon
    ? rounded
    : Math.abs(measured - expected) <= epsilon ? expected : null;
  if (sourceFrames === null) throw invalid();

  // Scale the actual consumed frame window to the exact timeline duration,
  // not just the nominal speed. Rounding a one-frame source over five
  // timeline frames at 0.25x gives 0.2 here, the smallest quantized ratio.
  const tempo = sourceFrames / timelineFrames;
  if (tempo < 0.2 || tempo > 4) throw invalid();
  return { startSec, endSec, retime: { durationSec: timelineFrames / fps, tempo, fps } };
}

/**
 * Retimed padding is permitted only for an actual probed source range, never
 * for an arbitrary duration requested by IPC. Project import rounds media
 * duration to the nearest frame, so allow that one half-frame tolerance.
 * Legacy extraction intentionally keeps its original probe behavior.
 */
export function audioExtractionFitsSource(
  window: PlannedAudioExtractionWindow | undefined,
  sourceDurationSec: number,
): boolean {
  if (!window?.retime) return true;
  return finite(sourceDurationSec) && sourceDurationSec > 0
    && window.startSec < sourceDurationSec
    && window.endSec <= sourceDurationSec + 0.5 / window.retime.fps + 0.000001;
}

const seconds = (value: number): string => value.toFixed(9);

/** Keep atempo stages within 0.5–2, including quantized very-short clips. */
function tempoStages(tempo: number): string[] {
  const stages: string[] = [];
  while (tempo < 0.5) {
    stages.push('atempo=0.500000000');
    tempo /= 0.5;
  }
  while (tempo > 2) {
    stages.push('atempo=2.000000000');
    tempo /= 2;
  }
  if (tempo !== 1) stages.push(`atempo=${seconds(tempo)}`);
  return stages;
}

/** Literal argv, never a shell expression. The plan has already been narrowed. */
export function audioExtractionArgs(
  sourcePath: string,
  outputPath: string,
  window: PlannedAudioExtractionWindow | undefined,
): string[] {
  const args = ['-y', '-i', sourcePath];
  if (window?.retime) {
    const { durationSec, tempo } = window.retime;
    const duration = seconds(durationSec);
    const stages = tempoStages(tempo);
    // Trim before tempo: output-side -ss/-to after retiming would address
    // the wrong clock. The bounded lookahead tail prevents atempo dropping
    // all samples of a very short nonempty source span. Its output is then
    // padded/trimmed to the requested timeline length (before AAC padding).
    const filters = [
      `atrim=start=${seconds(window.startSec)}:end=${seconds(window.endSec)}`,
      'asetpts=PTS-STARTPTS',
      ...(stages.length ? ['apad=pad_dur=0.25', ...stages] : []),
      `apad=whole_dur=${duration}`,
      `atrim=duration=${duration}`,
    ];
    args.push('-af', filters.join(','));
  } else if (window) {
    // Same output-side seek and spelling as the original unit-speed path.
    args.push('-ss', window.startSec.toFixed(4), '-to', window.endSec.toFixed(4));
  }
  args.push('-vn', '-c:a', 'aac', '-b:a', '192k', outputPath);
  return args;
}
