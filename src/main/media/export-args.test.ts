/**
 * Regression coverage for the export argument builder (upstream PR #546):
 * each unique source path becomes exactly one FFmpeg input, shared by every
 * clip referencing it, with filter-graph and audio-map indices remapped to
 * the consolidated inputs. Previously N clips from one source spawned N full
 * decodes.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { createEmptyProject } from '../../shared/types/project';
import { motionExpression } from '../../shared/media/motion';
import { volumeFilterExpression } from '../../shared/audio/volume-keyframes';
import {
  clipTrimSeconds,
  effectiveSpeed,
  projectFramesToSeconds,
} from '../../shared/media/source-time';
import type { Clip, Project } from '../../shared/types/project';
import { BLEND_MODES, FFMPEG_BLEND_MODES, type BlendMode } from '../../shared/types/blend-mode';
import { buildFfmpegArgs, videoCodecArgs } from './export-args';
import { titleTextAnimationExportSegments } from '../../shared/editor/title';

const execFileAsync = promisify(execFile);

// Real encodes are subprocess-bound; keep their timeout explicit so a loaded
// parallel run does not inherit the 5 s default used by fast unit tests.
const REAL_PROCESS_TIMEOUT_MS = 30_000;

function projectWithMedia(
  media: Array<{ id: string; path: string; type: 'video' | 'audio' | 'image'; duration: number; audioCodec?: string; width?: number; height?: number }>,
  clips: Partial<Clip>[],
): Project {
  const project = createEmptyProject();
  project.media = media.map((asset, index) => ({
    id: asset.id,
    path: asset.path,
    filename: `f${index}`,
    type: asset.type,
    duration: asset.duration,
    ...(asset.audioCodec ? { audioCodec: asset.audioCodec } : {}),
    ...(asset.width ? { width: asset.width } : {}),
    ...(asset.height ? { height: asset.height } : {}),
    fileSize: 1,
    addedAt: new Date().toISOString(),
  }));
  const base: Clip = {
    id: 'clip',
    assetId: 'a',
    type: 'video',
    trackId: 'v1',
    startFrame: 0,
    durationFrames: 100,
    inPoint: 0,
    outPoint: 100,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
  };
  project.timeline.clips = clips.map((overrides, index) => ({
    ...base,
    id: `clip-${index}`,
    ...overrides,
  }));
  return project;
}

describe('videoCodecArgs (R2 hardware encoders)', () => {
  it('software x264 keeps the CRF quality tiers', () => {
    expect(videoCodecArgs('mp4', 'normal', 'x264')).toEqual([
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
    ]);
  });

  it('maps hardware encoders to their own rate-control flags', () => {
    expect(videoCodecArgs('mp4', 'high', 'nvenc')).toContain('h264_nvenc');
    expect(videoCodecArgs('mp4', 'draft', 'qsv')).toContain('h264_qsv');
    expect(videoCodecArgs('mp4', 'normal', 'amf')).toContain('h264_amf');
  });

  it('ignores hardware for MOV/WebM and audio formats', () => {
    expect(videoCodecArgs('mov', 'high', 'nvenc')).toContain('prores_ks');
    expect(videoCodecArgs('webm', 'high', 'nvenc')).toContain('libvpx-vp9');
    expect(videoCodecArgs('audio', 'high', 'nvenc')).toEqual([]);
  });

  it('threads hw through buildFfmpegArgs into the video codec args', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v' }],
    );
    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal', hw: 'nvenc' },
      1920, 1080, 30, 100,
    );
    expect(args).toContain('h264_nvenc');
  });

  // ─── Color grading (R4) ──────────────────────────────────────────────────

  it('emits eq filter for color-graded clips and omits it for ungraded ones', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [
        {
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 100,
          brightness: -0.15, contrast: 1.3, saturation: 0.6, hueRotation: 45,
        },
      ],
    );
    const graded = build(project).find((arg) => arg.includes('trim='))!;
    // eq carries only eq options; hue rotation and invert ride their own
    // filters, because FFmpeg rejects unknown eq options outright.
    expect(graded).toContain('eq=brightness=-0.150000:contrast=1.300000:saturation=0.600000,hue=h=45.0');

    const plain = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v' }],
    );
    const plainArgs = build(plain).find((arg) => arg.includes('trim='))!;
    expect(plainArgs).not.toContain('eq=');
  });

  it('emits tone-curve filters for curved clips and omits them for identity ones', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [
        {
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 100,
          contrast: 1.2,
          curves: {
            master: [{ x: 0, y: 0.06 }, { x: 1, y: 0.95 }],
            red: [],
            green: [],
            blue: [{ x: 0, y: 0.1 }, { x: 1, y: 0.9 }],
          },
        },
      ],
    );
    const graded = build(project).find((arg) => arg.includes('trim='))!;
    // Master geq first (it needs all three channels), then the channel LUT,
    // both after eq and before any hue/negate segment.
    expect(graded).toContain("eq=contrast=1.200000,geq=r='");
    expect(graded).toContain(",lutrgb=b='255*(");
    expect(graded).toContain(":a='alpha(X,Y)'");

    const identity = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v',
        curves: { master: [{ x: 0, y: 0 }, { x: 1, y: 1 }], red: [], green: [], blue: [] },
      }],
    );
    const identityArgs = build(identity).find((arg) => arg.includes('trim='))!;
    expect(identityArgs).not.toContain('lutrgb=');
    expect(identityArgs).not.toContain('geq=');
  });

  // ─── Title drawtext (R3) ──────────────────────────────────────────────────

  it('emits escaped, centered, time-gated drawtext for title clips', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [
        { type: 'video', assetId: 'v' },
        {
          type: 'title',
          assetId: '__title__',
          startFrame: 30,
          durationFrames: 60,
          text: "Episode: 'One' 100%\nTake two",
          titleSizeRatio: 0.1,
          titleColor: '#ffcc00',
        },
      ],
    );

    const graph = build(project).find((arg) => arg.includes('drawtext'))!;
    expect(graph).toContain("drawtext=text='Episode\\: \\'One\\' 100\\%\\nTake two'");
    expect(graph).toContain('fontsize=108'); // 0.1 × 1080
    expect(graph).toContain('fontcolor=#ffcc00');
    // Shared anchor (#509): full-canvas box centre, not canvas-relative.
    expect(graph).toContain(':x=960-text_w/2:y=540-text_h/2');
    expect(graph).toContain("between(t,1.0000,3.0000)");
    // Chain order: composed video feeds the title filter; the map takes the last.
    expect(graph).toContain('[vout]drawtext=');
    expect(graph.match(/\[vt0\]/g)).toHaveLength(1);
  });

  it('anchors drawtext at the aligned box edge, matching canvas preview (#509)', () => {
    const positioned = (titleAlign: 'left' | 'center' | 'right') => projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 30,
        durationFrames: 60,
        text: 'Placed',
        x: 240, y: 440, width: 480, height: 200,
        titleAlign,
      }],
    );
    const graphOf = (titleAlign: 'left' | 'center' | 'right') =>
      build(positioned(titleAlign)).find((arg) => arg.includes('drawtext'))!;
    // Box centre is (480, 540); left/right anchors are the box edges.
    expect(graphOf('left')).toContain(':x=240:y=540-text_h/2');
    expect(graphOf('center')).toContain(':x=480-text_w/2:y=540-text_h/2');
    expect(graphOf('right')).toContain(':x=720-text_w:y=540-text_h/2');
  });

  it('scales drawtext anchors to the output size, not project pixels (#509 review)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 30,
        durationFrames: 60,
        text: 'Scaled',
      }],
    );
    // 720p delivery of the 1080p default centred title: (640, 360), and
    // fontsize follows the output height as before (0.09 default ratio).
    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal' },
      1280, 720, 30, 300,
    );
    const graph = args.find((arg) => arg.includes('drawtext'))!;
    expect(graph).toContain(':x=640-text_w/2:y=360-text_h/2');
  });

  it('scales the animated-bake warp pivot to output pixels (#509 review)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 90,
        text: 'Scaled bake',
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 90, value: 2 }],
        motionScaleY: [{ frame: 0, value: 1 }, { frame: 90, value: 2 }],
      }],
    );
    const args = buildFfmpegArgs(
      project,
      {
        outputPath: 'out.mp4',
        format: 'mp4',
        quality: 'normal',
        bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png', bakeTextScale: 2 }],
      },
      1280, 720, 30, 300,
    );
    const graph = args.find((arg) => arg.includes('perspective='))!;
    // Default centred anchor (960, 540) project px -> (640, 360) output
    // px, plus the 16px bake margin: padded centre (656, 376).
    expect(graph).toContain("x0='(656.000000)-(");
    expect(graph).toContain("y0='(376.000000)-(");
    expect(graph).toContain('crop=1280:720:16:16');
  });

  it('emits a per-frame fontsize expression for animated text size (#539)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 30,
        durationFrames: 60,
        text: 'Growing',
        titleSizeRatio: 0.1,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 90, value: 2 }],
        motionScaleY: [{ frame: 30, value: 1 }, { frame: 90, value: 2 }],
      }],
    );

    const graph = build(project).find((arg) => arg.includes('drawtext'))!;
    // Quoted expression: 108px base scaled by the min sx/sy ratio over the
    // shared piecewise motion curves (absolute timeline frames at 30fps).
    expect(graph).toContain("fontsize='max(8,108.0000*(if(gt(min(");
    expect(graph).toContain('if(lte(t,3.000000)');
    expect(graph).not.toContain('fontsize=108:');
    expect(graph).toContain("between(t,1.0000,3.0000)");
  });

  it('keeps animated text size on the absolute clock in a ranged export (#539)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 0,
        durationFrames: 90,
        text: 'Range carried',
        titleSizeRatio: 0.1,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 90, value: 2 }],
        motionScaleY: [{ frame: 30, value: 1 }, { frame: 90, value: 2 }],
      }],
    );

    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal', range: { start: 60, end: 90 } },
      1920, 1080, 30, 30,
    );
    const graph = args.find((arg) => arg.includes('drawtext'))!;
    // Range rebases clip starts but keyframes stay absolute: the fontsize
    // expression must run on (t)+(rangeStart/fps), so output t=0 samples
    // the frame-60 factor (1.5), not the bare-t extrapolated/clamped one.
    expect(graph).toContain('lt((t)+(2.000000),1.000000)');
    expect(graph).toContain('lte((t)+(2.000000),3.000000)');
    expect(graph).not.toContain('if(lte(t,');
    expect(graph).toContain("between(t,0.0000,1.0000)");
  });

  it('warps a peak-baked animated title per frame instead of freezing it (#539 remainder)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Animated knockout',
        startFrame: 0,
        durationFrames: 30,
        text: 'Knockout',
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );

    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png', bakeTextScale: 2 }],
    }, warnings);
    expect(warnings).toEqual([]);
    const graph = args.find((arg) => arg.includes('perspective='))!;
    expect(graph).toBeDefined();
    // Constant-size warp about the clip centre (test clip: 1920x1080 box
    // at 0,0, so centre 960x540, +16px pad = 976x556 in padded coords),
    // divided by the bake's peak factor so it only ever warps down.
    expect(graph).toContain('fps=30,format=rgba,pad=1952:1112:16:16:color=black@0');
    expect(graph).toContain('(976.000000)');
    expect(graph).toContain('(556.000000)');
    // Warp ratio is clamped RENDERED sizes, rounded like drawTitle:
    // round(max(8, 97.2*factor)) over max(8, round(97.2*2)) = 194px.
    expect(graph).toContain('round(max(8,97.2000*(');
    expect(graph).toContain('/(194.0000)');
    expect(graph).toContain('sense=destination:interpolation=cubic:eval=frame');
    expect(graph).toContain('crop=1920:1080:16:16');
    expect(graph).toContain("[bk0]overlay=eof_action=pass:enable='between(t,0.0000,1.0000)'");
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(false);
  });

  it('warns and scales the static raster when a bake carries no peak scale', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Animated knockout',
        startFrame: 0,
        durationFrames: 30,
        text: 'Knockout',
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );

    const warnings: string[] = [];
    const args = build(project, { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png' }] }, warnings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Animated knockout/);
    expect(warnings[0]).toMatch(/animated text size/);
    expect(warnings[0]).toMatch(/static size/);
    // The animation is still transported (by upscaling the static
    // raster), which is exactly what the warning above names.
    expect(args.join(' ')).toContain('perspective=');
    expect(args.join(' ')).toContain('/(97.0000)');
  });

  it('clamps a baked animated title before its first keyframe, on the perspective clock', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 90,
        text: 'Late growth',
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 60, value: 1 }, { frame: 90, value: 2 }],
      }],
    );
    const graph = build(project, {
      bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png', bakeTextScale: 2 }],
    }).find((arg) => arg.includes('perspective='))!;
    // Same before-first clamp as the drawtext fontsize expression, but
    // keyed to perspective's (on-1)/fps clock instead of bare t: at
    // canvas frame 45 preview holds factor 1, never the extrapolated 0.5.
    expect(graph).toContain('if(lt((on-1)/30,2.000000),1.0000,');

    // A ranged export rebases clip starts while keyframes stay absolute,
    // so the perspective clock needs the same range-start shift t gets.
    const ranged = buildFfmpegArgs(
      project,
      {
        outputPath: 'out.mp4',
        format: 'mp4',
        quality: 'normal',
        range: { start: 60, end: 90 },
        bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png', bakeTextScale: 2 }],
      },
      1920,
      1080,
      30,
      30,
    );
    const rangedGraph = ranged.find((arg) => arg.includes('perspective='))!;
    expect(rangedGraph).toContain('if(lt(((on-1)/30)+(2.000000),2.000000),1.0000,');
    expect(rangedGraph).toContain("enable='between(t,0.0000,1.0000)'");
  });

  it('warps an inverted animated bake before the difference blend (#539 remainder)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Inverse',
        titleFillMode: 'inverted',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );
    const graph = build(project, {
      bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/inv.png', bakeTextScale: 2 }],
    }).find((arg) => arg.includes('blend='))!;
    // The warp restores a constant canvas-size frame (pad -> perspective
    // -> crop) before the blend, so the difference node is unchanged.
    expect(graph).toContain('perspective=');
    expect(graph).toContain('crop=1920:1080:16:16');
    expect(graph).toContain('blend=all_mode=difference');
    expect(graph).not.toContain('drawtext');
  });

  it('floors the baked warp ratio at the 8px rendered minimum', () => {
    // 24.4px base shrinking to factor 0.1: preview/drawtext clamp at 8px
    // and drawTitle rounds the bake size (24px), so the warp ratio must
    // floor at 8/24, not shrink glyphs to ~2px (or ~7.87px unrounded).
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Tiny',
        titleSizeRatio: 24.4 / 1080,
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 0.1 }],
      }],
    );
    const warnings: string[] = [];
    const graph = build(project, {
      bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png', bakeTextScale: 1 }],
    }, warnings).find((arg) => arg.includes('perspective='))!;
    expect(warnings).toEqual([]);
    expect(graph).toContain('round(max(8,24.4000*(');
    expect(graph).toContain('/(24.0000)');
  });

  it('warps an oversize peak bake from its padded origin', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Wide grower',
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );
    const graph = build(project, {
      bakedTitles: [{
        clipId: 'clip-0',
        path: 'C:/baked/clip-0.png',
        bakeTextScale: 2,
        bakeWidth: 3840,
        bakeHeight: 2160,
        bakePadLeft: 960,
        bakePadTop: 540,
      }],
    }).find((arg) => arg.includes('perspective='))!;
    // Source frame is the 3840x2160 bake + 16px margin; the clip centre
    // (960,540) sits at 960+960+16=1936 in it, and the crop returns the
    // export canvas at the bake origin offset.
    expect(graph).toContain('pad=3872:2192:16:16:color=black@0');
    expect(graph).toContain('(1936.000000)');
    expect(graph).toContain('crop=1920:1080:976:556');
  });

  it('applies font case to the drawtext text and emits line spacing (#330)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 0,
        durationFrames: 30,
        text: 'Mixed Case',
        titleFontCase: 'upper',
        titleLineSpacing: 12,
      }],
    );

    const graph = build(project).find((arg) => arg.includes('drawtext'))!;
    // Case is applied to the string before escaping, so both render paths
    // see identical glyphs; spacing rides drawtext's native parameter.
    expect(graph).toContain("text='MIXED CASE'");
    expect(graph).toContain('line_spacing=12');
  });

  it('composites a baked footage band instead of drawtext (#525)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-1',
        startFrame: 30,
        durationFrames: 60,
        text: 'Knockout',
        titleFillMode: 'footage',
      }],
    );
    const bakedTitles = [{ clipId: 'clip-1', path: 'C:/baked/clip-1.png' }];

    const args = build(project, { bakedTitles });
    const graph = args.find((arg) => arg.includes('overlay=eof_action=pass'))!;
    expect(graph).toContain('[bk0]');
    expect(graph).toContain("enable='between(t,1.0000,3.0000)'");
    expect(graph).not.toContain('drawtext');

    // The still streams as a loop so the node never starves mid-export.
    const inputPos = args.indexOf('C:/baked/clip-1.png');
    expect(args[inputPos - 1]).toBe('-i');
    expect(args[inputPos - 2]).toBe('1');
  });

  it('difference-blends an inverted silhouette (#525)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Inverse',
        titleFillMode: 'inverted',
      }],
    );

    const graph = build(project, {
      bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/inv.png' }],
    }).find((arg) => arg.includes('blend'))!;
    expect(graph).toContain('blend=all_mode=difference');
    expect(graph).not.toContain('drawtext');
  });

  it('degrades an advanced title to solid drawtext when no bake exists, and says so', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-1',
        startFrame: 0,
        durationFrames: 30,
        text: 'Fallback',
        label: 'Opening card',
        titleFillMode: 'footage',
      }],
    );

    const warnings: string[] = [];
    const args = build(project, undefined, warnings);
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(true);
    expect(args.some((arg) => arg.includes('overlay=eof_action=pass'))).toBe(false);
    // The degradation is reported, naming the clip and what it lost — an
    // agent export has no renderer to bake with, so this is its only signal.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Opening card/);
    expect(warnings[0]).toMatch(/fill mode/);
    expect(warnings[0]).toMatch(/plain solid text/);
  });

  it('leaves an advanced title\'s graph byte-identical, baked or degraded', () => {
    // The bake gate moved into shared/editor/title so this process and the
    // renderer read one predicate. These two argument lists are the contract
    // that move must not disturb: the gate only decides whether a warning is
    // emitted, never the filter graph.
    const advanced = {
      type: 'title' as const,
      assetId: '__title__',
      id: 'clip-0',
      startFrame: 30,
      durationFrames: 60,
      text: 'Angled',
      label: 'Angled card',
      titleFillMode: 'footage' as const,
      titleBlurRadius: 3,
      titleTiltXDeg: 6,
      titleVariationWght: 700,
    };
    const media = [{ id: 'v', path: 'C:/media/v.mp4', type: 'video' as const, duration: 900 }];

    // No bake: drawtext carries what it can, the rest is reported. (x/y are
    // the #509 anchor expressions for the full-canvas centre-aligned box.)
    const degradedWarnings: string[] = [];
    expect(build(projectWithMedia(media, [advanced]), undefined, degradedWarnings)).toEqual([
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=1920x1080:d=10:r=30',
      '-filter_complex',
      "[0:v]drawtext=text='Angled':fontsize=97:fontcolor=white:x=960-text_w/2:y=540-text_h/2"
        + ":enable='between(t,1.0000,3.0000)'[vt0]",
      '-map', '[vt0]',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-c:a', 'aac', '-b:a', '192k',
      '-t', '10.0000', 'out.mp4',
    ]);
    expect(degradedWarnings).toEqual([
      'Title clip "Angled card" rendered as plain solid text: its fill mode, blur, '
        + 'perspective tilt, variable-font axes, letter tracking, and drop shadow need a baked layer, which this export '
        + 'did not have. Export it from the delivery panel to keep the styling.',
    ]);

    // Baked: the still composites instead, and nothing is reported.
    const bakedWarnings: string[] = [];
    expect(build(
      projectWithMedia(media, [advanced]),
      { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png' }] },
      bakedWarnings,
    )).toEqual([
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=1920x1080:d=10:r=30',
      '-loop', '1', '-i', 'C:/baked/clip-0.png',
      '-filter_complex',
      "[1:v]format=rgba[bk0];[0:v][bk0]overlay=eof_action=pass"
        + ":enable='between(t,1.0000,3.0000)'[vt0]",
      '-map', '[vt0]',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-c:a', 'aac', '-b:a', '192k',
      '-t', '10.0000', 'out.mp4',
    ]);
    expect(bakedWarnings).toEqual([]);
  });

  it('routes a tracking + drop shadow title through the baked overlay, never drawtext (#330)', () => {
    // drawtext has no letter-spacing and no shadow blur, so tracking/shadow
    // bake (isAdvancedTitle); the shared drawTitle carries both.
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Spaced',
        titleTracking: 10,
        titleShadowEnabled: true,
        titleShadowColor: '#ff000080',
        titleShadowOffsetX: 4,
        titleShadowBlur: 12,
      }],
    );

    const bakedWarnings: string[] = [];
    const baked = build(project, { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/track.png' }] }, bakedWarnings);
    expect(baked.some((arg) => arg.includes('overlay=eof_action=pass'))).toBe(true);
    expect(baked.some((arg) => arg.includes('drawtext'))).toBe(false);
    expect(bakedWarnings).toEqual([]);

    // Degraded (no bake): plain drawtext, and the loss is named.
    const warnings: string[] = [];
    const degraded = build(project, undefined, warnings);
    expect(degraded.some((arg) => arg.includes('drawtext'))).toBe(true);
    expect(degraded.some((arg) => arg.includes('overlay=eof_action=pass'))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/letter tracking/);
    expect(warnings[0]).toMatch(/drop shadow/);
  });

  it('reports a text animation preset in drawtext export instead of flattening it silently', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Animated card',
        startFrame: 0,
        durationFrames: 30,
        text: 'Pop in',
        textAnimationPreset: 'popIn',
      }, {
        type: 'title',
        assetId: '__title__',
        id: 'clip-1',
        label: 'Plain card',
        startFrame: 30,
        durationFrames: 30,
        text: 'Plain',
      }],
    );
    const warnings: string[] = [];
    const args = build(project, undefined, warnings);
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Animated card/);
    expect(warnings[0]).toMatch(/"popIn" text animation preset/);
    expect(warnings[0]).toMatch(/one static frame/);
  });

  it('reports a text animation preset in baked export too (one static raster cannot animate)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Baked animated card',
        startFrame: 0,
        durationFrames: 30,
        text: 'Reveal',
        titleFillMode: 'footage',
        textAnimationPreset: 'wordReveal',
      }],
    );
    const warnings: string[] = [];
    const args = build(project, { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/clip-0.png' }] }, warnings);
    expect(args.some((arg) => arg.includes('overlay=eof_action=pass'))).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Baked animated card/);
    expect(warnings[0]).toMatch(/"wordReveal" text animation preset/);
  });

  it('plays a popIn preset from segment bakes with per-segment enable windows', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Segmented card',
        startFrame: 30,
        durationFrames: 30,
        text: 'Pop in',
        textAnimationPreset: 'popIn',
      }],
    );
    // Hand-planned popIn segments (ramp frames 0..5, then settled), so the
    // window assertions below do not just restate the planner. Entry
    // windows are absolute timeline frames: clip start 30 + relative.
    const windows: Array<[number, number]> = [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 30]];
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: windows.map(([relStart, relEnd], i) => ({
        clipId: 'clip-0',
        path: `C:/baked/seg${i}.png`,
        segmentStartFrame: 30 + relStart,
        segmentEndFrame: 30 + relEnd,
      })),
    }, warnings);
    expect(warnings).toEqual([]);
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(false);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph.split('overlay=eof_action=pass')).toHaveLength(8); // 7 overlays
    // Clip starts at frame 30 (1s @30fps): segment windows ride that clock.
    // Bounds are half-frame-shifted so the inclusive between() implements
    // [start, end) exactly on frame timestamps: segment [30,31) enables
    // frame 30 (t=1.0) but not frame 31 (t=1.0333...).
    expect(graph).toContain(":enable='between(t,0.983333,1.016667)'");
    expect(graph).toContain(":enable='between(t,1.150000,1.183333)'");
    expect(graph).toContain(":enable='between(t,1.183333,1.983333)'");
    // Every segment PNG is its own looping still input.
    for (let i = 0; i < windows.length; i += 1) {
      const at = args.indexOf(`C:/baked/seg${i}.png`);
      expect(at).toBeGreaterThan(0);
      expect(args[at - 3]).toBe('-loop');
      expect(args[at - 2]).toBe('1');
      expect(args[at - 1]).toBe('-i');
    }
  });

  it('plays per-word presets from planner segments (windows follow evaluator states)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Word card',
        startFrame: 0,
        durationFrames: 90,
        text: 'ONE TWO THREE',
        textAnimationPreset: 'wordReveal',
      }],
    );
    const clip = project.timeline.clips[0] as Clip;
    const segments = titleTextAnimationExportSegments(clip)!;
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.length).toBeLessThan(90); // constant-state runs merged
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: segments.map((seg, i) => ({
        clipId: 'clip-0',
        path: `C:/baked/word-seg${i}.png`,
        segmentStartFrame: clip.startFrame + seg.startFrame,
        segmentEndFrame: clip.startFrame + seg.endFrame,
      })),
    }, warnings);
    expect(warnings).toEqual([]);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph.split('overlay=eof_action=pass')).toHaveLength(segments.length + 1);
    for (const seg of segments) {
      const win = `between(t,${((clip.startFrame + seg.startFrame - 0.5) / 30).toFixed(6)},${((clip.startFrame + seg.endFrame - 0.5) / 30).toFixed(6)})`;
      expect(graph).toContain(win);
    }
    expect(graph).not.toContain('drawtext');
  });

  it('rides opacity and timeline-clocked fades on every segment chain', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 30,
        durationFrames: 60,
        text: 'Faded',
        opacity: 0.5,
        fadeInFrames: 15,
        fadeOutFrames: 30,
        textAnimationPreset: 'popIn',
      }],
    );
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: [
        { clipId: 'clip-0', path: 'C:/baked/ramp.png', segmentStartFrame: 30, segmentEndFrame: 60 },
        { clipId: 'clip-0', path: 'C:/baked/settled.png', segmentStartFrame: 60, segmentEndFrame: 90 },
      ],
    }, warnings);
    expect(warnings).toEqual([]);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    // Fade stages use the clip's timeline position (start 1s, out at 2s),
    // repeated identically per segment so the visible segment at t
    // carries the fade alpha for t.
    expect(graph.split('fade=t=in:st=1.0000:d=0.5000:alpha=1')).toHaveLength(3);
    expect(graph.split('fade=t=out:st=2.0000:d=1.0000:alpha=1')).toHaveLength(3);
    expect(graph.split('colorchannelmixer=aa=0.5000')).toHaveLength(3);
  });

  it('does not run the peak-bake warp on segment entries (animated size rides the segment state)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Grows',
        textAnimationPreset: 'popIn',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );
    const clip = project.timeline.clips[0] as Clip;
    const segments = titleTextAnimationExportSegments(clip)!;
    // Size factor moves every frame, so every segment is a single frame.
    expect(segments.every((seg) => seg.endFrame - seg.startFrame === 1)).toBe(true);
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: segments.map((seg, i) => ({
        clipId: 'clip-0',
        path: `C:/baked/grow-seg${i}.png`,
        segmentStartFrame: clip.startFrame + seg.startFrame,
        segmentEndFrame: clip.startFrame + seg.endFrame,
      })),
    }, warnings);
    expect(warnings).toEqual([]);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).not.toContain('perspective=');
    expect(graph).not.toContain('fps=30');
    expect(graph.split('overlay=eof_action=pass')).toHaveLength(segments.length + 1);
  });

  it('keeps inverted preset titles on the single bake with a loss report (no segment windows)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Inverted card',
        startFrame: 30,
        durationFrames: 30,
        text: 'Invert',
        titleFillMode: 'inverted',
        textAnimationPreset: 'popIn',
      }],
    );
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: [
        { clipId: 'clip-0', path: 'C:/baked/inv0.png', segmentStartFrame: 30, segmentEndFrame: 31 },
        { clipId: 'clip-0', path: 'C:/baked/inv1.png', segmentStartFrame: 31, segmentEndFrame: 60 },
      ],
    }, warnings);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('blend=all_mode=difference');
    expect(graph).not.toContain('between(t,1.0000,1.0333)');
    // Only the first (single-bake) still is registered; the second segment
    // entry is not consumed by an inverted blend chain.
    expect(args).toContain('C:/baked/inv0.png');
    expect(args).not.toContain('C:/baked/inv1.png');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Inverted card/);
    expect(warnings[0]).toMatch(/"popIn" text animation preset/);
  });

  it('falls back to the single static bake (with loss report) for malformed segment entries', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Broken segments',
        startFrame: 0,
        durationFrames: 30,
        text: 'Static',
        textAnimationPreset: 'slideUp',
      }],
    );
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/single.png', segmentStartFrame: 5, segmentEndFrame: 5 }],
    }, warnings);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain("[1:v]format=rgba[bk0];[0:v][bk0]overlay=eof_action=pass:enable='between(t,0.0000,1.0000)'[vt0]");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/"slideUp" text animation preset/);
    // The malformed-window entry is a supplied static raster (never
    // consumable as a segment), so the static fallback uses it rather
    // than dropping to drawtext.
  });

  it('keeps absolute segment windows aligned in a ranged export that trims the clip head', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Ranged card',
        startFrame: 30,
        durationFrames: 60,
        text: 'Ranged',
        textAnimationPreset: 'popIn',
      }],
    );
    const clip = project.timeline.clips[0] as Clip;
    const segments = titleTextAnimationExportSegments(clip)!;
    const warnings: string[] = [];
    // Range starts at absolute frame 35, five frames into the clip.
    const args = buildFfmpegArgs(
      project,
      {
        outputPath: 'out.mp4',
        format: 'mp4',
        quality: 'normal',
        range: { start: 35, end: 75 },
        bakedTitles: segments.map((seg, i) => ({
          clipId: 'clip-0',
          path: `C:/baked/range-seg${i}.png`,
          segmentStartFrame: clip.startFrame + seg.startFrame,
          segmentEndFrame: clip.startFrame + seg.endFrame,
        })),
      },
      1920,
      1080,
      30,
      40,
      warnings,
    );
    expect(warnings).toEqual([]);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    // Absolute frame 35 is output t=0; the segment starting there shows
    // first, and the settled segment ([36, 90) absolute) starts at 1/30.
    // Bounds are half-frame-shifted (see the popIn segment test).
    expect(graph).toContain(":enable='between(t,-0.016667,0.016667)'");
    expect(graph).toContain(":enable='between(t,0.016667,1.816667)'");
    // Pre-range segments map to negative windows and can never show.
    expect(graph).toContain(":enable='between(t,-0.183333,-0.150000)'");
  });

  it('keeps original fade endpoints in ranged segment chains (partial fade shifts pts)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'Ranged fades',
        startFrame: 30,
        durationFrames: 60,
        text: 'Fades',
        fadeInFrames: 30,
        fadeOutFrames: 30,
        textAnimationPreset: 'popIn',
      }],
    );
    const warnings: string[] = [];
    // Range [35, 75) cuts both fades' original intervals: fade-in
    // [30,60) is 5 frames elapsed at output t=0; fade-out starts at
    // absolute 60, i.e. output frame 25.
    const args = buildFfmpegArgs(
      project,
      {
        outputPath: 'out.mp4',
        format: 'mp4',
        quality: 'normal',
        range: { start: 35, end: 75 },
        bakedTitles: [
          { clipId: 'clip-0', path: 'C:/baked/fade0.png', segmentStartFrame: 30, segmentEndFrame: 60 },
          { clipId: 'clip-0', path: 'C:/baked/fade1.png', segmentStartFrame: 60, segmentEndFrame: 90 },
        ],
      },
      1920,
      1080,
      30,
      40,
      warnings,
    );
    expect(warnings).toEqual([]);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    // Partial fade-in: FFmpeg rejects negative st, so pts shift by the
    // elapsed 5 frames (0.166667s), fade from 0, shift back -- present
    // once per segment chain, never restarted plain at output zero.
    const shiftedIn = 'setpts=PTS+0.166667/TB,fade=t=in:st=0:d=1.0000:alpha=1,setpts=PTS-0.166667/TB';
    expect(graph.split(shiftedIn)).toHaveLength(3);
    expect(graph).toContain('fade=t=out:st=0.8333:d=1.0000:alpha=1');
    expect(graph).not.toContain('fade=t=in:st=0.0000');
  });

  it('drops segment bakes over the Windows argv budget instead of overflowing the command line', () => {
    const longPath = (clip: string, i: number): string =>
      `C:/Users/VideoEditor/AppData/Roaming/palmier-pro-windows/baked-titles/1720000000000-abcdef/${clip}-segment-${i}-padding-padding.png`;
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        label: 'First card',
        startFrame: 0,
        durationFrames: 100,
        text: 'First',
        textAnimationPreset: 'popIn',
      }, {
        type: 'title',
        assetId: '__title__',
        id: 'clip-1',
        label: 'Second card',
        startFrame: 200,
        durationFrames: 100,
        text: 'Second',
        textAnimationPreset: 'popIn',
      }],
    );
    const segmentEntries = (clipId: string, start: number) => Array.from({ length: 100 }, (_, i) => ({
      clipId,
      path: longPath(clipId, i),
      segmentStartFrame: start + i,
      segmentEndFrame: start + i + 1,
    }));
    const warnings: string[] = [];
    const args = build(project, {
      bakedTitles: [...segmentEntries('clip-0', 0), ...segmentEntries('clip-1', 200)],
    }, warnings);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    // First clip's segments fit the budget and play with windows...
    expect(graph).toContain(":enable='between(t,-0.016667,0.016667)'");
    expect(args).toContain(longPath('clip-0', 99));
    // ...the second clip exceeds the cumulative argv budget, so none of
    // its segment paths become inputs (a segment raster sampled in an
    // entrance state must never be reused as the whole-clip fallback --
    // the delivery panel supplies a complete static bake for dropped
    // clips) and the preset loss is reported by name on drawtext.
    expect(args).not.toContain(longPath('clip-1', 0));
    expect(args).not.toContain(longPath('clip-1', 50));
    // The dropped clip falls back to drawtext (no baked layer supplied for
    // it), reported with its clip name and preset.
    expect(graph).toContain("drawtext=text='Second'");
    expect(graph).toContain(":enable='between(t,6.6667,10.0000)'");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Second card/);
    expect(warnings[0]).toMatch(/"popIn" text animation preset/);
  });
  it('schedules baked title fades on the timeline clock, not the still clock (#330 review)', () => {
    // A delayed tracking title takes the bake path; its looped PNG keeps
    // timeline pts for the overlay sync, so fade st must offset by the
    // clip start (frame 300 @30fps = 10s; fade-out over the last second).
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 300,
        durationFrames: 90,
        text: 'Delayed',
        titleTracking: 10,
        fadeInFrames: 15,
        fadeOutFrames: 30,
      }],
    );

    const args = build(project, { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/delayed.png' }] });
    const graph = args.find((arg) => arg.includes('fade=t=out'))!;
    expect(graph).toContain('fade=t=in:st=10.0000:d=0.5000:alpha=1');
    expect(graph).toContain('fade=t=out:st=12.0000:d=1.0000:alpha=1');

    // A title at frame 0 keeps the clip-relative schedule it always had.
    const atZero = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 90,
        text: 'Immediate',
        titleTracking: 10,
        fadeInFrames: 15,
        fadeOutFrames: 30,
      }],
    );
    const zeroGraph = build(atZero, { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/zero.png' }] })
      .find((arg) => arg.includes('fade=t=out'))!;
    expect(zeroGraph).toContain('fade=t=in:st=0.0000:d=0.5000:alpha=1');
    expect(zeroGraph).toContain('fade=t=out:st=2.0000:d=1.0000:alpha=1');
  });
  it('routes a variable-font title through the baked overlay, never drawtext (#50)', () => {
    // Bake whenever variations are non-default: drawtext cannot express
    // axes, while the canvas bake carries them via font-variation-settings.
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Heavy',
        titleVariationWght: 800,
        titleVariationWdth: 75,
      }],
    );

    const args = build(project, { bakedTitles: [{ clipId: 'clip-0', path: 'C:/baked/var.png' }] });
    const graph = args.find((arg) => arg.includes('overlay=eof_action=pass'))!;
    expect(graph).toContain('[bk0]');
    expect(graph).toContain("enable='between(t,0.0000,1.0000)'");
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(false);
  });

  it('degrades a variable-font title to solid drawtext when no bake exists (#50)', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 0,
        durationFrames: 30,
        text: 'Heavy',
        titleVariationWght: 800,
      }],
    );

    const warnings: string[] = [];
    const args = build(project, undefined, warnings);
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(true);
    expect(args.some((arg) => arg.includes('overlay=eof_action=pass'))).toBe(false);
    // Losing the axes is exactly the case drawtext cannot express, so it is
    // named in the report.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/variable-font axes/);
  });

  it('says nothing for a plain title the drawtext fallback renders faithfully', () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        startFrame: 0,
        durationFrames: 30,
        text: 'Plain',
        titleColor: '#ffcc00',
      }],
    );

    const warnings: string[] = [];
    const args = build(project, undefined, warnings);
    expect(args.some((arg) => arg.includes('drawtext'))).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('omits drawtext entirely when there are no titles (audio-only too)', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{ type: 'audio', assetId: 'a', trackId: 'a1' }],
    );
    const audioArgs = buildFfmpegArgs(
      project,
      { outputPath: 'out.m4a', format: 'audio', quality: 'normal' },
      1920, 1080, 30, 100,
    );
    expect(audioArgs.join(' ')).not.toContain('drawtext');
  });
});

describe('variable-font title export end to end (real ffmpeg, #50)', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmpDir = '';
  let bakePath = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-vartitle-export-'));
    bakePath = path.join(tmpDir, 'var-0.png');
    // Stand-in bake: a real full-canvas PNG like ExportDialog's title baker emits.
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=white:s=320x240:d=1',
      '-frames:v', '1', bakePath,
    ]);
  }, REAL_PROCESS_TIMEOUT_MS);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('encodes a baked variable-font overlay with no drawtext node', async () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 30,
        text: 'Heavy',
        titleVariationWght: 800,
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const outputPath = path.join(tmpDir, 'var.mp4');
    const args = buildFfmpegArgs(
      project,
      {
        outputPath,
        format: 'mp4',
        quality: 'draft',
        bakedTitles: [{ clipId: 'clip-0', path: bakePath }],
      },
      320,
      240,
      30,
      60,
    );
    const graph = args.join(' ');
    expect(graph).toContain('overlay=eof_action=pass');
    expect(graph).not.toContain('drawtext');
    await execFileAsync('ffmpeg', args);
    const stat = await fs.stat(outputPath);
    expect(stat.size).toBeGreaterThan(0);
  });
});

describe('animated baked title export end to end (real ffmpeg, #539 remainder)', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmpDir = '';
  let bakePath = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-bakedtitle-export-'));
    bakePath = path.join(tmpDir, 'bake-0.png');
    // Stand-in peak bake: an 80x80 white square on the oversize peak
    // canvas (640x480, export origin padded by 160x120), centred on the
    // clip centre (160,120) in export coordinates.
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=white:s=80x80:d=1',
      '-vf', 'pad=640:480:280:200:black@0', '-frames:v', '1', bakePath,
    ]);
  }, REAL_PROCESS_TIMEOUT_MS);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** Bright-pixel bounding box of one extracted gray frame. */
  async function brightBox(grayPath: string): Promise<{ width: number; centerX: number; centerY: number }> {
    const buf = await fs.readFile(grayPath);
    let minX = 320; let maxX = -1; let minY = 240; let maxY = -1;
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 320; x++) {
        if (buf[y * 320 + x]! > 128) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    expect(maxX).toBeGreaterThanOrEqual(minX);
    return { width: maxX - minX + 1, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2 };
  }

  it('grows the baked square about its centre as the size factor rises', async () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 0,
        durationFrames: 60,
        x: 60,
        y: 70,
        width: 200,
        height: 100,
        text: 'Grow',
        titleFillMode: 'footage',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const outputPath = path.join(tmpDir, 'grown.mp4');
    const warnings: string[] = [];
    const args = buildFfmpegArgs(
      project,
      {
        outputPath,
        format: 'mp4',
        quality: 'draft',
        bakedTitles: [{
          clipId: 'clip-0',
          path: bakePath,
          bakeTextScale: 2,
          bakeWidth: 640,
          bakeHeight: 480,
          bakePadLeft: 160,
          bakePadTop: 120,
        }],
      },
      320,
      240,
      30,
      60,
      warnings,
    );
    expect(warnings).toEqual([]);
    expect(args.join(' ')).toContain('perspective=');
    await execFileAsync('ffmpeg', args);
    // Baked at factor 2, warped by factor/2: frame 0 shows the square at
    // half size (40px), the last frame near full size (80px), both centred
    // on the clip centre (160, 120).
    const boxes: Array<{ width: number; centerX: number; centerY: number }> = [];
    for (const n of [0, 59]) {
      const grayPath = path.join(tmpDir, `frame${n}.gray`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath,
        '-vf', `select='eq(n\\,${n})'`,
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', grayPath,
      ]);
      boxes.push(await brightBox(grayPath));
    }
    expect(boxes[0]!.width).toBeGreaterThan(20);
    expect(boxes[1]!.width).toBeGreaterThan(boxes[0]!.width * 1.5);
    for (const box of boxes) {
      expect(Math.abs(box.centerX - 160)).toBeLessThan(6);
      expect(Math.abs(box.centerY - 120)).toBeLessThan(6);
    }
  }, REAL_PROCESS_TIMEOUT_MS);
});

