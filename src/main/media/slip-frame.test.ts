import { describe, expect, it } from 'vitest';
import { spawnSync, execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { FrameDecoder } from './frame-decoder';
import { slipPreviewSeekSeconds } from '../../shared/media/slip-preview';
import {
  decodeSlipFrameArgs, MAX_SLIP_FRAME_SIDE, MAX_SLIP_PAM_BYTES, parseSlipPam,
} from './slip-frame';

function pam(width: number, height: number, payloadSize = width * height * 4): Buffer {
  return Buffer.concat([
    Buffer.from(`P7\nWIDTH ${width}\nHEIGHT ${height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),
    Buffer.alloc(payloadSize),
  ]);
}

describe('bounded PAM source frame', () => {
  it('accepts exact RGBA geometry and returns a view, not a pixel copy', () => {
    for (const [width, height] of [[3, 2], [480, 1], [1, 480], [480, 480]]) {
      const bytes = pam(width, height);
      const result = parseSlipPam(bytes)!;
      expect([result.width, result.height, result.data.length]).toEqual([width, height, width * height * 4]);
      expect(result.data.buffer).toBe(bytes.buffer);
      expect(result.data.byteOffset).toBe(bytes.byteOffset + bytes.length - result.data.length);
    }
  });
  it('rejects excess headers, geometry, encoding, short/extra pixels and non-ASCII disguises', () => {
    const correct = pam(3, 2);
    const changed = (old: string, replacement: string) =>
      Buffer.from(correct.toString('latin1').replace(old, replacement), 'latin1');
    const malformed = [
      pam(481, 2, 24), pam(2, 481, 24), pam(0, 1), pam(1, 0), pam(3, 2, 23), pam(3, 2, 25),
      changed('P7', 'P6'), changed('WIDTH 3', 'WIDTH 03'), changed('WIDTH 3', 'WIDTH 3.0'),
      changed('WIDTH 3', 'WIDTH 3\nWIDTH 3'), changed('HEIGHT 2', 'HEIGHT 99999999'),
      changed('DEPTH 4', 'DEPTH 3'), changed('MAXVAL 255', 'MAXVAL 65535'),
      changed('RGB_ALPHA', 'RGB'), changed('ENDHDR\n', 'ENDHDR'),
      changed('P7\n', 'P7\n' + ' '.repeat(256)), changed('P7', '\xD07'),
      Buffer.alloc(MAX_SLIP_PAM_BYTES + 1),
    ];
    for (const data of malformed) expect(parseSlipPam(data)).toBeNull();
  });
  it('requests one bounded raw RGBA PAM frame and only the supported input protocols/containers', () => {
    const args = decodeSlipFrameArgs('C:/test/video.mp4', 2.5);
    expect(args.slice(args.indexOf('-ss') + 1, args.indexOf('-i'))).toEqual([
      '2.5000', '-protocol_whitelist', 'file,pipe',
      '-format_whitelist', 'mov,matroska,webm,avi,asf',
    ]);
    expect(args.slice(args.indexOf('-i') + 1, args.indexOf('-vf'))).toEqual([
      'C:/test/video.mp4', '-map', '0:v:0', '-frames:v', '1', '-an',
    ]);
    expect(args.slice(-7)).toEqual(['-f', 'image2pipe', '-c:v', 'pam', '-pix_fmt', 'rgba', 'pipe:1']);
    expect(args[args.indexOf('-vf') + 1]).toContain("if(gte(dar,1),480");
  });
});

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true }).status === 0;
function ffmpeg(args: string[], input?: Buffer): Buffer {
  return execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args], {
    input, timeout: 15_000, maxBuffer: MAX_SLIP_PAM_BYTES * 2, windowsHide: true,
  });
}
function centerRed(data: Buffer, width: number, height: number): boolean {
  const pixel = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
  return data[pixel] > 200 && data[pixel + 1] < 30 && data[pixel + 2] < 30 && data[pixel + 3] === 255;
}

describe('real silent FFmpeg source frames (no media files)', () => {
  it.skipIf(!ffmpegAvailable)('decodes landscape, portrait, SAR and extreme aspect directly into bounded RGBA', () => {
    for (const [source, width, height] of [
      ['color=c=red:s=320x180:r=30:d=0.04', 480, 270],
      ['color=c=red:s=180x320:r=30:d=0.04', 270, 480],
      ['color=c=red:s=720x576:r=30:d=0.04,setsar=16/15', 480, 360],
      ['color=c=red:s=720x576:r=30:d=0.04,setsar=64/45', 480, 270],
      ['color=c=red:s=1280x2:r=30:d=0.04', 480, 1],
    ] as const) {
      const fixture = ffmpeg(['-f', 'lavfi', '-i', source, '-an', '-c:v', 'ffv1', '-f', 'matroska', 'pipe:1']);
      // pipe:0 is a synthetic fixture only; production accepts local assets
      // through its session resolver and never accepts this as an input path.
      const frame = parseSlipPam(ffmpeg(decodeSlipFrameArgs('pipe:0', 0), fixture))!;
      expect([frame.width, frame.height, frame.data.length]).toEqual([width, height, width * height * 4]);
      expect(Math.max(frame.width, frame.height)).toBeLessThanOrEqual(MAX_SLIP_FRAME_SIDE);
      expect(centerRed(frame.data, frame.width, frame.height)).toBe(true);
    }
  }, 30_000);
});

const rotationAvailable = ffmpegAvailable && spawnSync('ffmpeg', ['-hide_banner', '-h', 'full'], {
  timeout: 5000, encoding: 'utf8', maxBuffer: 4_000_000, windowsHide: true,
}).stdout?.includes('-display_rotation');
it.skipIf(!rotationAvailable)('honors the source display matrix without relying on asset dimensions', () => {
  const fixture = ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=0.04',
    '-an', '-c:v', 'mpeg4', '-movflags', 'empty_moov+frag_keyframe', '-f', 'mp4', 'pipe:1']);
  const rotated = ffmpeg(['-display_rotation:v:0', '90', '-i', 'pipe:0',
    '-an', '-c', 'copy', '-movflags', 'empty_moov+frag_keyframe', '-f', 'mp4', 'pipe:1'], fixture);
  const frame = parseSlipPam(ffmpeg(decodeSlipFrameArgs('pipe:0', 0), rotated))!;
  expect([frame.width, frame.height, frame.data.length]).toEqual([270, 480, 270 * 480 * 4]);
  expect(centerRed(frame.data, frame.width, frame.height)).toBe(true);
}, 30_000);

it.skipIf(!ffmpegAvailable)('seeks the actual decoder to distinct 60 fps source colors in project-frame time', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-slip-source-'));
  try {
    const file = path.join(dir, 'silent-colors.mp4');
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=red:s=64x32:r=60:d=1',
      '-f', 'lavfi', '-i', 'color=c=blue:s=64x32:r=60:d=1',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]',
      '-an', '-c:v', 'mpeg4', '-g', '12', '-pix_fmt', 'yuv420p', file,
    ]);
    const decoder = new FrameDecoder({ cacheSize: 0, concurrency: 2 });
    const frames = await Promise.all([20, 40].map(frame => decoder.getFrame({
      assetPath: file, width: 480, height: 480, fit: 'contain',
      sourceSeconds: slipPreviewSeekSeconds(frame, { duration: 60, fps: 60 }, 30)!,
    })));
    const [red, blue] = frames;
    expect([red?.width, red?.height, blue?.width, blue?.height]).toEqual([480, 240, 480, 240]);
    expect(centerRed(red!.data, red!.width, red!.height)).toBe(true);
    const pixel = (120 * 480 + 240) * 4;
    expect(blue!.data[pixel]).toBeLessThan(30);
    expect(blue!.data[pixel + 1]).toBeLessThan(30);
    expect(blue!.data[pixel + 2]).toBeGreaterThan(200);
    expect(decoder.getCacheSize()).toBe(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 30_000);
