import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createEmptyProject, type Clip } from '../../shared/types/project';
import { computeAudioPlan } from '../../shared/audio/audio-playback';
import { buildFfmpegArgs } from './export-args';

describe('preview and audio export fade agreement', () => {
  it.each([
    { duration: 60, fadeIn: 15, fadeOut: 15, frames: [0, 5, 15, 30, 45, 50, 59] },
    { duration: 30, fadeIn: 24, fadeOut: 24, frames: [0, 6, 15, 21, 29] },
  ])('matches actual serial FFmpeg audio fades ($duration frames, $fadeIn/$fadeOut)', ({ duration, fadeIn, fadeOut, frames }) => {
    const project = createEmptyProject();
    project.settings.fps = 30;
    project.media = [{ id: 'a', path: 'synthetic-input', filename: 'synthetic.wav', type: 'audio', duration: 300,
      fps: 30, fileSize: 1, addedAt: '2026-12-27T00:00:00Z', sampleRate: 48000, channels: 1 }];
    // Zero placement isolates fade math from the independently reviewed
    // #238 export delay-order correction. Trim is still one source second.
    const clip: Clip = {
      id: 'c', assetId: 'a', trackId: 'a1', type: 'audio', startFrame: 0, durationFrames: duration,
      inPoint: 30, outPoint: 30 + duration, x: 0, y: 0, width: 1, height: 1, rotation: 0,
      scaleX: 1, scaleY: 1, anchorX: 0, anchorY: 0, opacity: 1, volume: 0.8, muted: false,
      fadeInFrames: fadeIn, fadeOutFrames: fadeOut,
    };
    project.timeline.clips = [clip];
    const args = buildFfmpegArgs(project, { outputPath: 'unused.m4a', format: 'audio', quality: 'normal' },
      160, 90, 30, duration);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    const map = args[args.indexOf('-map') + 1]!;
    // Nonmusical synthetic DC signal, exactly 0.25, via stdin; use PCM
    // output to measure the actual built filter chain without AAC loss.
    const input = Buffer.alloc(48_000 * 4 * 2);
    for (let offset = 0; offset < input.length; offset += 2) input.writeInt16LE(8_192, offset);
    const rendered = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '1',
      '-i', 'pipe:0', '-filter_complex', graph, '-map', map, '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'],
    { input, maxBuffer: 8_000_000, timeout: 30_000, windowsHide: true });
    expect(rendered.error).toBeUndefined();
    expect(rendered.status, String(rendered.stderr)).toBe(0);
    for (const playhead of frames) {
      const [item] = computeAudioPlan({ clips: [clip], tracks: project.timeline.tracks, assets: project.media,
        playbackRate: 1, playhead, fps: 30 });
      const actualGain = rendered.stdout.readFloatLE(playhead * 1_600 * 4) / 0.25;
      expect(item.volume, `timeline frame ${playhead}`).toBeCloseTo(actualGain, 4);
    }
  }, 45_000);
});