describe('preset segment baked title export end to end (real ffmpeg)', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmpDir = '';
  let redPath = '';
  let greenPath = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-segtitle-export-'));
    redPath = path.join(tmpDir, 'seg-red.png');
    greenPath = path.join(tmpDir, 'seg-green.png');
    // Stand-in segment rasters: solid full-canvas frames, so the segment
    // shown at a frame is readable directly from its centre pixel.
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1', '-frames:v', '1', redPath,
    ]);
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=1', '-frames:v', '1', greenPath,
    ]);
  }, REAL_PROCESS_TIMEOUT_MS);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function centerPixel(outputPath: string, frame: number): Promise<[number, number, number]> {
    const rawPath = path.join(tmpDir, `frame${frame}.rgb`);
    await execFileAsync('ffmpeg', [
      '-y', '-i', outputPath,
      '-vf', `select='eq(n\\,${frame})'`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
    ]);
    const buf = await fs.readFile(rawPath);
    const at = ((120 * 320) + 160) * 3;
    return [buf[at] ?? 0, buf[at + 1] ?? 0, buf[at + 2] ?? 0];
  }

  it('shows each segment raster only inside its enable window', async () => {
    const project = projectWithMedia(
      [],
      [{
        type: 'title',
        assetId: '__title__',
        id: 'clip-0',
        startFrame: 30,
        durationFrames: 60,
        text: 'Seg',
        textAnimationPreset: 'popIn',
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const outputPath = path.join(tmpDir, 'segmented.mp4');
    const warnings: string[] = [];
    const args = buildFfmpegArgs(
      project,
      {
        outputPath,
        format: 'mp4',
        quality: 'draft',
        bakedTitles: [
          { clipId: 'clip-0', path: redPath, segmentStartFrame: 30, segmentEndFrame: 60 },
          { clipId: 'clip-0', path: greenPath, segmentStartFrame: 60, segmentEndFrame: 90 },
        ],
      },
      320,
      240,
      30,
      90,
      warnings,
    );
    expect(warnings).toEqual([]);
    await execFileAsync('ffmpeg', args);
    // Frame 15 (t=0.5s) is before the clip window: black canvas.
    const before = await centerPixel(outputPath, 15);
    expect(before.every((v) => v < 40)).toBe(true);
    // Frame 45 (t=1.5s) sits in segment 0's window: red.
    const red = await centerPixel(outputPath, 45);
    expect(red[0]).toBeGreaterThan(180);
    expect(red[1]).toBeLessThan(90);
    // Frame 75 (t=2.5s) sits in segment 1's window: green replaces red.
    const green = await centerPixel(outputPath, 75);
    expect(green[1]).toBeGreaterThan(110);
    expect(green[0]).toBeLessThan(110);
    // Half-open boundaries: frame 29 is still before segment 0, frame 30
    // is its first frame; frame 59 is segment 0's last, frame 60 flips
    // to segment 1 (no shared-boundary double-show).
    const at29 = await centerPixel(outputPath, 29);
    expect(at29.every((v) => v < 40)).toBe(true);
    const at30 = await centerPixel(outputPath, 30);
    expect(at30[0]).toBeGreaterThan(180);
    const at59 = await centerPixel(outputPath, 59);
    expect(at59[0]).toBeGreaterThan(180);
    const at60 = await centerPixel(outputPath, 60);
    expect(at60[1]).toBeGreaterThan(110);
    expect(at60[0]).toBeLessThan(110);
  }, REAL_PROCESS_TIMEOUT_MS);
});

describe('clarity export end to end (real ffmpeg)', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmpDir = '';
  let sourcePath = '';
  let outputPath = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-clarity-export-'));
    sourcePath = path.join(tmpDir, 'source.mp4');
    outputPath = path.join(tmpDir, 'clarity.mp4');
    // A vertical edge, so clarity has real local contrast to work on.
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:d=2:r=30',
      '-f', 'lavfi', '-i', 'color=c=white:s=32x64:d=2:r=30',
      '-filter_complex', '[0:v][1:v]hstack=inputs=2[o]', '-map', '[o]',
      '-pix_fmt', 'yuv420p', sourcePath,
    ]);
  }, REAL_PROCESS_TIMEOUT_MS);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it('runs the emitted clarity graph and writes a frame', async () => {
    const project = projectWithMedia(
      [{ id: 'v', path: sourcePath, type: 'video', duration: 60, width: 96, height: 64 }],
      [{
        id: 'clarity-clip', type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        clarity: { clarity: 0.8, dehaze: 0.5 },
      }],
    );
    project.settings.width = 96;
    project.settings.height = 64;
    const args = buildFfmpegArgs(project, { outputPath, format: 'mp4', quality: 'draft' }, 96, 64, 30, 60);
    const graph = args.find((arg) => arg.includes('hstack=inputs=2'));
    expect(graph).toBeDefined();
    // The real ffmpeg run is the point: it proves the graph is valid syntax and
    // that hstack -> geq -> crop actually executes, not just that we emit it.
    await execFileAsync('ffmpeg', args);
    const stat = await fs.stat(outputPath);
    expect(stat.size).toBeGreaterThan(0);
  }, REAL_PROCESS_TIMEOUT_MS);
});

