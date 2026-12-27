import { describe, expect, it } from 'vitest';
import { EditorController } from '../editor/controller';
import {
  audioExtractionArgs,
  audioExtractionFitsSource,
  clipAudioExtractionWindow,
  planAudioExtractionWindow,
} from './audio-extraction';

describe('clip audio extraction window (#562)', () => {
  const clip = { startFrame: 900, durationFrames: 30, inPoint: 30, outPoint: 90, speed: 2 };
  it('uses the project clock and exact retimed duration without timeline delay', () => {
    const request = clipAudioExtractionWindow(clip, 30);
    expect(request).toEqual({ startSec: 1, endSec: 3, retime: { timelineFrames: 30, fps: 30, speed: 2 } });
    const plan = planAudioExtractionWindow(request)!;
    expect(plan.retime).toEqual({ durationSec: 1, tempo: 2, fps: 30 });
    const args = audioExtractionArgs('source path.mkv', 'out path.m4a', plan);
    expect(args).not.toContain('-ss');
    expect(args).not.toContain('-to');
    expect(args[args.indexOf('-af') + 1]).toBe(
      'atrim=start=1.000000000:end=3.000000000,asetpts=PTS-STARTPTS,apad=pad_dur=0.25,atempo=2.000000000,apad=whole_dur=1.000000000,atrim=duration=1.000000000',
    );
  });

  it('takes the actual one-step speed edit from both linked clip members without mutating the project', () => {
    const controller = new EditorController();
    controller.addMedia({
      id: 'av', path: '/synthetic/av.mkv', filename: 'av.mkv', type: 'video',
      duration: 120, audioCodec: 'pcm_s16le', fileSize: 1, addedAt: new Date().toISOString(),
    });
    const videoId = controller.addClip({ assetId: 'av', trackId: 'v1', startFrame: 90, durationFrames: 30 });
    expect(controller.getClips()).toHaveLength(2);
    expect(controller.setClipSpeed(videoId, 2)).toBe(true);
    const before = controller.serialize();
    for (const member of controller.getClips()) {
      expect(clipAudioExtractionWindow(member, 30)).toEqual({
        startSec: 0, endSec: 2, retime: { timelineFrames: 30, fps: 30, speed: 2 },
      });
    }
    expect(controller.serialize()).toBe(before);
    expect(controller.undo()).toBe(true);
    for (const member of controller.getClips()) {
      expect(clipAudioExtractionWindow(member, 30)).toEqual({ startSec: 0, endSec: 1 });
    }
  });

  it('honors quantized frame windows and legacy source-span fallback', () => {
    const short = clipAudioExtractionWindow({ ...clip, durationFrames: 5, outPoint: 31, speed: 0.25 }, 30);
    expect(planAudioExtractionWindow(short)!.retime).toEqual({ durationSec: 5 / 30, tempo: 0.2, fps: 30 });
    expect(audioExtractionArgs('x', 'y', planAudioExtractionWindow(short)).join(' ')).toContain(
      'atempo=0.500000000,atempo=0.500000000,atempo=0.800000000',
    );
    const fallback = clipAudioExtractionWindow({ ...clip, durationFrames: 1, outPoint: 30, speed: 0.25 }, 30);
    expect(planAudioExtractionWindow(fallback)!.retime).toEqual({ durationSec: 1 / 30, tempo: 0.25, fps: 30 });
  });

  it('keeps library and nonretimed window args identical', () => {
    const request = clipAudioExtractionWindow({ ...clip, outPoint: 60, speed: undefined }, 30);
    expect(request).toEqual({ startSec: 1, endSec: 2 });
    const suffix = ['-vn', '-c:a', 'aac', '-b:a', '192k', 'y'];
    expect(audioExtractionArgs('x', 'y', planAudioExtractionWindow(undefined))).toEqual(['-y', '-i', 'x', ...suffix]);
    expect(audioExtractionArgs('x', 'y', planAudioExtractionWindow(request))).toEqual(
      ['-y', '-i', 'x', '-ss', '1.0000', '-to', '2.0000', ...suffix],
    );
  });

  it('rejects malformed retimes and unbounded requested ratios', () => {
    const valid = clipAudioExtractionWindow(clip, 30);
    for (const bad of [
      null, [], { timelineFrames: 1.25, fps: 30, speed: 2 },
      { timelineFrames: 30, fps: Infinity, speed: 2 },
      { timelineFrames: 30, fps: 0.00001, speed: 2 },
      { timelineFrames: 30, fps: 30, speed: 0.01 },
      { timelineFrames: 30, fps: 30, speed: 4.1 },
      { timelineFrames: 300, fps: 30, speed: 2 },
    ]) expect(() => planAudioExtractionWindow({ ...valid, retime: bad })).toThrow(/retime/i);
    expect(() => planAudioExtractionWindow({ ...valid, endSec: 8 })).toThrow(/retime/i);
    const plan = planAudioExtractionWindow(valid);
    expect(audioExtractionFitsSource(plan, 3)).toBe(true);
    expect(audioExtractionFitsSource(plan, 2.99)).toBe(true);
    expect(audioExtractionFitsSource(plan, 2.9)).toBe(false);
    expect(audioExtractionFitsSource(plan, NaN)).toBe(false);
    expect(audioExtractionFitsSource(planAudioExtractionWindow({ startSec: 1, endSec: 3 }), 2)).toBe(true);
  });
});