describe('opacityTrack export end to end (real ffmpeg)', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmpDir = '';
  let sourcePath = '';
  let outputPath = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-opacity-track-export-'));
    sourcePath = path.join(tmpDir, 'source.mp4');
    outputPath = path.join(tmpDir, 'opacity.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=white:s=32x32:d=2:r=30',
      '-pix_fmt', 'yuv420p', sourcePath,
    ]);
  }, REAL_PROCESS_TIMEOUT_MS);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it('encodes a time-varying alpha track', async () => {
    const project = projectWithMedia(
      [{ id: 'v', path: sourcePath, type: 'video', duration: 60, width: 32, height: 32 }],
      [{
        id: 'opacity-clip', type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        opacity: 1,
        opacityTrack: [{ frame: 0, value: 0.2 }, { frame: 30, value: 0.8 }],
      }],
    );
    project.settings.width = 32;
    project.settings.height = 32;
    const args = buildFfmpegArgs(
      project,
      { outputPath, format: 'mp4', quality: 'draft' },
      32, 32, 30, 60,
    );
    expect(args.join(' ')).toContain("geq=r='r(X,Y)'");
    await execFileAsync('ffmpeg', args);
    const stat = await fs.stat(outputPath);
    expect(stat.size).toBeGreaterThan(0);
  }, REAL_PROCESS_TIMEOUT_MS);
});

function build(
  project: Project,
  options?: { bakedTitles?: Array<{
    clipId: string;
    path: string;
    bakeTextScale?: number;
    bakeWidth?: number;
    bakeHeight?: number;
    bakePadLeft?: number;
    bakePadTop?: number;
    segmentStartFrame?: number;
    segmentEndFrame?: number;
  }> },
  warnings?: string[],
): string[] {
  return buildFfmpegArgs(
    project,
    {
      outputPath: 'out.mp4',
      format: 'mp4',
      quality: 'normal',
      ...(options?.bakedTitles ? { bakedTitles: options.bakedTitles } : {}),
    },
    1920,
    1080,
    30,
    300,
    warnings,
  );
}

describe('buildFfmpegArgs input consolidation (#546)', () => {
  it('uses one input per unique source across video and audio clips', () => {
    const project = projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 },
        { id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 },
      ],
      [
        { type: 'video', assetId: 'v', startFrame: 0 },
        { type: 'video', assetId: 'v', startFrame: 150 }, // same source again
        { type: 'audio', assetId: 'a', startFrame: 0 },
      ],
    );

    const args = build(project);
    const inputs = args.filter((arg, index) => args[index - 1] === '-i' && !arg.startsWith('color='));
    expect(inputs).toEqual(['C:/media/v.mp4', 'C:/media/a.mp3']);
  });

  it('keeps the canvas as input 0 and sources from 1 in first-use order', () => {
    const project = projectWithMedia(
      [
        { id: 'v1', path: 'C:/m/one.mp4', type: 'video', duration: 900 },
        { id: 'v2', path: 'C:/m/two.mp4', type: 'video', duration: 900 },
      ],
      [
        { type: 'video', assetId: 'v2', startFrame: 0 },
        { type: 'video', assetId: 'v1', startFrame: 50 },
      ],
    );

    const args = build(project);
    const inputs = args.filter((arg, index) => args[index - 1] === '-i');
    expect(inputs[0]).toContain('color=c=black');
    expect(inputs).toEqual([
      expect.stringContaining('color=c=black'),
      'C:/m/two.mp4', // first-use order follows the sorted clip list
      'C:/m/one.mp4',
    ]);
  });

  it('remaps every filter chain to the consolidated input index', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [
        { type: 'video', assetId: 'v', startFrame: 0 },
        { type: 'video', assetId: 'v', startFrame: 150 },
      ],
    );

    const graph = build(project).find((arg) => arg.includes('trim='))!;
    // Both chains read [1:v] — the single consolidated input.
    expect(graph.match(/\[1:v\]trim=/g)).toHaveLength(2);
    expect(graph).not.toContain('[2:');
  });

  it('builds a timed audio graph: shared input, per-clip trim, delay, volume, amix', () => {
    const project = projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 },
        { id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 1800 },
      ],
      [
        { type: 'video', assetId: 'v', startFrame: 0 },
        // Same source twice at different times and levels.
        { type: 'audio', assetId: 'a', startFrame: 90, inPoint: 30, outPoint: 130, volume: 0.5 },
        { type: 'audio', assetId: 'a', startFrame: 300 },
      ],
    );

    const args = build(project);
    const graph = args.find((arg) => arg.includes('atrim'))!;
    // One mixed output instead of raw duplicate stream maps (#546 follow-up).
    expect(args.filter((arg) => arg.endsWith(':a?'))).toEqual([]);
    expect(args).toContain('-map');
    expect(graph).toContain('[aout]');

    // Clip A: source window [1s, 4.3333s) via the shared #68 mapping,
    // delayed to its timeline position (90 frames / 30 fps = 3s), half volume.
    expect(graph).toContain(
      '[2:a]atrim=start=1.0000:end=4.3333,asetpts=PTS-STARTPTS,volume=0.5000,adelay=3000:all=1[a0]',
    );
    // Clip B: default 100-frame source window starting at frame 300 → 10s
    // delay, unity gain.
    expect(graph).toContain('[2:a]atrim=start=0.0000:end=3.3333,asetpts=PTS-STARTPTS,adelay=10000:all=1[a1]');
    expect(graph).toContain('[a0][a1]amix=inputs=2:normalize=0[aout]');
  });

  it('emits the three-band EQ filters for set bands (#158)', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{
        type: 'audio', assetId: 'a', startFrame: 0, durationFrames: 60,
        eqLowDb: 6, eqMidDb: -2, eqHighDb: 3,
      }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    expect(graph).toContain(
      'bass=g=+6,equalizer=f=1000:t=q:w=1:g=-2,treble=g=+3',
    );
  });

  it('emits no EQ filters for a neutral clip', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{ type: 'audio', assetId: 'a', startFrame: 0, durationFrames: 60 }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    expect(graph).not.toContain('bass=');
    expect(graph).not.toContain('equalizer=');
    expect(graph).not.toContain('treble=');
  });

  it('emits an acompressor filter when the clip is compressed (#158)', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{
        type: 'audio', assetId: 'a', startFrame: 0, durationFrames: 60,
        compressor: { thresholdDb: -18, ratio: 4, attackMs: 20, releaseMs: 250, makeupDb: 6 },
      }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    expect(graph).toContain('acompressor=');
    expect(graph).toContain('ratio=4.00');
    expect(graph).toContain('attack=20.00');
    expect(graph).toContain('release=250.00');
  });

  it('emits no compressor for a ratio-1 clip', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{
        type: 'audio', assetId: 'a', startFrame: 0, durationFrames: 60,
        compressor: { thresholdDb: -18, ratio: 1, attackMs: 20, releaseMs: 250, makeupDb: 0 },
      }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    expect(graph).not.toContain('acompressor=');
  });

  it('emits a time-varying volume expression when volumeDb is set, overriding the static field', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{
        type: 'audio', assetId: 'a', startFrame: 0, durationFrames: 60,
        volume: 0.5, // must be ignored in favor of the active track
        volumeDb: [{ frame: 0, value: 0 }, { frame: 30, value: -60 }],
      }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    expect(graph).toContain("volume='pow(10,(");
    expect(graph).toContain("':eval=frame");
    expect(graph).not.toContain('volume=0.5000');
  });

  it('shifts the volumeDb expression by the clip start so absolute keyframes align with local t', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 1800 }],
      [{
        type: 'audio', assetId: 'a', startFrame: 300, durationFrames: 60, // 10s in at 30fps
        volumeDb: [{ frame: 300, value: -6 }, { frame: 330, value: -60 }],
      }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    // Local t=0 in this chain is absolute frame 300; the shift folds the
    // 10s offset back in so the stored keyframe times line up.
    expect(graph).toContain('(t)+(10.000000)');
  });

  it('makes the volumeDb shift relative to the range start during a ranged export', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 1800 }],
      [{
        type: 'audio', assetId: 'a', startFrame: 300, durationFrames: 60,
        volumeDb: [{ frame: 300, value: -6 }, { frame: 330, value: -60 }],
      }],
    );

    const graph = buildWithRange(project, 150, 600).find((arg) => arg.includes('atrim'))!;
    // Absolute shift would be 10s; a range starting at frame 150 (5s)
    // rebases clip.startFrame to 150, so the un-rebase must recover 10s,
    // not 5s.
    expect(graph).toContain('(t)+(10.000000)');
  });

  it('maps a single eligible audio clip directly without amix', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{ type: 'audio', assetId: 'a', startFrame: 60 }],
    );

    const graph = build(project).find((arg) => arg.includes('atrim'))!;
    expect(graph).toContain('adelay=2000:all=1[a0]');
    expect(graph).not.toContain('amix');
    expect(graph).not.toContain('[vout]');
  });

  it('emits no audio graph when every audio clip is muted (#544)', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{ type: 'audio', assetId: 'a', startFrame: 0, muted: true }],
    );

    const args = build(project);
    expect(args.some((arg) => arg.includes('atrim'))).toBe(false);
    expect(args.filter((arg) => arg === '-map')).toHaveLength(1); // video/canvas only
  });

  it('excludes muted audio from inputs and maps (#544)', () => {
    const project = projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 },
        { id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 },
      ],
      [
        { type: 'video', assetId: 'v', startFrame: 0 },
        { type: 'audio', assetId: 'a', startFrame: 0, muted: true },
      ],
    );

    const args = build(project);
    expect(args.some((arg) => arg.endsWith(':a?'))).toBe(false);
    const inputs = args.filter((arg, index) => args[index - 1] === '-i');
    expect(inputs).toEqual([expect.stringContaining('color'), 'C:/media/v.mp4']);
  });

  it('uses the pure scale+overlay graph after removing the dead native callback', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0 }],
    );

    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal' },
      1920,
      1080,
      30,
      100,
    );
    const graph = args.find((arg) => arg.includes('trim='))!;
    expect(graph).toContain("scale='1920':'1080'");
  });

  it('upscales sources with bicubic, not bilinear (upstream #573 blur)', () => {
    // Export composites from the ORIGINALS, but a scaled clip (image source,
    // moved/reframed footage) still magnifies through this filter. Bilinear
    // leaves the same staircase texture the preview decoder had.
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0 }],
    );

    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal' },
      1920,
      1080,
      30,
      100,
    );
    const graph = args.find((arg) => arg.includes('scale='))!;
    expect(graph).toContain('flags=bicubic');
    expect(args.join(' ')).not.toContain('bilinear');
  });

  it('terminates with codec settings, duration limit, and output path', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0 }],
    );

    const args = build(project);
    expect(args[0]).toBe('-y');
    expect(args[args.length - 1]).toBe('out.mp4');
    const audioCodecAt = args.indexOf('-c:a');
    expect(args.slice(audioCodecAt, audioCodecAt + 4)).toEqual(['-c:a', 'aac', '-b:a', '192k']);
    expect(args).toContain('-t');
  });

  // ─── Range export (R2) ─────────────────────────────────────────────────────

  function buildWithRange(project: Project, start: number, end: number): string[] {
    return buildFfmpegArgs(
      project,
      {
        outputPath: 'out.mp4',
        format: 'mp4',
        quality: 'normal',
        range: { start, end },
      },
      1920,
      1080,
      30,
      end - start,
    );
  }

  it('projects clips into the range: rebased starts and shifted source trims', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 5000 }],
      // Clip spans [100, 300); range [150, 250) trims 50 off each side.
      [
        {
          type: 'video',
          assetId: 'v',
          startFrame: 100,
          durationFrames: 200,
          inPoint: 10,
          outPoint: 210,
        },
      ],
    );

    const graph = buildWithRange(project, 150, 250).find((arg) => arg.includes('trim='))!;
    // Source window shifts by the 50-frame head offset.
    expect(graph).toContain('trim=start=2.0000'); // (10+50)/30fps
    // Overlay enable window is rebased to zero.
    expect(graph).toContain("enable='between(t,0.0000,3.3333)'");
  });

  it('drops clips entirely outside the range', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 5000 }],
      [
        { type: 'video', assetId: 'v', startFrame: 0, durationFrames: 50 },
        { type: 'video', assetId: 'v', startFrame: 450, durationFrames: 50 },
        { type: 'video', assetId: 'v', startFrame: 900, durationFrames: 50 },
      ],
    );

    const args = buildWithRange(project, 400, 600);
    const graph = args.find((arg) => arg.includes('trim='))!;
    // Only the middle clip survives; the canvas is mapped as the base.
    expect(graph.match(/\[1:v\]trim=/g)).toHaveLength(1);
  });

  it('makes audio delays relative to the range start', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 1800 }],
      [{ type: 'audio', assetId: 'a', startFrame: 300 }], // 10s absolute
    );

    const graph = buildWithRange(project, 150, 600).find((arg) => arg.includes('atrim'))!;
    // Absolute delay would be 10s; inside a range starting at 5s → 5s.
    expect(graph).toContain('adelay=5000:all=1');
  });

  it('audio-only exports omit the canvas and every video map', () => {
    const project = projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 },
        { id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 },
      ],
      [
        { type: 'video', assetId: 'v', trackId: 'v1' },
        { type: 'audio', assetId: 'a', trackId: 'a1' },
      ],
    );

    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.m4a', format: 'audio', quality: 'normal' },
      1920,
      1080,
      30,
      100,
    );
        expect(args.some((arg) => arg.startsWith('color='))).toBe(false);
    expect(args).not.toContain('[vout]');
    expect(args).not.toContain('libx264');
    expect(args.join(' ')).toContain('aac');
    const maps = args.filter((arg, i) => args[i - 1] === '-map');
    expect(maps).toEqual(['[a0]']);
  });

  it('throws for audio-only with no eligible audio (#544 interplay)', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{ type: 'audio', assetId: 'a', trackId: 'a1', muted: true }],
    );
    expect(() =>
      buildFfmpegArgs(
        project,
        { outputPath: 'out.m4a', format: 'audio', quality: 'normal' },
        1920, 1080, 30, 10,
      ),
    ).toThrow(/No audio to export/i);
  });
});

describe('static crop (#568)', () => {
  it('emits a source-space crop filter ahead of scale', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 1920, height: 1080 }],
      [{
        type: 'video',
        assetId: 'v',
        startFrame: 0,
        durationFrames: 60,
        crop: { left: 0.1, right: 0.1, top: 0, bottom: 0 },
      }],
    );

    const graph = build(project).find((arg) => arg.includes('crop='))!;
    expect(graph).toMatch(/format=rgba,crop=\d+:\d+:\d+:0,scale=/);
    expect(graph).not.toContain('drawtext');
  });

  it('omits the crop filter when the clip is not cropped', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60 }],
    );
    const graph = build(project).find((arg) => arg.includes('scale='))!;
    expect(graph).not.toContain('crop=');
  });
});





describe('position motion keyframes (keyframes v1)', () => {
  it('emits piecewise-linear overlay x/y expressions', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video',
        assetId: 'v',
        startFrame: 0,
        durationFrames: 90,
        motionX: [
          { frame: 0, value: 100 },
          { frame: 30, value: 400 },
          { frame: 60, value: 200 },
        ],
      }],
    );

    const graph = build(project).find((arg) => arg.includes('overlay='))!;
    // Nested ifs with normalized-time segments: seg1 slope +300/s, seg2 -200/s.
    expect(graph).toContain('overlay=x=');
    expect(graph).toContain('+300.000000*((t)-(0.000000))/((1.000000)-(0.000000))');
    expect(graph).toContain('400.0000+-200.000000*((t)-(1.000000))/((2.000000)-(1.000000))');
    expect(graph).toContain(',200.0000)');
    expect(graph).not.toContain('overlay=x=0');
  });

  it('keeps static x/y when no motion track exists', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60, x: 42, y: 17 }],
    );
    const graph = build(project).find((arg) => arg.includes('overlay='))!;
    expect(graph).toContain("overlay=x='42':y='17'");
  });
});


describe('rotation export (static + keyframes v1)', () => {
  it('emits a rotate filter for statically rotated clips', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60, rotation: 45 }],
    );
    const graph = build(project).find((arg) => arg.includes('rotate='))!;
    expect(graph).toContain("rotate='(45.000000)*PI/180':c=black@0");
  });

  it('keeps an animated custom-anchor rotation box stable across frames', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        anchorX: 40, anchorY: 20,
        motionRot: [{ frame: 0, value: 0 }, { frame: 30, value: 90 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('rotate='))!;
    // rotw/roth are init-evaluated by FFmpeg; the custom path therefore uses
    // a conservative fixed box for an animated angle and compensates overlay_w/h.
    expect(graph).toContain("ow='3840':oh='3840'");
    expect(graph).not.toContain('rotw(');
  });

  it('emits a piecewise rotation expression from motionRot', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        motionRot: [{ frame: 0, value: 0 }, { frame: 30, value: 90 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('rotate='))!;
    expect(graph).toContain('PI/180');
    expect(graph).toContain('if(lte(t,1.000000)');
    expect(graph).not.toMatch(/rotate='\(0\.000000\)\*PI\/180'/); // zero static stays absent
  });

  it('omits rotate for unrotated clips without motion', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60 }],
    );
    const graph = build(project).find((arg) => arg.includes('scale='))!;
    expect(graph).not.toContain('rotate=');
  });
});

describe('media anchor, opacity, and pipeline order', () => {
  it('keeps the default-anchor graph byte-identical and falls back for absent fields', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, x: 42, y: 17 }],
    );
    const graph = build(project).find((arg) => arg.includes('trim='))!;
    // This is the pre-anchor default-anchor graph, including its old filter
    // spelling. A zero anchor must not acquire a pivot expression.
    expect(graph).toBe(
      "[1:v]trim=start=0.0000:end=3.3333,setpts=PTS-STARTPTS[v0trimmed];"
      + "[v0trimmed]fps=30,format=rgba,scale='1920':'1080':flags=bicubic[v0scaled];"
      + "[0:v][v0scaled]overlay=x='42':y='17':enable='between(t,0.0000,3.3333)'[vout]",
    );

    const explicitZero = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, x: 42, y: 17, anchorX: 0, anchorY: 0 }],
    );
    const oldProject = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, x: 42, y: 17,
        anchorX: undefined as never, anchorY: undefined as never,
        opacity: undefined as never,
      }],
    );
    const malformedProject = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, x: 42, y: 17,
        anchorX: Number.NaN as never, anchorY: 'legacy' as never,
        opacity: 'legacy' as never,
      }],
    );
    expect(build(explicitZero)).toEqual(build(project));
    expect(build(oldProject)).toEqual(build(project));
    expect(build(malformedProject)).toEqual(build(project));
  });

  it('uses the native affine translation for a non-zero scale anchor', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0,
        x: 100, y: 50, scaleX: 2, scaleY: 1, anchorX: 40, anchorY: 20,
      }],
    );
    const graph = build(project).find((arg) => arg.includes('trim='))!;
    // T(position + anchor) · S · T(-anchor) gives
    // x + ax - ax*sx and y + ay - ay*sy.
    expect(graph).toContain(
      "overlay=x='(100)+(40.000000)-((40.000000)*(2.000000))'",
    );
    expect(graph).toContain(
      ":y='(50)+(20.000000)-((20.000000)*(1.000000))'",
    );
  });

  it('keeps animated custom-anchor scale at a constant frame size (#65)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240,
        anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Constant box: reference is max(clip, edge) per axis = 320x240,
    // + 2x16 margin = 352x272 floor; width widened to the furthest scaled
    // reach 40 + 25 + 1.1*(320-25) = 389.5 -> 390. Height stays at the 272
    // floor (furthest bottom is 30 + 20 + 1.0*(240-20) = 270).
    expect(graph).toContain('pad=390:272:16:16:color=black@0');
    expect(graph).toContain('sense=destination:interpolation=cubic:eval=frame');
    // Only a STATIC reference scale remains (constant size); the animating
    // per-frame scale is gone.
    expect(graph).toContain('scale=320:240:flags=bicubic,pad=390:272:16:16:color=black@0');
    expect(graph).not.toContain('flags=bicubic:eval=frame');
    // The perspective corners carry the anchor translation, so the overlay
    // itself sits at the canvas origin with no pivot compensation.
    expect(graph).toContain("overlay=x='0':y='0'");
    // perspective has no t variable and its `on` counter starts at 1.
    expect(graph).toContain('if(lte((on-1)/30,0.500000)');

    // Either axis alone opens the gate.
    const yOnly = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleY: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
      }],
    );
    expect(build(yOnly).join(' ')).toContain('perspective=');
  });

  it('shifts a constant-size scale track by the clip start like rotateTimeVar', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 90, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 90, value: 1 }, { frame: 105, value: 1.1 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Clamped at the real frame count entering perspective (trim window
    // is 100 frames here) so post-EOF clones hold scale/rotation.
    expect(graph).toContain('tpad=stop_mode=clone');
    expect(graph).toContain('((min(on,100)-1)/30)+(3.000000)');
    expect(graph).toContain('if(lte(((min(on,100)-1)/30)+(3.000000),3.500000)');
  });

  it('keeps animated custom-anchor scale on the legacy path outside the #65 gate', () => {
    const graphFor = (overrides: Partial<Clip>): string => {
      const project = projectWithMedia(
        [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
        [{
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
          x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
          motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
          ...overrides,
        }],
      );
      return build(project).find((arg) => arg.includes('trim='))!;
    };
    // MotionX/Y and blend modes gate in as of PR-3; the remaining legacy
    // exclusions here are the default anchor and no animated scale.
    const defaultAnchor = graphFor({
      anchorX: 0, anchorY: 0,
      motionX: [{ frame: 0, value: 40 }, { frame: 30, value: 80 }],
      motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 60 }],
    });
    expect(defaultAnchor).toContain('rotate=');
    expect(defaultAnchor).not.toContain('perspective=');
    expect(defaultAnchor).not.toContain('flags=bicubic:eval=frame');

    const noAnimatedScale = graphFor({
      motionScaleX: undefined as never,
      motionX: [{ frame: 0, value: 40 }, { frame: 30, value: 80 }],
      motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 60 }],
    });
    expect(noAnimatedScale).toContain('rotate=');
    expect(noAnimatedScale).not.toContain('perspective=');
  });

  it('keeps animated scale+rotation at a constant frame size (#65 PR-2)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 60 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Radius bound around anchor dest (65,50): hypot(1.1*295, 1.0*220)
    // = 392.05, so extent right/bottom ceil to 458/443 before cap.
    expect(graph).toContain('scale=320:240:flags=bicubic,pad=458:443:16:16:color=black@0');
    expect(graph).toContain('sense=destination:interpolation=cubic:eval=frame');
    expect(graph).toContain('cos((');
    expect(graph).toContain('sin((');
    expect(graph).toContain('if(lte((on-1)/30,0.500000)');
    expect(graph).not.toContain('rotate=');
    expect(graph).not.toContain('flags=bicubic:eval=frame');
    expect(graph).toContain("overlay=x='0':y='0'");
  });

  it('keeps statically rotated animated scale at a constant frame size (#65 PR-2)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20, rotation: 45,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    expect(graph).toContain('scale=320:240:flags=bicubic,pad=458:443:16:16:color=black@0');
    expect(graph).toContain('cos((45.000000)*PI/180)');
    expect(graph).toContain('sin((45.000000)*PI/180)');
    expect(graph).not.toContain('rotate=');
    expect(graph).not.toContain('flags=bicubic:eval=frame');
    expect(graph).toContain("overlay=x='0':y='0'");
  });

  it('folds motionX into the constant-size warp (#65 PR-3)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionX: [{ frame: 0, value: 40 }, { frame: 30, value: 120 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Position range [40,120] x scale range [1,1.1]: furthest right is
    // pos120 + anchor25 + 1.1*(320-25) = 469.5 -> pad width 470.
    expect(graph).toContain('scale=320:240:flags=bicubic,pad=470:272:16:16:color=black@0');
    // Position expressions run on the local perspective frame clock:
    // absolute frame = (on-1) + clip.startFrame(0) + rangeStartFrame(0).
    expect(graph).toContain('if(lte(((on-1)+(0))/30,1.000000)');
    expect(graph).not.toContain('rotate=');
    expect(graph).not.toContain('flags=bicubic:eval=frame');
    expect(graph).toContain("overlay=x='0':y='0'");
  });

  it('folds motionX with rotation into the constant-size warp (#65 PR-3)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionX: [{ frame: 0, value: 40 }, { frame: 30, value: 120 }],
        motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 60 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Radius bound from the furthest anchor dest: posMax120 + anchor25
    // + hypot(1.1*295, 220) = 145 + 392.05 = 537.05 -> pad width 538.
    expect(graph).toContain('pad=538:443:16:16:color=black@0');
    expect(graph).not.toContain('rotate=');
    expect(graph).not.toContain('flags=bicubic:eval=frame');
    expect(graph).toContain("overlay=x='0':y='0'");
  });

  it('gates non-normal blend modes into the constant-size warp (#65 PR-3)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        blendMode: 'multiply',
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // The warped frame feeds the existing blended graph at 0:0.
    expect(graph).toContain('perspective=');
    expect(graph).not.toContain('flags=bicubic:eval=frame');
    expect(graph).toContain("overlay=x='0':y='0'");
    expect(graph).toContain("blend=all_mode='multiply'");
  });

  it('falls back to legacy scale when asset dimensions are missing or zero (#65 gate)', () => {
    const graphForAsset = (asset: { width?: number; height?: number }): string => {
      const project = projectWithMedia(
        [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, ...asset }],
        [{
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
          x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
          motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        }],
      );
      return build(project).find((arg) => arg.includes('trim='))!;
    };
    // The pad box is sized from the reported asset size; without finite
    // positive dimensions in BOTH axes it could be smaller than the real
    // decoded frame, so every such variant must stay on legacy scale.
    const variants: Array<{ width?: number; height?: number }> = [
      {},
      { height: 240 },
      { width: 320 },
      { width: 0, height: 240 },
      { width: 320, height: 0 },
    ];
    for (const asset of variants) {
      const graph = graphForAsset(asset);
      expect(graph).toContain('flags=bicubic:eval=frame');
      expect(graph).not.toContain('perspective=');
    }
  });

  it('sizes the constant-size box for pre-first-keyframe extrapolation (#65)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        x: 40, y: 30, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 15, value: 2 }, { frame: 30, value: 1 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // The emitted formula extrapolates its first segment backwards: at
    // frame 0 scale is 2 + (1-2)*((0-15)/15) = 3, so the content right
    // edge reaches 40 + 25 + 3*(320-25) = 950. Keyframe magnitudes alone
    // (max 2) would bound the box at 655 and truncate the rect.
    // Height is the reference floor: max(clip 240, edge 240) = 240, +32.
    expect(graph).toContain('pad=950:272:16:16:color=black@0');
    expect(graph).toContain("overlay=x='0':y='0'");
  });

  it('caps the constant-size pad box at canvas extent under easing extrapolation (#68 review)', () => {
    const scaleTrack = [
      { frame: 300, value: 1, easing: 'easeIn' as const },
      { frame: 301, value: 2 },
    ];
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 330,
        inPoint: 0, outPoint: 330,
        x: 0, y: 0, width: 320, height: 240, anchorX: 25, anchorY: 20,
        motionScaleX: scaleTrack, motionScaleY: scaleTrack,
      }],
    );
    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal' },
      320, 240, 30, 330,
    );
    const graph = args.find((arg) => arg.includes('perspective='))!;
    // easeIn extrapolated to frame 0 gives n=-300, scale 90001, and an
    // uncapped right edge of 26550320 — an allocation request, not a
    // visible extent. The cap is max(canvas, reference) + 2*margin per
    // axis: max(320, 320)+32 = 352 wide, max(240, 240)+32 = 272 high,
    // which is also the reference-plus-margins floor the pad requires.
    expect(graph).toContain('pad=352:272:16:16:color=black@0');
    expect(graph).not.toContain('26550320');
    expect(graph).not.toContain('19800240');
    expect(graph).toContain('sense=destination:interpolation=cubic:eval=frame');
  });

  it('normalizes swapped coded/display dimensions via a static reference scale (#68 review)', () => {
    // MediaAsset stores ffprobe coded dims and no rotation, while FFmpeg
    // autorotates on decode: for a 90/270-degree source the frame entering
    // this transform has swapped dimensions. The gated graph must not size
    // pad/scale factors from the coded dims — it statically scales the
    // entering frame to a reference box sized max(clip, both coded dims)
    // per axis first (320x320 for both variants below, so neither axis
    // downsamples whichever orientation the decoder produces). Both
    // orientations would reject or distort under coded-dim sizing.
    const variants = [
      {
        assetWidth: 240, assetHeight: 320, clipWidth: 320, clipHeight: 240,
        chain: 'scale=320:320:flags=bicubic,pad=390:352:16:16:color=black@0',
      },
      {
        assetWidth: 320, assetHeight: 240, clipWidth: 240, clipHeight: 320,
        chain: 'scale=320:320:flags=bicubic,pad=352:352:16:16:color=black@0',
      },
    ];
    for (const v of variants) {
      const project = projectWithMedia(
        [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: v.assetWidth, height: v.assetHeight }],
        [{
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
          x: 40, y: 30, width: v.clipWidth, height: v.clipHeight,
          anchorX: 25, anchorY: 20,
          motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        }],
      );
      const graph = build(project).find((arg) => arg.includes('perspective='))!;
      expect(graph).toContain(v.chain);
      expect(graph).toContain('sense=destination:interpolation=cubic:eval=frame');
      expect(graph).not.toContain('flags=bicubic:eval=frame');
    }
  });

  it('retains hi-res source detail in the constant-size reference (#68 review)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 3840, height: 2160 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 0, outPoint: 60, x: 0, y: 0, width: 1920, height: 1080,
        anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Reference per axis is max(clip, edge): width max(1920, 3840) = 3840
    // and height max(1080, 2160) = 2160 retain the full coded frame for
    // the scale-2 zoom; a clip-box reference would downsample to
    // 1920x1080 first and the perspective would only enlarge those pixels
    // (legacy scales from the full-res source).
    expect(graph).toContain('scale=3840:2160:flags=bicubic');
    expect(graph).not.toContain('scale=1920:1080');
  });

  it('bounds rotated delayed pads by the combined frozen radius (#68 review)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 3840, height: 2160 }],
      [{
        type: 'video', assetId: 'v', startFrame: 30, durationFrames: 30,
        inPoint: 0, outPoint: 30, x: 0, y: 0, width: 3840, height: 2160,
        anchorX: 1920, anchorY: 1080,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 60, value: 1.3 }],
        motionRot: [{ frame: 30, value: 0 }, { frame: 60, value: 90 }],
      }],
    );
    const args = buildFfmpegArgs(
      project,
      { outputPath: 'out.mp4', format: 'mp4', quality: 'normal' },
      8192, 8192, 30, 60,
    );
    const graph = args.find((arg) => arg.includes('trim='))!;
    // Frozen centre+warp share R_frozen*S_frozen: combined radius is
    // hypot(1.3*1920, 1080) = 2719.6, not centre+warp separately summed.
    // Extent right 1920+2719.6 -> pad 4640x3800 (~17.6M px), gated — not
    // the 8224x8224 canvas-capped square that tripped the 64M fallback.
    expect(graph).toContain('perspective=');
    expect(graph).toContain('pad=4640:3800:16:16:color=black@0');
    expect(graph).not.toContain('pad=8224:8224');
  });

  it('falls back to legacy when the capped pad box exceeds the pixel safety bound (#68 review)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 16384, height: 9000 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 0, outPoint: 60, x: 0, y: 0, width: 1920, height: 1080,
        anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('trim='))!;
    // Reference is 16384x9000, so even after the canvas cap the pad floor
    // is 16416x9032 (~148M pixels, over the 64M bound where the
    // perspective per-pixel table stays well under INT_MAX bytes). The
    // clip must stay on the legacy animating-scale path.
    expect(graph).toContain('flags=bicubic:eval=frame');
    expect(graph).not.toContain('perspective=');
  });

  it('bounds the pad box by both endpoints under negative extrapolated scale (#68 review)', () => {
    const scaleTrack = [
      { frame: 30, value: 1, easing: 'easeOut' as const },
      { frame: 60, value: 2 },
    ];
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 0, y: 0, width: 320, height: 240, anchorX: 300, anchorY: 20,
        motionScaleX: scaleTrack,
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // easeOut extrapolated to frame 0: n=-1, eased=-3, scale=-2. The
    // flipped rect spans x=260..900 at s=-2 (e(0)=900, e(320)=260), so
    // the signed endpoint bound must cover right extent 900 — a
    // magnitude-only bound sized from keyframes/fallback would stop at
    // the 352 reference floor and truncate the visible rect.
    expect(graph).toContain('scale=320:240:flags=bicubic,pad=900:272:16:16:color=black@0');
  });

  it('serializes rotated scale ratios at round-trip precision (#68 review)', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 3840, height: 2160 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        x: 0, y: 0, width: 320, height: 240, anchorX: 160, anchorY: 120, rotation: 45,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 30, value: 2 }],
      }],
    );
    const graph = build(project).find((arg) => arg.includes('perspective='))!;
    // Reference is 3840x2160, so ratios are 320/3840 and 240/2160. At
    // toFixed(6) the rounding error, amplified by frame coordinates and
    // animated scale, shifts the anchor by tens of pixels; round-trip
    // serialization keeps the graph exact.
    expect(graph).toContain(`${String(320 / 3840)}*(`);
    expect(graph).toContain(`${String(240 / 2160)}*(`);
    expect(graph).not.toContain('0.083333*(');
    expect(graph).not.toContain('0.111111*(');
  });

  it('expands custom-anchor rotation around the requested pivot', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0,
        x: 100, y: 50, rotation: 45, scaleX: 1.25, scaleY: 0.75,
        anchorX: 40, anchorY: 20,
      }],
    );
    const graph = build(project).find((arg) => arg.includes('trim='))!;
    expect(graph).toContain("ow='rotw((45.000000)*PI/180)'");
    expect(graph).toContain("oh='roth((45.000000)*PI/180)'");
    expect(graph).toContain('overlay_w/2');
    expect(graph).toContain('overlay_h/2');
    expect(graph).toContain('40.000000');
    expect(graph).toContain('20.000000');
    expect(graph).toContain('cos(');
    expect(graph).toContain('sin(');
  });

  it('multiplies media alpha at non-unit opacity and leaves audio eligibility unchanged', () => {
    const make = (opacity: number) => projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 },
        { id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 },
      ],
      [
        { type: 'video', assetId: 'v', startFrame: 0, opacity },
        { type: 'audio', assetId: 'a', trackId: 'a1', startFrame: 0 },
        { type: 'audio', assetId: 'a', trackId: 'a1', startFrame: 0, muted: true },
      ],
    );
    const half = build(make(0.5));
    const unity = build(make(1));
    const halfGraph = half.find((arg) => arg.includes('trim='))!;
    expect(halfGraph).toContain('colorchannelmixer=aa=0.5000');
    expect(halfGraph).not.toContain('[0:v]colorchannelmixer');
    expect(unity.find((arg) => arg.includes('trim='))!).not.toContain('colorchannelmixer=aa=');
    const maps = (args: string[]) => args.flatMap((arg, index) => (
      arg === '-map' ? [args[index + 1]!] : []
    ));
    expect(maps(half)).toEqual(maps(unity));
    expect(maps(half)).toEqual(['[vout]', '[a0]']);
  });

  it('emits a time-based alpha expression when opacityTrack is set, overriding static opacity', () => {
    const opacityTrack = [
      { frame: 0, value: 0, easing: 'easeInOut' as const },
      { frame: 30, value: 1 },
    ];
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, opacity: 1, fadeInFrames: 10,
        opacityTrack,
      }],
    );

    const graph = build(project).find((arg) => arg.includes('trim='))!;
    expect(graph).toContain("geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(");
    expect(graph).toContain('pow(');
    expect(graph).toContain(motionExpression(opacityTrack, 1 / 30, 'T')!);
    expect(graph).toContain('if(lte(T,1.000000)');
    expect(graph).toContain('fade=t=in');
    expect(graph).not.toContain('colorchannelmixer=aa=1.0000');
  });

  it('uses the absolute timeline clock for opacityTrack after a clip start shift', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 1800 }],
      [{
        type: 'video', assetId: 'v', startFrame: 300, durationFrames: 60,
        opacityTrack: [{ frame: 300, value: 0.2 }, { frame: 330, value: 0.8 }],
      }],
    );

    const graph = build(project).find((arg) => arg.includes('trim='))!;
    expect(graph).toContain('(T)+(10.000000)');
  });

  it('runs crop → chroma → grade/effects → edge mask → scale/rotate', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900, width: 1920, height: 1080 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0,
        crop: { left: 0.1, right: 0.1, top: 0, bottom: 0 },
        chromaKey: { keyColor: '#00ff00', tolerance: 0.2 },
        brightness: -0.15,
        blurRadius: 2,
        edgeRounding: 0.25,
        rotation: 45,
      }],
    );
    const media = build(project).find((arg) => arg.includes('trim=') && arg.includes('eq='))!;
    const cropAt = media.indexOf('crop=');
    const chromaAt = media.indexOf('colorkey=');
    const gradeAt = media.indexOf('eq=');
    const effectsAt = media.indexOf('gblur=');
    const edgeAt = media.indexOf("a=alpha(X,Y)");
    const scaleAt = media.indexOf('scale=');
    const rotateAt = media.indexOf('rotate=');
    // Deliberate order pin: this changed from the old scale → grade/effects →
    // rotate graph to match the active preview and upstream FrameRenderer.
    expect(cropAt).toBeLessThan(chromaAt);
    expect(chromaAt).toBeLessThan(gradeAt);
    expect(gradeAt).toBeLessThan(effectsAt);
    expect(effectsAt).toBeLessThan(edgeAt);
    expect(edgeAt).toBeLessThan(scaleAt);
    expect(scaleAt).toBeLessThan(rotateAt);
  });

  it('keeps a combined anchor/opacity/rotation/grade graph single and connected', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0,
        x: 80, y: 60, scaleX: 1.2, scaleY: 0.9,
        anchorX: 30, anchorY: 15, rotation: 30, opacity: 0.6,
        brightness: 0.1, blurRadius: 1, edgeSoftness: 0.2,
      }],
    );
    const graph = build(project).find((arg) => arg.includes('trim='))!;
    expect(graph).toContain('colorchannelmixer=aa=0.6000');
    expect(graph).toContain('rotw(');
    expect(graph).toContain('[v0scaled]');
    expect(graph).toContain("[0:v][v0scaled]overlay=");
    expect(graph.match(/\[v0scaled\]/g)).toHaveLength(2); // definition + one consumer
    expect(graph.match(/\[vout\]/g)).toHaveLength(1);
  });
});

describe('media geometry/order end to end (real ffmpeg)', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmpDir = '';
  let srcPath = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-media-geometry-export-'));
    srcPath = path.join(tmpDir, 'src.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=30',
      '-pix_fmt', 'yuv420p', srcPath,
    ]);
  }, REAL_PROCESS_TIMEOUT_MS);

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function realProject(overrides: Partial<Clip>): Project {
    const project = projectWithMedia(
      [{ id: 'v', path: srcPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240, ...overrides,
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    return project;
  }

  it('encodes a grade-only crop clip without changing the stream attachment', async () => {
    const outputPath = path.join(tmpDir, 'grade-only.mp4');
    const args = buildFfmpegArgs(
      realProject({ crop: { left: 0.1, right: 0.1, top: 0, bottom: 0 }, brightness: -0.15 }),
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph.indexOf('crop=')).toBeLessThan(graph.indexOf('eq='));
    await execFileAsync('ffmpeg', args);
    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);
  });

  it('encodes the combined custom-pivot/opacity/grade graph', async () => {
    const outputPath = path.join(tmpDir, 'combined.mp4');
    const args = buildFfmpegArgs(
      realProject({
        x: 40, y: 30, scaleX: 1.1, scaleY: 0.9,
        anchorX: 25, anchorY: 20, rotation: 30, opacity: 0.6,
        brightness: 0.1, blurRadius: 1, edgeRounding: 0.1,
      }),
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    await execFileAsync('ffmpeg', args);
    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);
  });

  it('encodes an animated custom pivot without freezing the rotate box', async () => {
    const outputPath = path.join(tmpDir, 'animated-combined.mp4');
    const args = buildFfmpegArgs(
      realProject({
        x: 40, y: 30, anchorX: 25, anchorY: 20, opacity: 0.7,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 60 }],
      }),
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    await execFileAsync('ffmpeg', args);
    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);
  });

  it('encodes animated scale+rotation+motionX at constant size (#65 PR-3)', async () => {
    const outputPath = path.join(tmpDir, 'animated-rot-motionx.mp4');
    const args = buildFfmpegArgs(
      realProject({
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 60 }],
        motionX: [{ frame: 0, value: 40 }, { frame: 30, value: 80 }],
      }),
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    const joined = args.join(' ');
    expect(joined).toContain('perspective=');
    expect(joined).not.toContain('rotate=');
    expect(joined).not.toContain('flags=bicubic:eval=frame');
    await execFileAsync('ffmpeg', args);
    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);
  });

  it('encodes animated scale+rotation at constant size with correct pixels (#65 PR-2)', async () => {
    // Solid red, frame 15: sx=1.1, sy=1, angle=45deg. Legacy affine dest
    // corners are approx (59.7,16.4), (308.6,265.3), (138.9,435),
    // (-110,186.1); anchor dest is (65,50) exactly. Sample (65,50) and
    // (100,200) (inverse-maps to source ~(144,101), well inside) expect
    // red; (10,10), (310,10), (200,20) inverse-map outside the rect.
    const solidPath = path.join(tmpDir, 'solid-red-rot.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-scale-rot.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionRot: [{ frame: 0, value: 0 }, { frame: 15, value: 45 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(
      project,
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    const joined = args.join(' ');
    expect(joined).toContain('perspective=');
    expect(joined).not.toContain('rotate=');
    expect(joined).not.toContain('flags=bicubic:eval=frame');
    await execFileAsync('ffmpeg', args);
    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);

    const rawPath = path.join(tmpDir, 'animated-scale-rot-frame15.raw');
    await execFileAsync('ffmpeg', [
      '-y', '-i', outputPath,
      '-vf', "select='eq(n,15)'", '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
    ]);
    const raw = await fs.readFile(rawPath);
    expect(raw.length).toBe(320 * 240 * 3);
    const pixelAt = (x: number, y: number) => {
      const off = (y * 320 + x) * 3;
      return { r: raw[off]!, g: raw[off + 1]!, b: raw[off + 2]! };
    };
    for (const [x, y] of [[65, 50], [100, 200]] as const) {
      const inside = pixelAt(x, y);
      expect(inside.r).toBeGreaterThan(150);
      expect(inside.r).toBeGreaterThan(inside.g + 80);
    }
    for (const [x, y] of [[10, 10], [310, 10], [200, 20]] as const) {
      expect(pixelAt(x, y).r).toBeLessThan(80);
    }
  });

  it('moves a constant-size clip with motionX between sampled frames (#65 PR-3)', async () => {
    const solidPath = path.join(tmpDir, 'solid-red-motion.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-motion.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
        motionX: [{ frame: 0, value: 40 }, { frame: 30, value: 120 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(
      project,
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    expect(args.join(' ')).toContain('perspective=');
    expect(args.join(' ')).not.toContain('flags=bicubic:eval=frame');
    await execFileAsync('ffmpeg', args);

    const pixelAtFrame = async (n: number, x: number, y: number) => {
      const rawPath = path.join(tmpDir, `animated-motion-frame${n}.raw`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath,
        '-vf', `select='eq(n,${n})'`, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
      ]);
      const raw = await fs.readFile(rawPath);
      return raw[(y * 320 + x) * 3]!;
    };
    // Frame 0: pos x=40, left edge 40. Frame 15: pos x=80, left edge 77.5.
    // The same pixel flips from inside the rect to the black canvas.
    expect(await pixelAtFrame(0, 50, 50)).toBeGreaterThan(150);
    expect(await pixelAtFrame(15, 50, 50)).toBeLessThan(80);
    expect(await pixelAtFrame(15, 90, 50)).toBeGreaterThan(150);
  });

  it('blends a constant-size warped clip over the layer below (#65 PR-3)', async () => {
    const grayPath = path.join(tmpDir, 'solid-gray.mp4');
    const redPath = path.join(tmpDir, 'solid-red-blend.mp4');
    for (const [src, file] of [[grayPath, 'gray'], [redPath, 'red']] as const) {
      await execFileAsync('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', `color=c=${file}:s=320x240:d=1:r=30`,
        '-pix_fmt', 'yuv420p', src,
      ]);
    }
    for (const mode of ['multiply', 'screen'] as const) {
      const outputPath = path.join(tmpDir, `animated-blend-${mode}.mp4`);
      const project = projectWithMedia(
        [
          { id: 'g', path: grayPath, type: 'video', duration: 30, width: 320, height: 240 },
          { id: 'r', path: redPath, type: 'video', duration: 30, width: 320, height: 240 },
        ],
        [
          {
            type: 'video', assetId: 'g', startFrame: 0, durationFrames: 30,
            inPoint: 0, outPoint: 30, width: 320, height: 240, x: 0, y: 0,
          },
          {
            type: 'video', assetId: 'r', startFrame: 0, durationFrames: 30,
            inPoint: 0, outPoint: 30, width: 320, height: 240,
            x: 40, y: 30, anchorX: 25, anchorY: 20, blendMode: mode,
            motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
          },
        ],
      );
      project.settings.width = 320;
      project.settings.height = 240;
      const args = buildFfmpegArgs(
        project,
        { outputPath, format: 'mp4', quality: 'draft' },
        320, 240, 30, 30,
      );
      const joined = args.join(' ');
      expect(joined).toContain('perspective=');
      expect(joined).toContain(`blend=all_mode='${mode}'`);
      expect(joined).not.toContain('flags=bicubic:eval=frame');
      await execFileAsync('ffmpeg', args);

      const rawPath = path.join(tmpDir, `animated-blend-${mode}-frame15.yuv`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath,
        '-vf', "select='eq(n,15)'", '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'yuv420p', rawPath,
      ]);
      const raw = await fs.readFile(rawPath);
      const lumaAt = (x: number, y: number) => raw[y * 320 + x]!;
      // The legacy blend graph blends in yuva420p plane space (overlay's
      // default output format), so even outside the top clip the layer's
      // gray rgb multiplies/screens against itself there. Gated output
      // must match that legacy equivalence (spike-verified identical
      // YUV at inside/outside samples for both modes), not ideal RGB
      // blend math. Frame 15 top rect starts at (37.5, 30).
      const outsideY = lumaAt(10, 10);
      const insideY = lumaAt(100, 100);
      if (mode === 'multiply') {
        // Y: outside ~62 (126*126/255), inside ~40 (126*76/255).
        expect(outsideY).toBeGreaterThan(40);
        expect(outsideY).toBeLessThan(85);
        expect(insideY).toBeLessThan(outsideY);
        expect(insideY).toBeGreaterThan(20);
      } else {
        // Y: outside ~190 (screen(126,126)), inside ~164 (screen(126,76)).
        expect(outsideY).toBeGreaterThan(165);
        expect(insideY).toBeGreaterThan(135);
        expect(insideY).toBeLessThan(outsideY);
      }
    }
  });

  it('lands motionX at the keyframed position for a clip starting at frame 30 (#68 review)', async () => {
    // Regression for the signed position time-var: the perspective chain
    // is PTS-reset and overlay framesync pairs local frame k with canvas
    // frame k, so at canvas frame 30 the displayed position must equal
    // the legacy canvas-clock value (motionX=40 at absolute frame 30).
    // Including clip.startFrame in the var would double-count it and
    // display x=100 here (spike-verified against the legacy graph).
    const solidPath = path.join(tmpDir, 'solid-red-motion30.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-motion30.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 30, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 45, value: 1.1 }],
        motionX: [{ frame: 30, value: 40 }, { frame: 90, value: 160 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(
      project,
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 60,
    );
    expect(args.join(' ')).toContain('((on-1)+(0))/30');
    expect(args.join(' ')).toContain('tpad=stop_mode=clone:stop_duration=2.066667');
    await execFileAsync('ffmpeg', args);

    const frameRedAt = async (frame: number, x: number, y: number) => {
      const rawPath = path.join(tmpDir, `animated-motion30-frame${frame}.raw`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath,
        '-vf', `select='eq(n,${frame})'`, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
      ]);
      const raw = await fs.readFile(rawPath);
      return raw[(y * 320 + x) * 3]!;
    };
    // First clip frame: content left edge is exactly x=40 (sx=1 there).
    expect(await frameRedAt(30, 50, 50)).toBeGreaterThan(150);
    expect(await frameRedAt(30, 10, 50)).toBeLessThan(80);
    // Frame 45 (motionX=70, sx=1.1): legacy keeps evaluating position on
    // the canvas clock, so the left edge is ~67.5 even after the
    // 30-frame secondary stream EOFs and its last frame repeats.
    expect(await frameRedAt(45, 60, 50)).toBeLessThan(80);
    expect(await frameRedAt(45, 90, 50)).toBeGreaterThan(150);
  });

  it('holds scale at the last real frame after secondary EOF on delayed clips (#68 review)', async () => {
    const solidPath = path.join(tmpDir, 'solid-red-delayed.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-delayed-scale.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 30, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 90, value: 2 }],
        motionX: [{ frame: 30, value: 40 }, { frame: 90, value: 160 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(project, { outputPath, format: 'mp4', quality: 'draft' }, 320, 240, 30, 60);
    await execFileAsync('ffmpeg', args);
    const redAtFrame = async (frame: number, x: number) => {
      const rawPath = path.join(tmpDir, `animated-delayed-scale-frame${frame}.raw`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath, '-vf', `select='eq(n,${frame})'`, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
      ]);
      const raw = await fs.readFile(rawPath);
      return raw[(50 * 320 + x) * 3]!;
    };
    // Legacy at canvas 30: left edge 40 (compensation scale = warp scale
    // at the first frame). Frozen-compensation would put it at ~27.9.
    expect(await redAtFrame(30, 35)).toBeLessThan(80);
    expect(await redAtFrame(30, 50)).toBeGreaterThan(150);
    // Canvas 45: warp scale holds at last real (abs 59: sx=89/60) but
    // anchor compensation evaluates on the canvas clock (abs 45:
    // sx=1.25), so left edge ~63.8. Frozen compensation would put it
    // at ~57.9; unclamped warp at ~51.3.
    expect(await redAtFrame(45, 60)).toBeLessThan(80);
    expect(await redAtFrame(45, 90)).toBeGreaterThan(150);
    // Canvas 59: both clocks reach abs 59, left edge ~85.9 either way.
    expect(await redAtFrame(59, 80)).toBeLessThan(80);
    expect(await redAtFrame(59, 110)).toBeGreaterThan(150);
  });

  it('holds scale/rotation at last real frame while anchor compensation follows canvas clock (#68 review)', async () => {
    const solidPath = path.join(tmpDir, 'solid-red-delayed-rot.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-delayed-rot.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 30, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 90, value: 2 }],
        motionX: [{ frame: 30, value: 40 }, { frame: 90, value: 160 }],
        motionRot: [{ frame: 30, value: 0 }, { frame: 90, value: 90 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(project, { outputPath, format: 'mp4', quality: 'draft' }, 320, 240, 30, 60);
    expect(args.join(' ')).toContain('perspective=');
    expect(args.join(' ')).not.toContain('rotate=');
    await execFileAsync('ffmpeg', args);
    const rawPath = path.join(tmpDir, 'animated-delayed-rot-frame45.raw');
    await execFileAsync('ffmpeg', [
      '-y', '-i', outputPath, '-vf', "select='eq(n,45)'", '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
    ]);
    const raw = await fs.readFile(rawPath);
    const redAt = (x: number, y: number) => raw[(y * 320 + x) * 3]!;
    // Canvas 45 via legacy affine (frozen warp sx=89/60, theta=43.5deg;
    // canvas compensation sx=1.25, theta=22.5deg): (215,90) is inside
    // the legacy rect but outside the frozen-compensation rect, and
    // (20,235) is the converse — both >32px from every edge.
    expect(redAt(215, 90)).toBeGreaterThan(150);
    expect(redAt(20, 235)).toBeLessThan(80);
  });

  it('holds fade alpha after secondary EOF on delayed clips (#68 review)', async () => {
    const solidPath = path.join(tmpDir, 'solid-red-delayed.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-delayed-fade.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 30, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20, fadeOutFrames: 1,
        motionScaleX: [{ frame: 30, value: 1 }, { frame: 45, value: 1.1 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(project, { outputPath, format: 'mp4', quality: 'draft' }, 320, 240, 30, 60);
    await execFileAsync('ffmpeg', args);
    const redAtFrame = async (frame: number, x: number) => {
      const rawPath = path.join(tmpDir, `animated-delayed-fade-frame${frame}.raw`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath, '-vf', `select='eq(n,${frame})'`, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
      ]);
      const raw = await fs.readFile(rawPath);
      return raw[(50 * 320 + x) * 3]!;
    };
    // fadeOutFrames=1: last real frame (local 29) is still opaque, and
    // legacy repeats it opaque. Clones through a post-tpad fade would
    // reach the fade end state (transparent) instead.
    expect(await redAtFrame(30, 100)).toBeGreaterThan(150);
    expect(await redAtFrame(45, 100)).toBeGreaterThan(150);
  });

  it('keeps moving after source EOF on frame-zero clips with short sources (#68 review)', async () => {
    const solidPath = path.join(tmpDir, 'solid-red-early-eof.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-early-eof.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 0, outPoint: 60, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 60, value: 2 }],
        motionX: [{ frame: 0, value: 40 }, { frame: 60, value: 160 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(project, { outputPath, format: 'mp4', quality: 'draft' }, 320, 240, 30, 60);
    expect(args.join(' ')).toContain('tpad=stop_mode=clone');
    await execFileAsync('ffmpeg', args);
    const redAtFrame = async (frame: number, x: number) => {
      const rawPath = path.join(tmpDir, `animated-early-eof-frame${frame}.raw`);
      await execFileAsync('ffmpeg', [
        '-y', '-i', outputPath, '-vf', `select='eq(n,${frame})'`, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
      ]);
      const raw = await fs.readFile(rawPath);
      return raw[(50 * 320 + x) * 3]!;
    };
    // Canvas 45: legacy left edge ~111.3 (pos130, canvas sx=1.75).
    // Frozen-compensation/no-clone would leave it at ~85.9.
    expect(await redAtFrame(45, 100)).toBeLessThan(80);
    expect(await redAtFrame(45, 120)).toBeGreaterThan(150);
    // Canvas 59: legacy left ~133.4 (pos158, sx~1.983).
    expect(await redAtFrame(59, 120)).toBeLessThan(80);
    expect(await redAtFrame(59, 150)).toBeGreaterThan(150);
  });

  it('passes the base through after EOF for delayed blend clips (no tpad) (#68 review)', async () => {
    const grayPath = path.join(tmpDir, 'solid-gray60.mp4');
    const redPath = path.join(tmpDir, 'solid-red-delayed-blend.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:d=2:r=30',
      '-pix_fmt', 'yuv420p', grayPath,
    ]);
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', redPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-delayed-blend.mp4');
    const project = projectWithMedia(
      [
        { id: 'g', path: grayPath, type: 'video', duration: 60, width: 320, height: 240 },
        { id: 'r', path: redPath, type: 'video', duration: 30, width: 320, height: 240 },
      ],
      [
        {
          type: 'video', assetId: 'g', startFrame: 0, durationFrames: 60,
          inPoint: 0, outPoint: 60, width: 320, height: 240, x: 0, y: 0,
        },
        {
          type: 'video', assetId: 'r', startFrame: 30, durationFrames: 30,
          inPoint: 0, outPoint: 30, width: 320, height: 240,
          x: 40, y: 30, anchorX: 25, anchorY: 20, blendMode: 'multiply',
          motionScaleX: [{ frame: 30, value: 1 }, { frame: 45, value: 1.1 }],
        },
      ],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(project, { outputPath, format: 'mp4', quality: 'draft' }, 320, 240, 30, 60);
    const joined = args.join(' ');
    expect(joined).toContain('perspective=');
    expect(joined).not.toContain('tpad=');
    await execFileAsync('ffmpeg', args);
    const rawPath = path.join(tmpDir, 'animated-delayed-blend-frame45.raw');
    await execFileAsync('ffmpeg', [
      '-y', '-i', outputPath, '-vf', "select='eq(n,45)'", '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
    ]);
    const raw = await fs.readFile(rawPath);
    const pixelAt = (x: number, y: number) => {
      const off = (y * 320 + x) * 3;
      return { r: raw[off]!, g: raw[off + 1]!, b: raw[off + 2]! };
    };
    // After secondary EOF the blend overlay passes its main input (the
    // transparent canvas) through, so inside the top clip's would-be
    // rect the pixel must equal the base-only pixel outside it — the
    // legacy eof_action=pass equivalence (the blend filter still
    // plane-blends the whole frame, as it does outside the rect too).
    const inside = pixelAt(100, 100);
    const outside = pixelAt(10, 10);
    expect(Math.abs(inside.r - outside.r)).toBeLessThanOrEqual(2);
    expect(Math.abs(inside.g - outside.g)).toBeLessThanOrEqual(2);
    expect(Math.abs(inside.b - outside.b)).toBeLessThanOrEqual(2);
    // And it is no longer the red top clip (which would be red-dominant).
    expect(inside.r).toBeLessThan(inside.g + 40);
  });

  it('encodes animated custom-anchor scale at constant size with correct pixels (#65)', async () => {
    // Mirror of the scale+rotate test above WITHOUT motionRot: this slice
    // must encode unskipped on hardened FFmpeg builds, and the warped
    // content must land on the legacy rect. Solid red source so the pixel
    // check is unambiguous; at frame 15 sx=1.1, sy=1 (static), so the rect
    // is x=40+25-25*1.1=37.5 .. 389.5, y=30+20-20*1=30 .. 270 (canvas-clipped).
    const solidPath = path.join(tmpDir, 'solid-red.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=1:r=30',
      '-pix_fmt', 'yuv420p', solidPath,
    ]);
    const outputPath = path.join(tmpDir, 'animated-scale.mp4');
    const project = projectWithMedia(
      [{ id: 'v', path: solidPath, type: 'video', duration: 30, width: 320, height: 240 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 30,
        inPoint: 0, outPoint: 30, width: 320, height: 240,
        x: 40, y: 30, anchorX: 25, anchorY: 20,
        motionScaleX: [{ frame: 0, value: 1 }, { frame: 15, value: 1.1 }],
      }],
    );
    project.settings.width = 320;
    project.settings.height = 240;
    const args = buildFfmpegArgs(
      project,
      { outputPath, format: 'mp4', quality: 'draft' },
      320, 240, 30, 30,
    );
    const joined = args.join(' ');
    expect(joined).toContain('perspective=');
    expect(joined).toContain('sense=destination');
    expect(joined).not.toContain('flags=bicubic:eval=frame');
    await execFileAsync('ffmpeg', args);
    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);

    const rawPath = path.join(tmpDir, 'animated-scale-frame15.raw');
    await execFileAsync('ffmpeg', [
      '-y', '-i', outputPath,
      '-vf', "select='eq(n,15)'", '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath,
    ]);
    const raw = await fs.readFile(rawPath);
    expect(raw.length).toBe(320 * 240 * 3);
    const pixelAt = (x: number, y: number) => {
      const off = (y * 320 + x) * 3;
      return { r: raw[off]!, g: raw[off + 1]!, b: raw[off + 2]! };
    };
    const inside = pixelAt(100, 100);
    expect(inside.r).toBeGreaterThan(150);
    expect(inside.r).toBeGreaterThan(inside.g + 80);
    expect(inside.r).toBeGreaterThan(inside.b + 80);
    expect(pixelAt(300, 220).r).toBeGreaterThan(150);
    // Above/left of the rect the canvas must stay black: this also guards
    // the perspective edge-clamp smear a margin-less pad would produce.
    for (const [x, y] of [[10, 10], [100, 10], [10, 100]] as const) {
      expect(pixelAt(x, y).r).toBeLessThan(80);
    }
  });
});

describe('LUT export (#157 LUTs)', () => {
  const LUT_3D = { path: 'C:\\luts\\warm.cube', intensity: 1, kind: '3d' as const, size: 33 };
  const LUT_1D = { path: 'C:\\luts\\flat.cube', intensity: 1, kind: '1d' as const, size: 1024 };

  function graphFor(clip: Partial<Clip>): string {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60, ...clip }],
    );
    return build(project).find((arg) => arg.includes('trim='))!;
  }

  it('emits lut3d/lut1d in the linear chain at full intensity', () => {
    const graph = graphFor({ lut: LUT_3D });
    expect(graph).toContain(`lut3d=file='C\\:\\\\luts\\\\warm.cube':interp=tetrahedral`);
    expect(graphFor({ lut: LUT_1D })).toContain(`lut1d=file='C\\:\\\\luts\\\\flat.cube':interp=linear`);
  });

  it('places the LUT after hue curves and before hue/invert', () => {
    const graph = graphFor({
      contrast: 1.2,
      hueCurves: { hueVsHue: [], hueVsSat: [{ x: 0, y: 0.8 }, { x: 0.15, y: 0.5 }], hueVsLum: [] },
      lut: LUT_3D,
      hueRotation: 20,
      invertColors: true,
    });
    const lutAt = graph.indexOf('lut3d=');
    expect(lutAt).toBeGreaterThan(-1);
    expect(graph.indexOf('lutrgb=')).toBe(-1);
    expect(graph.slice(lutAt)).toContain('hue=h=20.0');
    expect(graph.slice(lutAt)).toContain('negate');
    expect(graph.slice(0, lutAt)).toContain('eq=contrast=1.200000');
  });

  it('expands a partial intensity into a split/lut/blend graph at the same slot', () => {
    const graph = graphFor({ contrast: 1.2, lut: { ...LUT_3D, intensity: 0.5 }, hueRotation: 20 });
    // Pre-LUT filters run ahead of the split, hue rides the blended tail.
    expect(graph).toContain('eq=contrast=1.200000');
    expect(graph).toContain('[v0prelut]split[v0preA][v0preB]');
    expect(graph).toContain(`[v0preA]lut3d=file='C\\:\\\\luts\\\\warm.cube':interp=tetrahedral[v0lut]`);
    expect(graph).toContain(`[v0lut][v0preB]blend=all_mode='normal':all_opacity=0.5[v0blended]`);
    // Grade/effects now finish before the transform; the transform is the
    // final stage in the rejoined LUT branch (preview/upstream pipeline order).
    expect(graph).toContain("[v0blended]hue=h=20.0,scale='1920':'1080':flags=bicubic[v0scaled]");
    // No linear LUT filter leaks into the pre segment.
    expect(graph.split('[v0prelut]')[0]).not.toContain('lut3d=');
  });

  it('skips the LUT stage at zero intensity', () => {
    expect(graphFor({ lut: { ...LUT_3D, intensity: 0 } })).not.toContain('lut3d=');
  });
});

describe('Effects export (#157 subgroups)', () => {
  function fxGraph(clip: Partial<Clip>): string {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60, ...clip }],
    );
    return build(project).find((arg) => arg.includes('trim='))!;
  }

  it('emits blur, grain and vignette linearly after invert', () => {
    const graph = fxGraph({
      invertColors: true,
      blurRadius: 8,
      grain: { amount: 0.5, size: 1.5 },
      vignette: { amount: -0.5, midpoint: 0.5, roundness: 0, feather: 0.5 },
    });
    const negateAt = graph.indexOf('negate');
    const blurAt = graph.indexOf('gblur=sigma=8:planes=7');
    const grainAt = graph.indexOf('0.1031');
    const vigAt = graph.indexOf('(X-W/2)/max(W/2,1)');
    expect(blurAt).toBeGreaterThan(-1);
    expect(grainAt).toBeGreaterThan(-1);
    expect(vigAt).toBeGreaterThan(-1);
    // Canonical order: blur, then grain, then vignette — all behind invert.
    expect(negateAt).toBeLessThan(blurAt);
    expect(blurAt).toBeLessThan(grainAt);
    expect(grainAt).toBeLessThan(vigAt);
  });

  it('expands clarity into its split/blur/hstack/geq/crop graph at its slot', () => {
    const graph = fxGraph({ clarity: { clarity: 0.5, dehaze: 0 } });
    // Upstream's canonicalOrder puts detail.clarity after the grade and BEFORE
    // blur.*, and the graph must therefore precede any linear fx stage.
    expect(graph).toContain('[v0mid]split[v0claritySrc][v0clarityBlurIn]');
    expect(graph).toContain('hstack=inputs=2');
    expect(graph).toContain('r(X+W/2,Y)');
    expect(graph).toMatch(/crop=\d+:\d+:0:0\[v0clarified\]/);
    const clarityAt = graph.indexOf('hstack=inputs=2');
    expect(clarityAt).toBeGreaterThan(graph.indexOf('negate') - 1);
    // A clarity-only clip still reaches the graph branch rather than the
    // single-input chain, because the geq needs two frames.
    expect(graph).toContain('[v0clarified]');
  });

  it('runs clarity before the blur stage', () => {
    const graph = fxGraph({
      clarity: { clarity: 0.5, dehaze: 0 },
      blurRadius: 8,
    });
    const clarityAt = graph.indexOf('hstack=inputs=2');
    const blurAt = graph.indexOf('gblur=sigma=8:planes=7');
    expect(clarityAt).toBeGreaterThan(-1);
    expect(blurAt).toBeGreaterThan(-1);
    expect(clarityAt).toBeLessThan(blurAt);
  });

  it('omits identity effects and keeps ungraded clips clean', () => {
    const graph = fxGraph({ blurRadius: 0, vignette: { amount: 0, midpoint: 0.5, roundness: 0, feather: 0.5 } });
    expect(graph).not.toContain('gblur=');
    expect(graph).not.toContain('0.1031');
    expect(graph).not.toContain('W/2');
  });

  it('expands glow into a threshold/blur/scale/screen graph at its slot', () => {
    const graph = fxGraph({
      vignette: { amount: -0.5, midpoint: 0.5, roundness: 0, feather: 0.5 },
      glow: { intensity: 0.5, radius: 6, threshold: 0.3, warmth: 0 },
    });
    const vigAt = graph.indexOf('(X-W/2)/max(W/2,1)');
    expect(vigAt).toBeGreaterThan(-1);
    expect(graph).toContain('[v0mid]split[v0glowA][v0glowB]');
    expect(graph).toContain('gblur=sigma=6:planes=7');
    expect(graph).toContain("[v0glow][v0glowB]blend=all_mode='screen':c3_mode='normal':c3_opacity=0[v0glowed]");
    // The glow graph sits after the vignette stage.
    expect(graph.indexOf('[v0mid]split')).toBeGreaterThan(vigAt);
  });

  it('skips the glow blur step at radius 0, like the preview', () => {
    const graph = fxGraph({ glow: { intensity: 0.5, radius: 0, threshold: 0.3, warmth: 0 } });
    expect(graph).not.toContain('gblur=');
    expect(graph).toContain("blend=all_mode='screen'");
  });

  it('chains a partial LUT blend into the glow graph in slot order', () => {
    const graph = fxGraph({
      lut: { path: 'C:\\luts\\warm.cube', intensity: 0.5, kind: '3d', size: 2 },
      glow: { intensity: 0.5, radius: 6, threshold: 0.3, warmth: 0 },
    });
    const lutAt = graph.indexOf('lut3d=');
    const glowAt = graph.indexOf('[v0glowA]');
    expect(lutAt).toBeGreaterThan(-1);
    expect(glowAt).toBeGreaterThan(lutAt);
  });
});

describe('clip blend mode export (#98 / #203 / #213)', () => {
  function graphForBlendMode(mode: unknown): string {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60, blendMode: mode as BlendMode }],
    );
    const graph = build(project).find((arg) => arg.includes('trim='));
    expect(graph).toBeDefined();
    return graph!;
  }

  it('keeps absent and normal modes byte-identical and on the legacy overlay path', () => {
    const absent = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60 }],
    );
    const normal = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 900 }],
      [{ type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60, blendMode: 'normal' }],
    );

    expect(build(normal)).toEqual(build(absent));
    const graph = build(normal).find((arg) => arg.includes('trim='))!;
    expect(graph).toContain("[0:v][v0scaled]overlay=x='0':y='0'");
    expect(graph).not.toContain('blend=all_mode');
    expect(graph).not.toContain('split');
  });

  for (const mode of BLEND_MODES) {
    if (mode === 'normal') continue;
    it(`emits the shared FFmpeg mapping for ${mode}`, () => {
      const graph = graphForBlendMode(mode);
      expect(graph).toContain(`blend=all_mode='${FFMPEG_BLEND_MODES[mode]}'`);
      expect(graph).toContain('[0:v]split[v0blendBase][v0blendCanvas]');
      expect(graph).toContain('[v0blendBaseRgba][v0blendLayer]blend=');
      expect(graph).toContain('[v0blendTransparent][v0scaled]overlay=');
    });
  }

  it('does not put a muted audio clip or its blend mode in the video graph', () => {
    const project = projectWithMedia(
      [{ id: 'a', path: 'C:/media/a.mp3', type: 'audio', duration: 900 }],
      [{ type: 'audio', assetId: 'a', startFrame: 0, muted: true, blendMode: 'multiply' as BlendMode }],
    );
    const args = build(project);
    expect(args.some((arg) => arg.includes('blend=all_mode'))).toBe(false);
    expect(args.some((arg) => arg.includes('atrim'))).toBe(false);
  });

  it('blends layer B against A while keeping canvas input 0 first', () => {
    const project = projectWithMedia(
      [
        { id: 'a', path: 'C:/media/a.mp4', type: 'video', duration: 900 },
        { id: 'b', path: 'C:/media/b.mp4', type: 'video', duration: 900 },
      ],
      [
        { type: 'video', assetId: 'a', trackId: 'v1', startFrame: 0 },
        { type: 'video', assetId: 'b', trackId: 'v2', startFrame: 0, blendMode: 'multiply' },
      ],
    );
    project.timeline.tracks.push({
      id: 'v2', name: 'Video 2', type: 'video', locked: false,
      visible: true, syncLocked: false, order: 2,
    });

    const args = build(project);
    const graph = args.find((arg) => arg.includes('trim='))!;
    const inputs = args.filter((arg, index) => args[index - 1] === '-i');
    expect(inputs[0]).toContain('color=c=black');
    expect(inputs.slice(1)).toEqual(['C:/media/a.mp4', 'C:/media/b.mp4']);
    // B blends with A's accumulated v0out, not the blank 0:v canvas.
    expect(graph).toContain('[v0out]split[v1blendBase][v1blendCanvas]');
    expect(graph).toContain('[v1blendBaseRgba][v1blendLayer]blend=all_mode=\'multiply\'');
    expect(graph).toContain('[v1blendTransparent][v1scaled]overlay=');
  });

  it('falls back to the ordinary overlay for an unknown persisted mode', () => {
    expect(() => graphForBlendMode('legacy-unknown-mode')).not.toThrow();
    const graph = graphForBlendMode('legacy-unknown-mode');
    expect(graph).toContain("[0:v][v0scaled]overlay=x='0':y='0'");
    expect(graph).not.toContain('blend=all_mode');
    expect(graph).not.toContain('split');
  });
});

describe('constant clip speed export', () => {
  const FPS = 30;

  function buildSpeed(
    project: Project,
    totalFrames = 60,
    range?: { start: number; end: number },
  ): string[] {
    return buildFfmpegArgs(
      project,
      {
        outputPath: 'out.mp4',
        format: 'mp4',
        quality: 'normal',
        ...(range ? { range } : {}),
      },
      1920,
      1080,
      FPS,
      totalFrames,
    );
  }

  function graphOf(args: string[]): string {
    const index = args.indexOf('-filter_complex');
    expect(index).toBeGreaterThanOrEqual(0);
    return args[index + 1] ?? '';
  }

  it('emits a video setpts speed filter and scales the source window for 2x', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 15, outPoint: 135, speed: 2,
      }],
    );
    const clip = project.timeline.clips[0]!;
    const expectedWindow = clipTrimSeconds(clip, FPS);
    const args = buildSpeed(project);
    const graph = graphOf(args);

    expect(graph).toContain(
      `trim=start=${expectedWindow.start.toFixed(4)}:end=${expectedWindow.end.toFixed(4)}`,
    );
    expect(graph).toContain('setpts=(PTS-STARTPTS)/2.000000');
    expect(graph).toContain("enable='between(t,0.0000,2.0000)'");
    expect(args[args.indexOf('-t') + 1]).toBe('2.0000');
  });

  it('keeps absent and unit speed byte-identical to the pre-speed args', () => {
    const absent = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 15, outPoint: 75,
      }],
    );
    const unit = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 15, outPoint: 75, speed: 1,
      }],
    );

    const absentArgs = buildSpeed(absent);
    const unitArgs = buildSpeed(unit);
    expect(unitArgs).toEqual(absentArgs);
    expect(graphOf(unitArgs)).not.toContain('setpts=(PTS-STARTPTS)/');
    expect(graphOf(unitArgs)).not.toContain('atempo=');
  });

  it('emits the 0.5x filter without exhausting the source window', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 30, outPoint: 60, speed: 0.5,
      }],
    );
    const clip = project.timeline.clips[0]!;
    const sourceWindow = clipTrimSeconds(clip, FPS);
    const sourceDuration = sourceWindow.end - sourceWindow.start;
    const timelineDuration = projectFramesToSeconds(clip.durationFrames, FPS);
    expect(sourceDuration / effectiveSpeed(clip.speed)).toBeCloseTo(timelineDuration, 6);
    expect(sourceWindow.end).toBeLessThan(10);

    const args = buildSpeed(project);
    const graph = graphOf(args);
    expect(graph).toContain(
      `trim=start=${sourceWindow.start.toFixed(4)}:end=${sourceWindow.end.toFixed(4)}`,
    );
    expect(graph).toContain('setpts=(PTS-STARTPTS)/0.500000');
    expect(args[args.indexOf('-t') + 1]).toBe('2.0000');
  });

  it('applies the same speed to linked video and audio partners', () => {
    const project = projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 },
        { id: 'a', path: 'C:/media/a.wav', type: 'audio', duration: 300 },
      ],
      [
        {
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
          inPoint: 0, outPoint: 120, speed: 2, linkGroupId: 'av',
        },
        {
          type: 'audio', assetId: 'a', trackId: 'a1', startFrame: 0,
          durationFrames: 60, inPoint: 0, outPoint: 120, speed: 2, linkGroupId: 'av',
        },
      ],
    );

    const graph = graphOf(buildSpeed(project));
    expect(graph).toContain('setpts=(PTS-STARTPTS)/2.000000');
    expect(graph).toContain('asetpts=PTS-STARTPTS,atempo=2.000000');
  });

  it('keeps absolute motion and volume keyframes on the post-speed timeline clock', () => {
    const motionRot = [{ frame: 90, value: 0 }, { frame: 120, value: 90 }];
    const volumeDb = [{ frame: 90, value: 0 }, { frame: 120, value: -60 }];
    const project = projectWithMedia(
      [
        { id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 },
        { id: 'a', path: 'C:/media/a.wav', type: 'audio', duration: 300 },
      ],
      [
        {
          type: 'video', assetId: 'v', startFrame: 90, durationFrames: 60,
          inPoint: 0, outPoint: 120, speed: 2, motionRot,
        },
        {
          type: 'audio', assetId: 'a', trackId: 'a1', startFrame: 90,
          durationFrames: 60, inPoint: 0, outPoint: 120, speed: 2, volumeDb,
        },
      ],
    );

    const graph = graphOf(buildSpeed(project, 150));
    expect(graph).toContain(motionExpression(motionRot, 1 / FPS, '(t)+(3.000000)')!);
    expect(graph).toContain(volumeFilterExpression(volumeDb, FPS, 90)!);
  });

  it('shifts a ranged speed clip source window by the effective speed', () => {
    const project = projectWithMedia(
      [{ id: 'v', path: 'C:/media/v.mp4', type: 'video', duration: 300 }],
      [{
        type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
        inPoint: 0, outPoint: 120, speed: 2,
      }],
    );

    const graph = graphOf(buildSpeed(project, 30, { start: 15, end: 45 }));
    expect(graph).toContain('trim=start=1.0000:end=3.0000');
    expect(graph).toContain('setpts=(PTS-STARTPTS)/2.000000');
  });

  it.each([0.5, 2])('round-trips a %sx clip to the timeline duration', async (speed) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-speed-export-'));
    const sourcePath = path.join(tmpDir, 'source.mp4');
    const outputPath = path.join(tmpDir, 'speed.mp4');
    const sourceFrames = Math.round(60 * speed);
    try {
      await execFileAsync('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', `testsrc=duration=${2 * speed}:size=64x64:rate=30`,
        '-pix_fmt', 'yuv420p', sourcePath,
      ]);
      const project = projectWithMedia(
        [{ id: 'v', path: sourcePath, type: 'video', duration: sourceFrames, width: 64, height: 64 }],
        [{
          type: 'video', assetId: 'v', startFrame: 0, durationFrames: 60,
          inPoint: 0, outPoint: sourceFrames, speed, width: 64, height: 64,
        }],
      );
      project.settings.width = 64;
      project.settings.height = 64;
      const args = buildFfmpegArgs(
        project,
        { outputPath, format: 'mp4', quality: 'draft' },
        64, 64, FPS, 60,
      );
      await execFileAsync('ffmpeg', args);
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', outputPath,
      ]);
      expect(Number(stdout.trim())).toBeCloseTo(2, 1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, REAL_PROCESS_TIMEOUT_MS);
});

it('fades the audible part of an audio clip placed after timeline zero', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'palmier-audio-fades-'));
  try {
    const sourcePath = path.join(dir, 'tone.wav');
    const outputPath = path.join(dir, 'export.m4a');
    // A one-second mono PCM WAV avoids a third FFmpeg startup on Windows CI.
    // The steady 1 kHz tone gives every 40 ms RMS window 40 complete cycles.
    const sampleRate = 48_000;
    const dataSize = sampleRate * 2;
    const wav = Buffer.alloc(44 + dataSize);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + dataSize, 4);
    wav.write('WAVE', 8);
    wav.write('fmt ', 12);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < sampleRate; i++) {
      wav.writeInt16LE(Math.round(8192 * Math.sin(2 * Math.PI * i / 48)), 44 + i * 2);
    }
    await fs.writeFile(sourcePath, wav);
    const project = projectWithMedia(
      [{ id: 'a', path: sourcePath, type: 'audio', duration: 30 }],
      [{ type: 'audio', assetId: 'a', trackId: 'a1', startFrame: 30, durationFrames: 30,
        inPoint: 0, outPoint: 30, fadeInFrames: 6, fadeOutFrames: 6 }],
    );
    // Bound both subprocesses independently so a timeout reports the actual
    // FFmpeg command rather than leaving work running after Vitest times out.
    await execFileAsync('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '1',
      ...buildFfmpegArgs(project, { outputPath, format: 'audio', quality: 'normal' }, 64, 64, 30, 60),
    ], { timeout: REAL_PROCESS_TIMEOUT_MS });
    const { stdout: pcm } = await execFileAsync('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', outputPath,
      '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1',
    ], { encoding: 'buffer', timeout: REAL_PROCESS_TIMEOUT_MS });
    // Measure 40 ms windows away from the ends of the clip.
    const rms = (startMs: number) => {
      let squares = 0;
      for (let i = 0; i < 1920; i++) squares += pcm.readInt16LE((startMs * 48 + i) * 2) ** 2;
      return Math.sqrt(squares / 1920);
    };
    const plateau = rms(1450);
    expect(plateau).toBeGreaterThan(100);
    expect(rms(500)).toBeLessThan(plateau * 0.01);
    for (const window of [1040, 1920]) {
      // Both windows centre 60 ms into a 200 ms linear ramp (30% gain).
      expect(rms(window)).toBeGreaterThan(plateau * 0.12);
      expect(rms(window)).toBeLessThan(plateau * 0.55);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 2 * REAL_PROCESS_TIMEOUT_MS + 5_000);
