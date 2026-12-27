/**
 * Pure FFmpeg export argument builder (upstream PR #546).
 *
 * Split out of main/media/exporter.ts so the graph construction is unit-testable
 * without Electron. One behavioral change against the pre-consolidation
 * builder: each unique source path becomes exactly ONE `-i` input, shared by
 * every clip referencing it — previously N clips from one source spawned N
 * full decodes. FFmpeg fans a single input out to multiple filter chains, so
 * per-clip trim/scale/overlay semantics are unchanged; audio `-map`s likewise
 * address the consolidated index.
 *
 * Input 0 is always the blank canvas; source inputs start at 1 in first-use
 * order across the sorted video clips, then the audio clips. Audio-only
 * exports have no canvas, so their sources start at 0 instead.
 */

import type { Project, Clip } from '../../shared/types/project';
import {
  DEFAULT_BLEND_MODE,
  FFMPEG_BLEND_MODES,
  isBlendMode,
} from '../../shared/types/blend-mode';
import {
  assetDurationSeconds,
  clampSourceSeconds,
  clipTrimSeconds,
  effectiveSpeed,
} from '../../shared/media/source-time';
import { selectExportClips } from '../../shared/media/export-eligibility';
import {
  escapeDrawtext,
  drawtextStyleParams,
  drawtextTitlePosition,
  titleAnchorXPx,
  applyTitleFontCase,
  isAdvancedTitle,
  hasTitleTextAnimation,
  titleTextAnimationOf,
  peakTitleTextScale,
  titleFontSizeExpression,
} from '../../shared/editor/title';
import { colorGradeOf, toFfmpegColorChain, toFfmpegPostLutChain, toFfmpegPreLutChain } from '../../shared/editor/color-grade';
import {
  effectsOf,
  toFfmpegBlurFilter,
  toFfmpegClarityFilters,
  toFfmpegGlowBlendFilter,
  toFfmpegGlowScaleFilter,
  toFfmpegGlowThresholdFilter,
  toFfmpegGrainFilter,
  toFfmpegVignetteFilter,
} from '../../shared/editor/effects';
import { toFfmpegLutFilter } from '../../shared/editor/lut';
import { ffmpegPanFilter, clampPan } from '../../shared/audio/pan';
import { isCropped, cropRect } from '../../shared/media/source-crop';
import { motionExpression, normalizeEasing, type MotionPoint } from '../../shared/media/motion';
import { hasEdgeEffects, buildEdgeGeqExpr } from '../../shared/editor/edge-effects';
import { chromaKeyOf, buildChromaKeyFilterChain } from '../../shared/editor/chroma-key';
import { volumeFilterExpression } from '../../shared/audio/volume-keyframes';
import { eqOf, eqFilterChain } from '../../shared/audio/eq';
import { compressorOf, buildCompressorFilter } from '../../shared/audio/compressor';
import { noiseReductionOf, buildDenoiseFilter } from '../../shared/audio/denoise';
import { resolveRenderTimeline } from '../../shared/editor/compound';

/**
 * Text animation presets play through segment bakes (one PNG per
 * constant-state segment, composited below with enable windows).
 * This warning fires only on routes that reach a title WITHOUT
 * segment entries -- drawtext, the single static bake, and callers
 * that cannot bake at all (the agent/main export path): a preset
 * title there exports as one static frame, so report the loss
 * instead of silently flattening it. Presets deliberately stay out
 * of isAdvancedTitle so the single-bake gate never implies they
 * animate; the segment planner is the separate eligibility path.
 */
function pushTextAnimationWarning(warnings: string[] | undefined, clip: Clip): void {
  if (!hasTitleTextAnimation(clip)) return;
  const preset = titleTextAnimationOf(clip).preset;
  warnings?.push(
    `Title clip "${clip.label ?? clip.id}" carries the "${preset}" text animation preset; `
    + 'this export renders the title as one static frame, so the animation does not play. '
    + 'Export it from the delivery panel, which segment-bakes animated presets.',
  );
}

export interface ExportArgOptions {
  outputPath: string;
  format: 'mp4' | 'mov' | 'webm' | 'audio';
  quality: 'draft' | 'normal' | 'high';
  /** Timeline range export: only frames in [start, end) are rendered. */
  range?: { start: number; end: number };
  /**
   * Renderer-baked layers (#525/#529, plus shape boxes), keyed by clip id.
   * A listed clip composites from its PNG instead of drawtext; an advanced
   * clip without an entry degrades to drawtext color styling rather than
   * failing the export, while a shape without an entry is skipped (vector
   * shapes have no filter-graph fallback). Both losses are reported through
   * `warnings` — a silent drop is a defect, not a fallback.
   */
  bakedTitles?: ReadonlyArray<{
    clipId: string;
    path: string;
    /**
     * Animated text size (#539): the titleTextScaleAt factor the PNG was
     * baked at (delivery panel: the clip's peak factor, so export only
     * ever warps DOWN from a supersampled raster). Absent = baked at the
     * static size (factor 1); a growing title then scales its static
     * raster up and the shortfall is reported through warnings.
     */
    bakeTextScale?: number;
    /**
     * Peak-bake raster geometry when the bake canvas is larger than the
     * export canvas (glyphs at peak may overflow the frame yet be visible
     * warped down; the panel pads about the clip centre by peak/min,
     * capped). bakeWidth/bakeHeight are the PNG dimensions and
     * bakePadLeft/bakePadTop the export canvas origin inside it. Absent =
     * a full-canvas export-size bake at the origin.
     */
    bakeWidth?: number;
    bakeHeight?: number;
    bakePadLeft?: number;
    bakePadTop?: number;
    /**
     * Segment bake window, absolute timeline frames [start, end): one
     * PNG per constant-state preset segment (the delivery panel plans
     * relative segments via titleTextAnimationExportSegments, then
     * stamps absolute windows). Absolute frames keep ranged exports
     * aligned -- the graph subtracts the range start, like the motion
     * tracks -- including ranges that trim a clip's head. Multiple
     * entries may share a clipId when segmented; absent fields keep
     * the single-bake entry.
     */
    segmentStartFrame?: number;
    segmentEndFrame?: number;
  }>;
  /**
   * HDR delivery profile (upstream #59): absent/'sdr' keeps the Rec.709
   * 8-bit path byte-identical; 'hlg'/'pq' enable the HEVC Main10 +
   * BT.2020 conversion/tags. Validated strictly via parseHdrProfile.
   */
  hdr?: HdrProfile;
}

/**
 * Project the eligible clip list into a timeline range: clips are clipped to
 * the span, source In/Out shifted by effectiveSpeed for partial overlaps, and
 * start frames rebased so the range begins at frame zero.
 */
function projectClipsIntoRange(
  clips: Clip[],
  range: { start: number; end: number },
): Clip[] {
  const out: Clip[] = [];
  for (const clip of clips) {
    const overlapStart = Math.max(clip.startFrame, range.start);
    const overlapEnd = Math.min(clip.startFrame + clip.durationFrames, range.end);
    if (overlapEnd <= overlapStart) continue;
    const speed = effectiveSpeed(clip.speed);
    const sourceOffset = (overlapStart - clip.startFrame) * speed;
    const localDuration = overlapEnd - overlapStart;
    out.push({
      ...clip,
      startFrame: overlapStart - range.start,
      durationFrames: localDuration,
      inPoint: clip.inPoint + sourceOffset,
      outPoint: clip.inPoint + sourceOffset + localDuration * speed,
    });
  }
  return out;
}

// ── Hardware encoders (R2 capability detection) ────────────────────────────

export type HwEncoder = 'x264' | 'nvenc' | 'qsv' | 'amf';

// ─── HDR export (upstream #59) ─────────────────────────────────────────────────

/**
 * HDR delivery profile on the export contract (upstream #59). Absent or
 * `'sdr'` is the unchanged Rec.709 8-bit passthrough; `'hlg'`/`'pq'` switch
 * the video codec to HEVC Main10 (yuv420p10le), convert the composited SDR
 * BT.709 frames to BT.2020 with the chosen transfer at the very end of the
 * shared filter graph, and tag the output (bt2020 / arib-std-b67 |
 * smpte2084 / bt2020nc). Mirrors upstream's HDRVideoExporter contract: an
 * SDR working space converted per frame to HLG — never a tag-only relabel.
 */
export type HdrProfile = 'sdr' | 'hlg' | 'pq';

/**
 * Strict parse at the argument-builder boundary: `undefined` means the SDR
 * default, anything else must already be a known profile. A present-but-
 * invalid value refuses loudly here (the agent schema is a zod enum and the
 * dialog restores only known values, so this only fires for hand-edited IPC
 * payloads or history records) — an encoder is never silently downgraded to
 * SDR after claiming HDR.
 */
export function parseHdrProfile(value: unknown): HdrProfile {
  if (value === undefined) return 'sdr';
  if (value === 'sdr' || value === 'hlg' || value === 'pq') return value;
  throw new Error(
    `Invalid HDR profile ${JSON.stringify(value)} — expected "hlg", "pq", or "sdr".`,
  );
}

/** FFmpeg transfer-characteristic name for an HDR profile. */
function hdrTransferTag(hdr: Exclude<HdrProfile, 'sdr'>): string {
  return hdr === 'hlg' ? 'arib-std-b67' : 'smpte2084';
}

/** Six-decimal speed spelling for FFmpeg's time-based filter expressions. */
function ffmpegSpeed(speed: number): string {
  return speed.toFixed(6);
}

/**
 * Audio tempo filter for a non-unit clip speed. `atempo` accepts 0.5–100, so
 * the model's lower bound (0.25) is expressed as two stages rather than an
 * invalid single filter. The 0.5 and 2 cases remain one filter each.
 */
function ffmpegAudioSpeed(speed: number): string {
  if (speed >= 0.5) return `atempo=${ffmpegSpeed(speed)}`;
  return `atempo=0.500000,atempo=${ffmpegSpeed(speed / 0.5)}`;
}

/** Display names for hardware-encoder refusal messages. */
const HW_NAMES: Record<HwEncoder, string> = {
  x264: 'Software (x264)',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel QSV',
  amf: 'AMD AMF',
};

/**
 * HEVC Main10 codec args for an HDR export — the FFmpeg equivalent of
 * upstream's "HEVC 10-bit HDR" codec slot, carrying MP4 and MOV alike.
 * Quality maps to the same CRF tiers the SDR MP4 path uses; `hvc1` is the
 * QuickTime-compatible HEVC sample entry (FFmpeg otherwise defaults to
 * `hev1`, which QuickTime/Windows players may refuse).
 */
export function hdrVideoCodecArgs(quality: 'draft' | 'normal' | 'high'): string[] {
  const tier = quality === 'high'
    ? ['-preset', 'slow', '-crf', '16']
    : quality === 'draft'
      ? ['-preset', 'ultrafast', '-crf', '28']
      : ['-preset', 'medium', '-crf', '20'];
  return ['-c:v', 'libx265', ...tier, '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1'];
}

/** Output color-tag args for an HDR profile; SDR emits none (unchanged path). */
export function hdrColorTagArgs(hdr: Exclude<HdrProfile, 'sdr'>): string[] {
  return [
    '-color_primaries', 'bt2020',
    '-color_trc', hdrTransferTag(hdr),
    '-colorspace', 'bt2020nc',
  ];
}

/**
 * Final HDR conversion stage, appended after every clip/overlay/drawtext
 * chain so the SDR-graded composite (the graph's 8-bit BT.709 working space,
 * same space preview and grade run in) is converted to BT.2020 with the
 * chosen transfer exactly once — the FFmpeg analogue of upstream's CoreImage
 * 709→HLG render. `colorspace` cannot express HLG/PQ transfers, so this uses
 * zscale (libzimg); the encoder then receives yuv420p10le via -pix_fmt.
 */
function hdrFilterStage(hdr: Exclude<HdrProfile, 'sdr'>, inputLabel: string): string {
  return `${inputLabel}zscale=range=limited`
    + ':primariesin=bt709:transferin=bt709:matrixin=bt709'
    + `:primaries=bt2020:transfer=${hdrTransferTag(hdr)}:matrix=bt2020nc`
    + ',format=yuv420p10le[vhdr]';
}

/** Bitrate tiers for hardware encoders, which lack x264-style CRF tiers. */
const HW_BITRATE_K: Record<'draft' | 'normal' | 'high', string> = {
  draft: '8M',
  normal: '16M',
  high: '30M',
};

/**
 * Video codec arguments for an MP4 export under a chosen encoder.
 *
 * MOV/ProRes and WebM/VP9 have no hardware path here and fall through to
 * their software presets regardless of `hw` -- callers should disable the
 * selector for those formats.
 */
export function videoCodecArgs(
  format: 'mp4' | 'mov' | 'webm' | 'audio',
  quality: 'draft' | 'normal' | 'high',
  hw: HwEncoder = 'x264',
): string[] {
  if (format === 'audio') return [];
  if (format !== 'mp4' || hw === 'x264') {
    return PRESETS[format]?.[quality] ?? PRESETS.mp4[quality];
  }
  const bitrate = HW_BITRATE_K[quality];
  switch (hw) {
    case 'nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', quality === 'high' ? '21' : quality === 'normal' ? '24' : '27', '-b:v', '0'];
    case 'qsv':
      return ['-c:v', 'h264_qsv', '-preset', quality === 'high' ? 'veryslow' : quality === 'normal' ? 'medium' : 'veryfast', '-global_quality', quality === 'high' ? '22' : quality === 'normal' ? '25' : '28'];
    case 'amf':
      return ['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', quality === 'high' ? 'quality' : quality === 'normal' ? 'balanced' : 'speed', '-b:v', bitrate];
  }
}

const PRESETS: Record<string, Record<string, string[]>> = {
  audio: {}, // audio-only exports use the shared -c:a flags below
  mp4: {
    draft: ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28'],
    normal: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20'],
    high: ['-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-profile:v', 'high', '-level', '5.1'],
  },
  mov: {
    draft: ['-c:v', 'prores_ks', '-profile:v', '0'], // ProRes Proxy
    normal: ['-c:v', 'prores_ks', '-profile:v', '2'], // ProRes LT
    high: ['-c:v', 'prores_ks', '-profile:v', '3'], // ProRes HQ
  },
  webm: {
    draft: ['-c:v', 'libvpx-vp9', '-crf', '35', '-b:v', '0', '-deadline', 'realtime'],
    normal: ['-c:v', 'libvpx-vp9', '-crf', '28', '-b:v', '0', '-deadline', 'good'],
    high: ['-c:v', 'libvpx-vp9', '-crf', '20', '-b:v', '0', '-deadline', 'best'],
  },
};

/** Build the complete FFmpeg argument list for one export. */
export function buildFfmpegArgs(
  project: Project,
  options: ExportArgOptions & { hw?: HwEncoder },
  width: number,
  height: number,
  fps: number,
  totalFrames: number,
  /**
   * Layers this graph could not render faithfully. Every entry names the clip
   * and the styling it lost, so a caller that cannot bake (the agent/MCP
   * export path) reports the shortfall instead of shipping a silently
   * incomplete render. Omitted by callers that have nowhere to report.
   */
  warnings?: string[],
): string[] {
  const { outputPath } = options;
  // HDR (#59) validates first so an invalid profile refuses before any graph
  // work; combos that cannot honestly deliver 10-bit refuse below.
  const hdr = parseHdrProfile(options.hdr);
  // Compound clips expand to ordinary clips with composed transforms FIRST,
  // so eligibility, layering, trim/motion mapping, and the audio mix below
  // all run on one flat shape — identical to preview (shared resolution).
  // Motion/volumeDb keyframes arrive already rebased to absolute frames, so
  // the range shift below applies to them exactly like stored tracks.
  project = { ...project, timeline: resolveRenderTimeline(project) };
  // Same eligibility list as the extent calculation: a muted audio clip must
  // produce no input and no -map at all (upstream #544), not a zero-gain
  // stream some muxers choke on.
  let eligible = selectExportClips(project);
  let total = totalFrames;
  if (options.range) {
    if (options.range.end <= options.range.start) {
      throw new Error('Export range end must be greater than start.');
    }
    eligible = projectClipsIntoRange(eligible, options.range);
    total = options.range.end - options.range.start;
  }
  const duration = total / fps;

  // Sort clips by track order for proper layering.
  const sortedClips = [...eligible].sort((a, b) => {
    const trackA = project.timeline.tracks.find((t) => t.id === a.trackId);
    const trackB = project.timeline.tracks.find((t) => t.id === b.trackId);
    return (trackA?.order || 0) - (trackB?.order || 0);
  });

  const videoClips = options.format === 'audio' ? [] : sortedClips.filter((c) => c.type !== 'audio');
  const audioClips = sortedClips.filter((c) => c.type === 'audio');
  const audioOnly = options.format === 'audio';

  // One input per unique source path, in first-use order (#546). Baked title
  // PNGs join the same registry but stream as looping stills, so overlay/
  // blend nodes fed from them never end before the canvas does.
  const inputIndexByPath = new Map<string, number>();
  const inputPreFlagsByPath = new Map<string, string[]>();
  const inputIndexFor = (assetPath: string): number => {
    const existing = inputIndexByPath.get(assetPath);
    if (existing !== undefined) return existing;
    // Video exports reserve input 0 for the canvas; audio-only has none, so
    // its sources must start at 0 or the graph's [0:a] references dangle.
    const index = (audioOnly ? 0 : 1) + inputIndexByPath.size;
    inputIndexByPath.set(assetPath, index);
    return index;
  };
  const inputIndexForStill = (assetPath: string): number => {
    const index = inputIndexFor(assetPath);
    if (!inputPreFlagsByPath.has(assetPath)) inputPreFlagsByPath.set(assetPath, ['-loop', '1']);
    return index;
  };
  const assetOf = (clip: Clip) => project.media.find((m) => m.id === clip.assetId);

  // Baked layers keyed by clip id. A clip normally has one entry (the
  // single static bake); a segment-baked preset title has one entry per
  // constant-state segment, all sharing the clip id.
  const bakedEntriesByClipId = new Map<string, NonNullable<ExportArgOptions['bakedTitles']>[number][]>();
  for (const entry of options.bakedTitles ?? []) {
    const list = bakedEntriesByClipId.get(entry.clipId);
    if (list) list.push(entry);
    else bakedEntriesByClipId.set(entry.clipId, [entry]);
  }
  // Valid segment entries for a clip, in supply order. Inverted fill is
  // excluded: its difference blend has no per-segment enable window, so
  // chained segment silhouettes would difference-blend more than once.
  const validSegmentEntriesOf = (clip: Clip): Array<{ path: string; segmentStartFrame: number; segmentEndFrame: number }> => {
    if (clip.type !== 'title' || clip.titleFillMode === 'inverted') return [];
    return (bakedEntriesByClipId.get(clip.id) ?? []).flatMap((entry) => (
      typeof entry.segmentStartFrame === 'number' && Number.isFinite(entry.segmentStartFrame)
      && typeof entry.segmentEndFrame === 'number' && Number.isFinite(entry.segmentEndFrame)
      && entry.segmentStartFrame >= 0 && entry.segmentEndFrame > entry.segmentStartFrame
        ? [{ path: entry.path, segmentStartFrame: entry.segmentStartFrame, segmentEndFrame: entry.segmentEndFrame }]
        : []
    ));
  };

  // Windows argv budget for segment inputs. The spawn prep moves only
  // the filter graph to a file (ffmpeg-spawn-args.ts, 30,000-char
  // budget under the 32,767 CreateProcess cap); every input path still
  // rides argv, and a few hundred segment PNGs at user-profile path
  // lengths can exceed the cap before FFmpeg starts. Accept a clip's
  // segments all-or-nothing while the cumulative serialized input cost
  // (path plus its -loop/-i/quoting allowance) fits this budget,
  // leaving headroom for the program, codec args, output path, and
  // non-segment inputs. Clips over budget fall back to the single
  // static bake below, with the preset loss report.
  const MAX_SEGMENT_INPUT_CHARS = 24000;
  type SegmentEntry = ReturnType<typeof validSegmentEntriesOf>[number];
  const budgetedSegmentEntriesByClipId = new Map<string, SegmentEntry[]>();
  let segmentInputChars = 0;
  for (const clip of videoClips) {
    const segments = validSegmentEntriesOf(clip);
    if (segments.length === 0) continue;
    const cost = segments.reduce((sum, entry) => sum + entry.path.length + 16, 0);
    if (segmentInputChars + cost <= MAX_SEGMENT_INPUT_CHARS) {
      budgetedSegmentEntriesByClipId.set(clip.id, segments);
      segmentInputChars += cost;
    }
  }
  const segmentEntriesOf = (clip: Clip): SegmentEntry[] => budgetedSegmentEntriesByClipId.get(clip.id) ?? [];
  // The entry the static fallback branch consumes (see below): inverted
  // titles take their first entry; others take the first entry that is
  // not a valid segment window, so registration never consumes a
  // segment raster the graph then resolves to drawtext.
  const staticBakedEntryOf = (clip: Clip) => (clip.titleFillMode === 'inverted'
    ? bakedEntriesByClipId.get(clip.id)?.[0]
    : (bakedEntriesByClipId.get(clip.id) ?? []).find(
      (entry) => !(typeof entry.segmentStartFrame === 'number' && Number.isFinite(entry.segmentStartFrame)
        && typeof entry.segmentEndFrame === 'number' && Number.isFinite(entry.segmentEndFrame)
        && entry.segmentStartFrame >= 0 && entry.segmentEndFrame > entry.segmentStartFrame),
    ));

  const args: string[] = ['-y']; // overwrite output

  // HDR refusals (#59): the honest slice delivers HEVC Main10 on MP4/MOV
  // only, and the wired hardware encoders are 8-bit H.264 paths — a selected
  // encoder that cannot do 10-bit refuses loudly rather than downgrading.
  if (hdr !== 'sdr') {
    if (audioOnly) {
      throw new Error('HDR export is not supported for audio-only exports — turn HDR off or pick a video format.');
    }
    if (options.format === 'webm') {
      throw new Error('HDR export is not supported for WebM/VP9 — use MP4 or MOV, or turn HDR off.');
    }
    if (options.format === 'mp4' && options.hw !== undefined && options.hw !== 'x264') {
      throw new Error(
        `HDR export cannot use ${HW_NAMES[options.hw]} (its H.264 path is 8-bit only) `
        + '— switch the encoder to Software or turn HDR off.',
      );
    }
  }

  if (audioOnly && audioClips.length === 0) {
    throw new Error('No audio to export — every eligible audio clip is missing or muted.');
  }

  // Input 0: blank canvas as base (video exports only).
  if (!audioOnly) {
    args.push('-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:d=${duration}:r=${fps}`);
  }

  // Register inputs in clip order so indices are deterministic.
  for (const clip of videoClips) {
    // Register exactly the stills the graph will consume: every valid
    // segment still, or the single bake otherwise -- never orphan
    // inputs for entries the title branch will not use.
    const segmentEntries = segmentEntriesOf(clip);
    if (segmentEntries.length > 0) {
      for (const entry of segmentEntries) inputIndexForStill(entry.path);
      continue;
    }
    const bakedEntry = staticBakedEntryOf(clip);
    if (bakedEntry) {
      inputIndexForStill(bakedEntry.path);
      continue;
    }
    const asset = assetOf(clip);
    if (asset) inputIndexFor(asset.path);
  }
  for (const clip of audioClips) {
    const asset = assetOf(clip);
    if (asset) inputIndexFor(asset.path);
  }
  for (const inputPath of inputIndexByPath.keys()) {
    for (const flag of inputPreFlagsByPath.get(inputPath) ?? []) args.push(flag);
    args.push('-i', inputPath);
  }

  // Build filter_complex — one graph covering video chains and, when audio
  // clips are eligible, the timed audio mix. Audio previously mapped raw
  // full-source streams: no trim, no start offset, no volume — every music
  // bed played from source zero over the whole export. The per-clip chain
  // below shares the video side's source-time mapping (#68), so export and
  // preview address a clip's audio identically.
  const filters: string[] = [];
  // Audio filters must not imply that the video graph produced [vout].
  let currentVideo = audioOnly ? '' : '[0:v]';
  if (videoClips.length > 0) {
    // An asset-less timeline (shapes only, or titles only) yields no video
    // graph — pushing the empty string would both emit `-filter_complex ''`
    // and leave the overlay/drawtext stages below pointing at a `[vout]`
    // label that was never defined.
    const graph = buildFilterGraph(
      project, videoClips, width, height, fps, inputIndexByPath,
      options.range?.start ?? 0,
    );
    if (graph) {
      filters.push(graph);
      currentVideo = '[vout]';
    }
  }

  let audioMap: string | null = null;
  if (audioClips.length > 0) {
    const labels: string[] = [];
    for (const clip of audioClips) {
      const asset = assetOf(clip);
      if (!asset) continue;
      const inputIdx = inputIndexByPath.get(asset.path)!;
      const sourceDuration = assetDurationSeconds(asset, fps);
      const trim = clipTrimSeconds(clip, fps);
      const trimStart = clampSourceSeconds(trim.start, sourceDuration, asset?.fps);
      const clampedEnd = sourceDuration > 0 ? Math.min(trim.end, sourceDuration) : trim.end;
      const trimEnd = Math.max(clampedEnd, trimStart + 1 / fps);
      const speed = effectiveSpeed(clip.speed);
      const delayMs = Math.max(0, Math.round((clip.startFrame / fps) * 1000));

      let chain =
        `[${inputIdx}:a]atrim=start=${trimStart.toFixed(4)}:end=${trimEnd.toFixed(4)},asetpts=PTS-STARTPTS`;
      // Speed runs after the PTS reset so every downstream audio filter
      // (including absolute-frame volume automation) sees the timeline clock.
      if (speed !== 1) chain += `,${ffmpegAudioSpeed(speed)}`;
      // Noise reduction (#165) runs first on the trimmed signal, ahead of
      // routing and level stages, so every later stage (and the muxed
      // output) sees the cleaned audio — mirroring the preview graph, which
      // parks its denoise biquads ahead of the panner. Off emits nothing:
      // exact parity with the preview's transparent parking.
      const denoiseAmount = noiseReductionOf(clip);
      if (denoiseAmount !== null) {
        chain += `,${buildDenoiseFilter(denoiseAmount)}`;
      }
      // Effects order mirrors the preview graph exactly:
      //   denoise → panner → EQ → compressor → makeup → gain(volume)
      // so a compressor reacts to the same signal level live and rendered.
      // Pan and EQ are linear routing/filters, so they sit before the
      // dynamic stage; volume is the last stage in the preview, which is
      // why it is emitted after these.
      const pan = clampPan(clip.pan ?? 0);
      if (pan !== 0) {
        // Balance-style pan (R5): attenuate one channel toward the other.
        chain += `,${ffmpegPanFilter(pan)}`;
      }
      const eq = eqOf(clip);
      if (eq) chain += `,${eqFilterChain(eq)}`;
      const compressor = compressorOf(clip);
      if (compressor) chain += `,${buildCompressorFilter(compressor)}`;
      // Volume keyframes (#535/#539-#541 audio slice) are authoritative over
      // the static field when present. Local t=0 in this chain is the
      // instant the ORIGINAL (pre-range-rebase) timeline frame plays, since
      // volumeDb stores absolute frames from the un-rebased project. A
      // ranged export shifts clip.startFrame by -range.start, so that shift
      // must be undone here or the automation would land range.start frames
      // early/late.
      const originalStartFrame = clip.startFrame + (options.range?.start ?? 0);
      const volumeExpr = volumeFilterExpression(clip.volumeDb, fps, originalStartFrame);
      if (volumeExpr !== undefined) {
        chain += `,volume='${volumeExpr}':eval=frame`;
      } else if (Number.isFinite(clip.volume) && clip.volume >= 0 && clip.volume !== 1) {
        chain += `,volume=${Math.min(1, clip.volume).toFixed(4)}`;
      }
      if (delayMs > 0) {
        chain += `,adelay=${delayMs}:all=1`;
      }
      // Audio fades mirror the clip's visual fade fields so audio clips
      // sound professional without a separate mixing pass (R5).
      if (clip.fadeInFrames && clip.fadeInFrames > 0) {
        const d = clip.fadeInFrames / fps;
        chain += `,afade=t=in:st=0:d=${d.toFixed(4)}`;
      }
      if (clip.fadeOutFrames && clip.fadeOutFrames > 0) {
        const st = Math.max(0, (clip.durationFrames - clip.fadeOutFrames) / fps);
        const d = clip.fadeOutFrames / fps;
        chain += `,afade=t=out:st=${st.toFixed(4)}:d=${d.toFixed(4)}`;
      }
      const label = `a${labels.length}`;
      filters.push(`${chain}[${label}]`);
      labels.push(`[${label}]`);
    }

    if (labels.length === 1) {
      audioMap = labels[0];
    } else if (labels.length > 1) {
      // normalize=0 keeps each input at its own level instead of dividing by
      // the number of inputs; dropout_transition is meaningless with it.
      filters.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0[aout]`);
      audioMap = '[aout]';
    }
  }

  // Title drawtext chains (R3): each takes the current video output and
  // emits the next label, so stacking order matches title order. Titles are
  // centered; escaping lives in shared/editor/title.ts.
  if (!audioOnly) {
    let titleIndex = 0;
    // Motion on a baked still runs on the canvas clock: the looped input is
    // never PTS-reset, so every axis shares one time basis. A ranged export
    // rebases clip.startFrame by -range.start, which must be added back for
    // the absolute-frame motion tracks (like the video position shift).
    const rangeStart = options.range?.start ?? 0;
    const shapeTimeVar = rangeStart !== 0 ? `(t)+(${(rangeStart / fps).toFixed(6)})` : 't';
    for (const clip of sortedClips) {
      // Shape clips always ride the bake pipeline (there is no drawtext-like
      // single filter for arrows/ellipses): the renderer bakes the vector
      // box to a PNG and this composites it with the same scale/rotate/
      // overlay expressions video clips use. A shape with no bake has no
      // fallback styling — it is skipped rather than failing the export, and
      // the skip is reported so it can never be a silent drop.
      if (clip.type === 'shape') {
        const bakedPath = bakedEntriesByClipId.get(clip.id)?.[0]?.path;
        if (!bakedPath) {
          warnings?.push(
            `Shape clip "${clip.label ?? clip.id}" (${clip.shapeKind ?? 'shape'}) was left out of the render: `
            + 'vector shapes have no filter fallback and this export ran without a baked layer for it. '
            + 'Export it from the delivery panel, which bakes shape boxes.',
          );
          continue;
        }
        const inputIdx = inputIndexByPath.get(bakedPath)!;
        const outLabel = `[vt${titleIndex}]`;
        const startSec = (clip.startFrame / fps).toFixed(4);
        const endSec = ((clip.startFrame + clip.durationFrames) / fps).toFixed(4);
        const secPerFrame = 1 / fps;
        const scaleXExpr = motionExpression(clip.motionScaleX, secPerFrame, shapeTimeVar);
        const scaleYExpr = motionExpression(clip.motionScaleY, secPerFrame, shapeTimeVar);
        const boxW = Math.max(1, Math.round(clip.width * clip.scaleX));
        const boxH = Math.max(1, Math.round(clip.height * clip.scaleY));
        const shapeWExpr = scaleXExpr
          ? `(${clip.width.toFixed(1)})*(${scaleXExpr})`
          : `${boxW}`;
        const shapeHExpr = scaleYExpr
          ? `(${clip.height.toFixed(1)})*(${scaleYExpr})`
          : `${boxH}`;
        const rotExpr = motionExpression(clip.motionRot, secPerFrame, shapeTimeVar)
          ?? (clip.rotation !== 0 ? clip.rotation.toFixed(6) : null);
        let chain = `[${inputIdx}:v]format=rgba`
          + `,scale='${shapeWExpr}':'${shapeHExpr}':flags=bicubic`
          + (rotExpr ? `,rotate='(${rotExpr})*PI/180':c=black@0` : '');
        if (clip.opacity !== undefined && clip.opacity !== 1) {
          chain += `,colorchannelmixer=aa=${Math.min(1, Math.max(0, clip.opacity)).toFixed(4)}`;
        }
        if (clip.fadeInFrames && clip.fadeInFrames > 0) {
          chain += `,fade=t=in:st=${(clip.startFrame / fps).toFixed(4)}:d=${(clip.fadeInFrames / fps).toFixed(4)}:alpha=1`;
        }
        if (clip.fadeOutFrames && clip.fadeOutFrames > 0) {
          const st = Math.max(0, (clip.startFrame + clip.durationFrames - clip.fadeOutFrames) / fps);
          chain += `,fade=t=out:st=${st.toFixed(4)}:d=${(clip.fadeOutFrames / fps).toFixed(4)}:alpha=1`;
        }
        const shaped = `[sh${titleIndex}]`;
        filters.push(`${chain}${shaped}`);
        const motionXExpr = motionExpression(clip.motionX, secPerFrame, shapeTimeVar);
        const motionYExpr = motionExpression(clip.motionY, secPerFrame, shapeTimeVar);
        // Quoted: a motion expression contains commas (if/lte segments),
        // which the filter parser would otherwise read as option separators.
        const posX = motionXExpr ?? `${Math.round(clip.x)}`;
        const posY = motionYExpr ?? `${Math.round(clip.y)}`;
        filters.push(
          `${currentVideo}${shaped}overlay=x='${posX}':y='${posY}':eof_action=pass`
          + `:enable='between(t,${startSec},${endSec})'${outLabel}`,
        );
        currentVideo = outLabel;
        titleIndex += 1;
        continue;
      }
      if (clip.type !== 'title' || !clip.text) continue;
      const outLabel = `[vt${titleIndex}]`;
      const startSec = (clip.startFrame / fps).toFixed(4);
      const endSec = ((clip.startFrame + clip.durationFrames) / fps).toFixed(4);

      // Advanced titles composite from their baked full-canvas RGBA (#525/
      // #529): footage overlays a band with knocked-out glyphs; inverted
      // difference-blends a white silhouette. Fades ride alpha on the bake.
      const segmentEntries = segmentEntriesOf(clip);
      if (segmentEntries.length > 0) {
        // Segment bake: one looping still per constant-state segment,
        // each overlaid only inside its enable window (absolute segment
        // frames minus the range start, so ranged exports stay aligned
        // even when the range trims the clip's head). No preset warning
        // and no animated-size warp: each
        // raster was drawn at its segment sample frame's true size and
        // preset state (the size factor is part of the segment state),
        // so the peak-bake perspective warp must not compose on top.
        // Opacity and fades ride every segment chain on the timeline
        // clock, exactly as on the single bake below, so the visible
        // segment at time t carries the correct fade/opacity at t.
        // Fades keep their ORIGINAL endpoints (absolute coverage from
        // the segment windows, which tile the clip) minus the range
        // start, so a ranged export never restarts a fade that the
        // range trimmed into. A fade partially elapsed at the range
        // start cannot use a negative st (FFmpeg rejects it), so its
        // timestamps shift by the elapsed span, the fade runs from 0,
        // and they shift back for overlay sync.
        const coverageStart = Math.min(...segmentEntries.map((entry) => entry.segmentStartFrame));
        const coverageEnd = Math.max(...segmentEntries.map((entry) => entry.segmentEndFrame));
        const segmentFade = (kind: 'in' | 'out', fadeStartAbs: number, fadeFrames: number): string => {
          const fadeEndAbs = fadeStartAbs + fadeFrames;
          if (fadeEndAbs <= rangeStart || fadeStartAbs >= rangeStart + total) return '';
          if (fadeStartAbs >= rangeStart) {
            return `,fade=t=${kind}:st=${((fadeStartAbs - rangeStart) / fps).toFixed(4)}:d=${(fadeFrames / fps).toFixed(4)}:alpha=1`;
          }
          const elapsedSec = ((rangeStart - fadeStartAbs) / fps).toFixed(6);
          return `,setpts=PTS+${elapsedSec}/TB,fade=t=${kind}:st=0:d=${(fadeFrames / fps).toFixed(4)}:alpha=1,setpts=PTS-${elapsedSec}/TB`;
        };
        for (const entry of segmentEntries) {
          const segmentOut = `[vt${titleIndex}]`;
          // Half-frame-shifted window: between() includes both ends and
          // rounded bounds can move past their frame, so adjacent
          // segments could double-show or gap at a boundary. Shifting
          // both bounds by half a frame makes the predicate implement
          // [segmentStartFrame, segmentEndFrame) exactly on frame
          // timestamps, with margin far above the 6-decimal rounding.
          const segStartSec = ((entry.segmentStartFrame - rangeStart - 0.5) / fps).toFixed(6);
          const segEndSec = ((entry.segmentEndFrame - rangeStart - 0.5) / fps).toFixed(6);
          const segmentInputIdx = inputIndexByPath.get(entry.path)!;
          let segmentChain = `[${segmentInputIdx}:v]format=rgba`;
          if (clip.opacity !== undefined && clip.opacity !== 1) {
            segmentChain += `,colorchannelmixer=aa=${Math.min(1, Math.max(0, clip.opacity)).toFixed(4)}`;
          }
          if (clip.fadeInFrames && clip.fadeInFrames > 0) {
            segmentChain += segmentFade('in', coverageStart, clip.fadeInFrames);
          }
          if (clip.fadeOutFrames && clip.fadeOutFrames > 0) {
            segmentChain += segmentFade('out', coverageEnd - clip.fadeOutFrames, clip.fadeOutFrames);
          }
          const segmentLabel = `[bk${titleIndex}]`;
          filters.push(`${segmentChain}${segmentLabel}`);
          filters.push(
            `${currentVideo}${segmentLabel}overlay=eof_action=pass`
            + `:enable='between(t,${segStartSec},${segEndSec})'${segmentOut}`,
          );
          currentVideo = segmentOut;
          titleIndex += 1;
        }
        continue;
      }
      // Static fallback: the first entry that is NOT a valid segment
      // (no window, or a malformed window that validSegmentEntriesOf
      // rejects and the segment branch above therefore never consumed).
      // A valid segment entry must never be reused here: its raster is
      // sampled in an entrance state (popIn frame 0 is invisible).
      // Inverted titles never segment, so their first entry is static.
      const bakedEntry = staticBakedEntryOf(clip);
      if (bakedEntry) {
        pushTextAnimationWarning(warnings, clip);
        const bakedPath = bakedEntry.path;
        const inputIdx = inputIndexByPath.get(bakedPath)!;
        // Animated text size on a baked title (#539 remainder): the bake
        // is ONE raster, drawn by the delivery panel at the clip's peak
        // factor (bakeTextScale), so every frame warps DOWN from that
        // supersampled raster by factor(t)/peak about the clip centre.
        // The warp is a constant-size perspective (sense=destination on a
        // 16px transparent pad, cropped back to the canvas) rather than a
        // per-frame-resized scale: hardened FFmpeg builds reject a
        // changing frame size at the next filter (CVE-2026-66036, the #65
        // gated path's constraint), and a constant WxH frame keeps the
        // overlay/blend nodes below unchanged for footage AND inverted.
        // Perspective has no t variable, so the factor expression runs on
        // its (on-1)/fps clock (fps resamples the looped still first, so
        // `on` counts output frames from canvas t=0), plus the range
        // shift, exactly the gated video path's time basis. Tradeoff,
        // stated: glyphs animate at preview size/centre, but the bake's
        // padding/stroke/blur/line-spacing ride the warp and scale with
        // the glyphs (preview keeps them constant), the warp point-
        // samples (cubic, no area filter) so deep shrinks alias a little,
        // and a tilted bake is scaled after its tilt instead of before.
        // Warp about the shared alignment anchor (#509), not the box
        // centre: preview grows animated glyphs from the anchor, so the
        // bake warp must scale about the same point (identical for
        // center-aligned titles, where anchor and centre coincide).
        // Same project->output scaling as the bake draw (#509 review):
        // bakePadLeft in the meta is already in raster (output) pixels.
        const centerX = titleAnchorXPx(clip)
          * (project.settings.width > 0 ? width / project.settings.width : 1);
        const centerY = (clip.y + clip.height / 2)
          * (project.settings.height > 0 ? height / project.settings.height : 1);
        const perspectiveTimeVar = rangeStart !== 0
          ? `((on-1)/${fps})+(${((rangeStart / fps).toFixed(6))})`
          : `(on-1)/${fps}`;
        const baseFontPx = (clip.titleSizeRatio ?? 0.09) * height;
        const fontExpr = titleFontSizeExpression(clip, baseFontPx, 1 / fps, perspectiveTimeVar);
        const bakeScaleRaw = bakedEntry.bakeTextScale;
        const bakeScale = typeof bakeScaleRaw === 'number' && Number.isFinite(bakeScaleRaw) && bakeScaleRaw > 0
          ? bakeScaleRaw
          : 1;
        const geometryOk = Number.isFinite(centerX) && Number.isFinite(centerY)
          && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
        const animatedBake = fontExpr !== undefined && geometryOk;
        // A bake supplied without its peak scale was rasterized at the
        // static size; growing then upscales that raster. Name it only
        // when growth actually happens (a shrink-only bake at factor 1
        // is already the peak raster, warped down like any other). The
        // peak scan runs on absolute frames, so the range shift goes
        // back onto the rebased clip start.
        if (animatedBake && bakeScaleRaw === undefined
          && peakTitleTextScale({ ...clip, startFrame: clip.startFrame + rangeStart }).scale > 1) {
          warnings?.push(
            `Title clip "${clip.label ?? clip.id}" has animated text size, but its baked layer was rendered at the static size, so this export scales that raster up as the title grows and it will look softer than preview. Export it from the delivery panel, which bakes at the peak size.`,
          );
        }
        let chain = `[${inputIdx}:v]${animatedBake ? `fps=${fps},` : ''}format=rgba`;
        if (clip.opacity !== undefined && clip.opacity !== 1) {
          chain += `,colorchannelmixer=aa=${Math.min(1, Math.max(0, clip.opacity)).toFixed(4)}`;
        }
        // Fades ride the TIMELINE clock, like the shape bake above: the
        // looped still's frames keep their own pts for the overlay sync,
        // so a clip-relative st=0 fade-out would already be fully
        // transparent when a delayed title's overlay interval starts.
        if (clip.fadeInFrames && clip.fadeInFrames > 0) {
          chain += `,fade=t=in:st=${(clip.startFrame / fps).toFixed(4)}:d=${(clip.fadeInFrames / fps).toFixed(4)}:alpha=1`;
        }
        if (clip.fadeOutFrames && clip.fadeOutFrames > 0) {
          const st = Math.max(0, (clip.startFrame + clip.durationFrames - clip.fadeOutFrames) / fps);
          chain += `,fade=t=out:st=${st.toFixed(4)}:d=${(clip.fadeOutFrames / fps).toFixed(4)}:alpha=1`;
        }
        if (animatedBake && fontExpr !== undefined) {
          const margin = 16;
          const bakeWidth = typeof bakedEntry.bakeWidth === 'number' && Number.isFinite(bakedEntry.bakeWidth) && bakedEntry.bakeWidth > 0
            ? Math.round(bakedEntry.bakeWidth)
            : width;
          const bakeHeight = typeof bakedEntry.bakeHeight === 'number' && Number.isFinite(bakedEntry.bakeHeight) && bakedEntry.bakeHeight > 0
            ? Math.round(bakedEntry.bakeHeight)
            : height;
          const bakePadLeft = typeof bakedEntry.bakePadLeft === 'number' && Number.isFinite(bakedEntry.bakePadLeft) && bakedEntry.bakePadLeft >= 0
            ? Math.round(bakedEntry.bakePadLeft)
            : 0;
          const bakePadTop = typeof bakedEntry.bakePadTop === 'number' && Number.isFinite(bakedEntry.bakePadTop) && bakedEntry.bakePadTop >= 0
            ? Math.round(bakedEntry.bakePadTop)
            : 0;
          const paddedWidth = bakeWidth + margin * 2;
          const paddedHeight = bakeHeight + margin * 2;
          const paddedCenterX = centerX + bakePadLeft + margin;
          const paddedCenterY = centerY + bakePadTop + margin;
          // Ratio of RENDERED sizes, 8px floor on both sides (drawTitle
          // and drawtext clamp tiny sizes to 8px): a title shrinking
          // below 8px stays 8px instead of warping to ~2px, and the bake
          // denominator is the size actually rasterized at bakeScale.
          // drawTitle rounds before clamping, so the denominator is the
          // size actually rasterized; the numerator rounds the same way
          // (round(max(8,x)) == max(8,round(x)) for this floor).
          const bakeRenderedPx = Math.max(8, Math.round(baseFontPx * bakeScale));
          const warp = `(round(${fontExpr})/(${bakeRenderedPx.toFixed(4)}))`;
          const pcx = paddedCenterX.toFixed(6);
          const pcy = paddedCenterY.toFixed(6);
          const cornerX0 = `(${pcx})-(${warp})*(${pcx})`;
          const cornerY0 = `(${pcy})-(${warp})*(${pcy})`;
          const cornerX1 = `(${pcx})+(${warp})*(${((paddedWidth - paddedCenterX).toFixed(6))})`;
          const cornerY2 = `(${pcy})+(${warp})*(${((paddedHeight - paddedCenterY).toFixed(6))})`;
          chain += `,pad=${paddedWidth}:${paddedHeight}:${margin}:${margin}:color=black@0`
            + `,perspective=x0='${cornerX0}':y0='${cornerY0}':x1='${cornerX1}':y1='${cornerY0}'`
            + `:x2='${cornerX0}':y2='${cornerY2}':x3='${cornerX1}':y3='${cornerY2}'`
            + ':sense=destination:interpolation=cubic:eval=frame'
            + `,crop=${width}:${height}:${bakePadLeft + margin}:${bakePadTop + margin}`;
        }
        const baked = `[bk${titleIndex}]`;
        filters.push(`${chain}${baked}`);
        if (clip.titleFillMode === 'inverted') {
          filters.push(`${currentVideo}${baked}blend=all_mode=difference${outLabel}`);
        } else {
          filters.push(
            `${currentVideo}${baked}overlay=eof_action=pass`
            + `:enable='between(t,${startSec},${endSec})'${outLabel}`,
          );
        }
        currentVideo = outLabel;
        titleIndex += 1;
        continue;
      }

      // The drawtext fallback below carries text, color, size, alignment,
      // font case, bold, stroke, line spacing, and the background box. An
      // advanced title reaching it silently lost its fill mode, blur,
      // perspective tilt, and variable-font axes, so name the clip and the
      // loss rather than shipping a plausible-looking wrong render.
      if (isAdvancedTitle(clip)) {
        warnings?.push(
          `Title clip "${clip.label ?? clip.id}" rendered as plain solid text: its fill mode, `
          + 'blur, perspective tilt, variable-font axes, letter tracking, and drop shadow need a baked layer, which this export '
          + 'did not have. Export it from the delivery panel to keep the styling.',
        );
      }
      pushTextAnimationWarning(warnings, clip);
      // Animated text size (#539): drawtext's fontsize is a per-frame
      // string expression, so the plain-title path carries the same
      // min-ratio scale factor preview samples (shared
      // titleFontSizeExpression over motionExpression). Quoted like the
      // shape overlay's motion expressions — the commas inside the
      // piecewise curves would otherwise read as option separators.
      // Titles without a scale track keep the byte-identical integer.
      // shapeTimeVar (not bare t) keeps ranged exports on the absolute
      // keyframe clock, exactly like the shape motion above.
      const baseFontPx = (clip.titleSizeRatio ?? 0.09) * height;
      const animatedFontSize = titleFontSizeExpression(clip, baseFontPx, 1 / fps, shapeTimeVar);
      const fontsizePart = animatedFontSize !== undefined
        ? `:fontsize='${animatedFontSize}'`
        : `:fontsize=${Math.round(baseFontPx)}`;
      const styleParams = drawtextStyleParams(clip, height);
      // Shared anchor semantics (#509): drawtext x/y are the same anchor
      // point the canvas renderer draws at, with text_w/text_h applying
      // the measured size exactly as canvas textAlign does.
      const { xExpr, yExpr } = drawtextTitlePosition(
        clip,
        project.settings.width > 0 ? width / project.settings.width : 1,
        project.settings.height > 0 ? height / project.settings.height : 1,
      );
      filters.push(
        `${currentVideo}drawtext=text='${escapeDrawtext(applyTitleFontCase(clip.text, clip.titleFontCase))}'`
        + fontsizePart
        + `:fontcolor=${clip.titleColor ?? 'white'}`
        + `:x=${xExpr}:y=${yExpr}`
        + `:enable='between(t,${startSec},${endSec})'`
        + styleParams
        + `${outLabel}`,
      );
      currentVideo = outLabel;
      titleIndex += 1;
    }
    // HDR (#59) converts/tags at the very end: the zscale stage consumes the
    // final video label after every overlay/drawtext stage, so the SDR grade
    // above it is converted to the HDR transfer exactly once (grade in
    // Rec.709, then HLG/PQ — the same rule upstream's HDRVideoExporter
    // documents for its sdrWorkingSpace render).
    let mapLabel = currentVideo;
    if (hdr !== 'sdr') {
      filters.push(hdrFilterStage(hdr, currentVideo));
      mapLabel = '[vhdr]';
    }
    if (filters.length > 0) {
      args.push('-filter_complex', filters.join(';'));
    }
    // A direct input stream is not a named filter output.
    args.push('-map', mapLabel === '[0:v]' ? '0:v' : mapLabel);
    // Mixed video+audio: the timed audio graph's [aN]/[aout] label must be
    // mapped alongside the video, or FFmpeg refuses to bind a filter output
    // nothing consumes ("Filter 'asetpts:default' has output 1 unconnected").
    if (audioMap) {
      args.push('-map', audioMap);
    }
  } else {
    // Audio-only exports build the same `filters` chains above (atrim …)
    // but previously mapped [aN] WITHOUT emitting -filter_complex, so
    // FFmpeg failed with "Output with label 'a0' does not exist in any
    // defined filter graph".
    if (filters.length > 0) {
      args.push('-filter_complex', filters.join(';'));
    }
    if (audioMap) {
      args.push('-map', audioMap);
    }
  }

  // Output settings
  if (!audioOnly) {
    const codecArgs = hdr !== 'sdr'
      ? hdrVideoCodecArgs(options.quality)
      : videoCodecArgs(options.format, options.quality, options.hw);
    args.push(...codecArgs);
    // Container/stream color tags for HDR; SDR stays untagged as before.
    if (hdr !== 'sdr') args.push(...hdrColorTagArgs(hdr));
  }

  // Audio codec
  if (options.format === 'webm') {
    args.push('-c:a', 'libopus');
  } else {
    args.push('-c:a', 'aac', '-b:a', '192k');
  }

  // Duration limit and output
  args.push('-t', duration.toFixed(4));
  args.push(outputPath);

  return args;
}

/**
 * Resolve a persisted clip mode to the FFmpeg spelling used by `blend`.
 * Normal, absent, and unknown values intentionally return null: the legacy
 * export path is an ordinary `overlay`, so old projects keep their exact
 * graph instead of acquiring a new filter or throwing on hand-edited data.
 */
function ffmpegBlendModeForClip(clip: Clip): string | null {
  const mode = clip.blendMode;
  if (!isBlendMode(mode) || mode === DEFAULT_BLEND_MODE) return null;
  return FFMPEG_BLEND_MODES[mode];
}

/**
 * Composite a non-default visual layer over the accumulated result.
 *
 * FFmpeg's `blend` filter needs two full-canvas streams, while the normal
 * export path deliberately keeps the clip-sized stream for `overlay`. Make a
 * transparent copy of the current composite, place the processed clip on it
 * with the same position/window expression, then blend that layer against the
 * untouched accumulated stream. Splitting `baseInputLabel` (rather than input
 * 0) is what makes this work for every layer: layer B blends with A's result,
 * not with the blank canvas.
 */
function buildBlendedOverlayGraph(
  index: number,
  baseInputLabel: string,
  sourceLabel: string,
  outputLabel: string,
  mode: string,
  posX: string,
  posY: string,
  inTime: number,
  outTime: number,
): string[] {
  const base = `v${index}blendBase`;
  const transparentSource = `v${index}blendCanvas`;
  const baseRgba = `v${index}blendBaseRgba`;
  const transparent = `v${index}blendTransparent`;
  const layer = `v${index}blendLayer`;

  return [
    `[${baseInputLabel}]split[${base}][${transparentSource}]`,
    `[${base}]format=rgba[${baseRgba}]`,
    `[${transparentSource}]format=rgba,colorchannelmixer=aa=0[${transparent}]`,
    `[${transparent}][${sourceLabel}]overlay=x='${posX}':y='${posY}':eof_action=pass:enable='between(t,${inTime.toFixed(4)},${outTime.toFixed(4)})'[${layer}]`,
    `[${baseRgba}][${layer}]blend=all_mode='${mode}'${outputLabel}`,
  ];
}

/**
 * Safe gated pad allocation ceiling. FFmpeg's perspective filter keeps a
 * per-pixel table of roughly 16 bytes, so INT_MAX bytes bounds it near
 * 134M pixels; 64M pixels (~1 GiB table) stays conservatively under that.
 * Clips whose capped pad box exceeds this fall back to the legacy path.
 */
const MAX_GATED_PAD_PIXELS = 64 * 1024 * 1024;

/** Largest finite scale magnitude a motion track can request, with a safe floor. */
function maxExportScaleMagnitude(
  track: Clip['motionScaleX'] | undefined,
  fallback: number,
): number {
  const values = [Number.isFinite(fallback) ? fallback : 1];
  if (Array.isArray(track)) {
    for (const point of track) {
      if (Number.isFinite(point?.value)) values.push(Math.abs(point.value));
    }
  }
  return Math.max(1, ...values.map(Math.abs));
}

/**
 * Value the emitted `motionExpression` formula takes at an absolute
 * timeline frame. This deliberately mirrors the piecewise expression,
 * not `evaluateMotion`: the nested-if formula only clamps AFTER the
 * last keyframe, so before the first keyframe it extrapolates the first
 * segment (easing included) backwards rather than holding the first
 * value. A frame past the last keyframe takes the last value.
 */
function motionExpressionValueAtFrame(
  track: MotionPoint[],
  frame: number,
): number {
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1]!;
    const b = track[i]!;
    if (frame <= b.frame) {
      const span = b.frame - a.frame;
      if (!Number.isFinite(span) || span === 0) return b.value;
      const n = (frame - a.frame) / span;
      let eased: number;
      switch (normalizeEasing(a.easing)) {
        case 'easeIn': eased = n * n; break;
        case 'easeOut': eased = 1 - (1 - n) * (1 - n); break;
        case 'easeInOut': eased = n <= 0.5 ? 2 * n * n : 1 - (Math.pow(-2 * n + 2, 2) / 2); break;
        default: eased = n;
      }
      return a.value + (b.value - a.value) * eased;
    }
  }
  return track[track.length - 1]!.value;
}

/**
 * Signed [min, max] value `motionExpression` can emit over the exported
 * interval (absolute timeline frames): static fallback, every keyframe,
 * and the formula's values at both interval endpoints, extrapolations
 * included. Unlike the magnitude helper this preserves sign — an
 * extrapolated scale can go negative (e.g. easeOut before its first
 * keyframe), flipping which rect endpoint reaches furthest right/down.
 * Used for scale ranges and for motionX/motionY position ranges.
 */
function exportTrackRangeOverInterval(
  track: Clip['motionScaleX'] | undefined,
  fallback: number,
  intervalStartFrame: number,
  intervalEndFrame: number,
): { min: number; max: number } {
  const values = [Number.isFinite(fallback) ? fallback : 1];
  const points: MotionPoint[] = [];
  if (Array.isArray(track)) {
    for (const point of track) {
      if (Number.isFinite(point?.frame) && Number.isFinite(point?.value)) {
        values.push(point.value);
        points.push(point);
      }
    }
  }
  if (points.length >= 2) {
    for (const frame of [intervalStartFrame, intervalEndFrame]) {
      const value = motionExpressionValueAtFrame(points, frame);
      if (Number.isFinite(value)) values.push(value);
    }
  }
  return { min: Math.min(...values), max: Math.max(...values) };
}

function buildFilterGraph(
  project: Project,
  videoClips: Clip[],
  canvasWidth: number,
  canvasHeight: number,
  fps: number,
  inputIndexByPath: Map<string, number>,
  /**
   * The original (pre-range-rebase) timeline frame a ranged export's frame
   * zero corresponds to, in FRAMES (a range's `start`, or 0 when unranged).
   * motionX/motionY read the canvas-timeline `t` directly, which a range
   * shifts by exactly this many frames when it rebases `clip.startFrame`,
   * so their expressions need this added back in to stay keyed to the
   * absolute frames stored on the clip. See the per-clip shift below for
   * rotate/scale, which additionally cross a `setpts=PTS-STARTPTS` reset.
   */
  rangeStartFrame: number,
): string {
  const filters: string[] = [];
  let lastLabel = '0:v';
  // Pseudo clips (titles/shapes) and missing media are skipped below.
  // Identify the last actual footage node without renumbering earlier labels.
  let lastVideoIndex = -1;
  for (let i = videoClips.length - 1; i >= 0; i--) {
    if (project.media.some(asset => asset.id === videoClips[i]!.assetId)) {
      lastVideoIndex = i;
      break;
    }
  }

  for (let i = 0; i < videoClips.length; i++) {
    const clip = videoClips[i];
    const asset = project.media.find((m) => m.id === clip.assetId);
    if (!asset) continue;
    const inputIdx = inputIndexByPath.get(asset.path)!;
    const inTime = clip.startFrame / fps;
    const outTime = (clip.startFrame + clip.durationFrames) / fps;
    // Rotation uses the same per-frame seconds as the overlay expressions.
    const rotSecPerFrame = 1 / fps;
    const anchorX = Number.isFinite(clip.anchorX) ? clip.anchorX : 0;
    const anchorY = Number.isFinite(clip.anchorY) ? clip.anchorY : 0;
    const hasCustomAnchor = anchorX !== 0 || anchorY !== 0;

    // Rotate/scale run on `[trimmedLabel]` below, whose setpts expression
    // resets local t to 0 at the clip's own start (and, for a retimed clip,
    // puts it on the output timeline clock) -- exactly the class of problem
    // shared/audio/volume-keyframes.ts's `frameAtLocalZero` shift already
    // solves for the audio `volume` filter. motionRot/motionScaleX/Y
    // are keyed to ORIGINAL (pre-range-rebase) absolute timeline frames, so
    // local t=0 corresponds to absolute frame `clip.startFrame + rangeStartFrame`
    // (clip.startFrame is already range-rebased by the caller when ranged).
    const rotateSecShift = (clip.startFrame + rangeStartFrame) / fps;
    const rotateTimeVar = rotateSecShift !== 0 ? `(t)+(${rotateSecShift.toFixed(6)})` : 't';

    // Rotation (static + animated, keyframes v1): applied after the pixel
    // processing below. For a custom anchor, expand the rotated frame to its
    // bounding box and compensate its centre in the overlay expression; FFmpeg
    // otherwise rotates around the scaled frame's centre rather than the
    // native affine pivot. The default-anchor spelling stays on the legacy
    // path so existing projects retain byte-identical arguments.
    const animatedRotDegExpr = motionExpression(clip.motionRot, rotSecPerFrame, rotateTimeVar);
    const rotDegExpr = animatedRotDegExpr
      ?? (Number.isFinite(clip.rotation) && clip.rotation !== 0
        ? clip.rotation.toFixed(6)
        : null);
    const rotateAngleExpr = rotDegExpr ? `(${rotDegExpr})*PI/180` : null;
    let rotateChain = rotDegExpr
      ? `,rotate='${rotateAngleExpr}':c=black@0`
      : '';
    if (rotDegExpr && hasCustomAnchor) {
      if (animatedRotDegExpr) {
        // `rotate`'s output-size expressions are evaluated at init, so a
        // rotw()/roth() call based on an animated angle would freeze the first
        // frame's box. A conservative square contains every angle and scale
        // in the track; overlay_w/overlay_h below then place its centre.
        const maxScaleX = maxExportScaleMagnitude(clip.motionScaleX, clip.scaleX);
        const maxScaleY = maxExportScaleMagnitude(clip.motionScaleY, clip.scaleY);
        const safeSide = Math.max(1, Math.ceil(2 * Math.max(
          Math.abs(Number.isFinite(clip.width) ? clip.width : 1) * maxScaleX,
          Math.abs(Number.isFinite(clip.height) ? clip.height : 1) * maxScaleY,
        )));
        rotateChain = `,rotate='${rotateAngleExpr}':ow='${safeSide}':oh='${safeSide}':c=black@0`;
      } else {
        rotateChain = `,rotate='${rotateAngleExpr}':ow='rotw(${rotateAngleExpr})':oh='roth(${rotateAngleExpr})':c=black@0`;
      }
    }

    // Chroma key (#97): must run before rotate/edge-rounding. FFmpeg's
    // colorkey/despill overwrite alpha unconditionally rather than
    // multiplying it, so applying them after rotation's transparent-corner
    // fill or edge rounding's feathered mask would stomp those pixels back
    // to opaque.
    const chromaKey = chromaKeyOf(clip);
    const chromaChain = chromaKey ? `,${buildChromaKeyFilterChain(chromaKey)}` : '';

    // Trim window in source seconds, through the shared mapping so export and
    // preview address the source identically (#68).
    const sourceDuration = assetDurationSeconds(asset, fps);
    const trim = clipTrimSeconds(clip, fps);
    const trimStart = clampSourceSeconds(trim.start, sourceDuration, asset?.fps);
    const clampedEnd = sourceDuration > 0 ? Math.min(trim.end, sourceDuration) : trim.end;
    // Clamping must never collapse the window: an empty FFmpeg trim range
    // renders the clip as nothing instead of failing loudly.
    const trimEnd = Math.max(clampedEnd, trimStart + 1 / fps);
    const speed = effectiveSpeed(clip.speed);
    // The source window is speed-scaled by clipTrimSeconds. Reset and divide
    // its PTS in one expression: downstream filters then run on the output
    // (timeline) clock, while the unity spelling remains byte-identical.
    const ptsFilter = speed === 1
      ? 'setpts=PTS-STARTPTS'
      : `setpts=(PTS-STARTPTS)/${ffmpegSpeed(speed)}`;

    const trimmedLabel = `v${i}trimmed`;
    const scaledLabel = `v${i}scaled`;
    const overlayOut = i < lastVideoIndex ? `[v${i}out]` : '[vout]';

    // Trim filter
    filters.push(
      `[${inputIdx}:v]trim=start=${trimStart.toFixed(4)}:end=${trimEnd.toFixed(4)},${ptsFilter}[${trimmedLabel}]`,
    );

    // Scale/transform — animated scale uses FFmpeg expressions in output
    // seconds, on the same PTS-reset local clock rotation is, so it needs
    // the identical time-basis shift.
    const scaleXExpr = motionExpression(clip.motionScaleX, rotSecPerFrame, rotateTimeVar);
    const scaleYExpr = motionExpression(clip.motionScaleY, rotSecPerFrame, rotateTimeVar);
    const scaledW = Math.round(clip.width * clip.scaleX);
    const scaledH = Math.round(clip.height * clip.scaleY);
    const scaleWExpr = scaleXExpr
      ? `(${clip.width.toFixed(1)})*(${scaleXExpr})`
      : `${scaledW}`;
    const scaleHExpr = scaleYExpr
      ? `(${clip.height.toFixed(1)})*(${scaleYExpr})`
      : `${scaledH}`;

    // Static crop (#568) in source-pixel space, ahead of scale — matching the
    // preview's proportional sub-rect of the uniformly scaled decode. Skipped
    // when the source never reported dimensions. Keep the cropped dimensions
    // for the edge mask: that mask is deliberately evaluated before scale.
    let cropChain = '';
    let edgeWidth = Number.isFinite(asset.width) && (asset.width ?? 0) > 0
      ? asset.width!
      : clip.width;
    let edgeHeight = Number.isFinite(asset.height) && (asset.height ?? 0) > 0
      ? asset.height!
      : clip.height;
    if (isCropped(clip.crop) && asset.width && asset.height) {
      const rect = cropRect(clip.crop, asset.width, asset.height);
      cropChain = `,crop=${rect.width}:${rect.height}:${rect.x}:${rect.y}`;
      edgeWidth = rect.width;
      edgeHeight = rect.height;
    }

    // Transition fades — applied in the clip's own (0-based, post-setpts) time
    // so they match the preview's effective-opacity ramp exactly. alpha=1 makes
    // the fade affect transparency so it composites over the layers below.
    let fadeChain = '';
    if (clip.fadeInFrames && clip.fadeInFrames > 0) {
      const d = clip.fadeInFrames / fps;
      fadeChain += `,fade=t=in:st=0:d=${d.toFixed(4)}:alpha=1`;
    }
    if (clip.fadeOutFrames && clip.fadeOutFrames > 0) {
      const d = clip.fadeOutFrames / fps;
      const st = (clip.durationFrames - clip.fadeOutFrames) / fps;
      fadeChain += `,fade=t=out:st=${st.toFixed(4)}:d=${d.toFixed(4)}:alpha=1`;
    }

    // Opacity is a layer-alpha multiplier, never a filter on the accumulated
    // canvas. An active track is expressed on the post-setpts local clock,
    // shifted back to the absolute timeline frames used by the motion engine.
    // colorchannelmixer's aa option is static-only in FFmpeg, so animated
    // opacity uses a geq alpha multiply (with the existing RGB/alpha pixels
    // preserved). Missing or malformed static values use the historical
    // opaque default.
    const opacityTimeVar = rotateSecShift !== 0 ? `(T)+(${rotateSecShift.toFixed(6)})` : 'T';
    const opacityTrackExpr = motionExpression(clip.opacityTrack, rotSecPerFrame, opacityTimeVar);
    const opacity = Number.isFinite(clip.opacity) ? clip.opacity : 1;
    const opacityChain = opacityTrackExpr
      ? `,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(${opacityTrackExpr})'`
      : opacity !== 1
        ? `,colorchannelmixer=aa=${Math.min(1, Math.max(0, opacity)).toFixed(4)}`
        : '';

    // Resample every source to the project frame rate before compositing.
    // `overlay` runs on the base input's timebase, so a 60 fps source dropped
    // onto a 30 fps canvas otherwise queues two source frames per output frame
    // and the encode crawls or stalls on long 4K clips (#68).
      // Color grading (R4): eq, then hue rotation, then invert — separate
      // filters, because FFmpeg rejects unknown eq options. A LUT at partial
      // intensity (0 < i < 1) cannot be one comma filter — blending needs two
      // frames — so it expands into a split/lut/blend graph at the LUT slot
      // (after hue curves, before hue rotation/invert, matching the linear
      // chain order); full-intensity LUTs stay in the linear chain.
      const grade = colorGradeOf(clip);
      const partialLut = grade?.lut && grade.lut.intensity > 0 && grade.lut.intensity < 1 ? grade.lut : undefined;
      let colorChain = '';
      if (grade && !partialLut) {
        const chain = toFfmpegColorChain(grade);
        if (chain.length > 0) colorChain = `,${chain.join(',')}`;
      }

      // Edge rounding and softness (#369): geq on the alpha channel before
      // scale/rotate, matching the active preview's crop → grade/effects →
      // edge-mask → transform order. The mask dimensions are the cropped
      // source dimensions, not the eventual scaled output dimensions.
      let edgeChain = '';
      if (hasEdgeEffects(clip)) {
        const edgeExpr = buildEdgeGeqExpr(
          clip.edgeRounding ?? 0,
          clip.edgeSoftness ?? 0,
          edgeWidth,
          edgeHeight,
        );
        if (edgeExpr && edgeExpr !== 'alpha(X,Y)') {
          edgeChain = `,geq='r=r(X,Y):g=g(X,Y):b=b(X,Y):a=${edgeExpr}'`;
        }
      }

      const processingBase = `fps=${fps},format=rgba${cropChain}${chromaChain}`;
      // FFmpeg's scale filter has no pivot/offset option, so the anchor's
      // translation is carried by the overlay expression below. FFmpeg
      // evaluates scale dimensions at init unless asked to evaluate per
      // frame; preserve the legacy default-anchor spelling, but custom-anchor
      // motion needs frame evaluation for the pivot expression to track it.
      const scaleEval = hasCustomAnchor && (scaleXExpr || scaleYExpr)
        ? ':eval=frame'
        : '';
      // Constant-size animated scale (#65): a custom anchor with
      // animated scale/pivot otherwise forces scale:eval=frame, whose
      // per-frame size change hardened FFmpeg builds (CVE-2026-66036) reject
      // at the next filter. For the narrow gate below — custom anchor,
      // animated scale, optional rotation/motionX/Y/blend mode, and known
      // finite positive asset dimensions (see the gate) — replace the
      // animating scale with a static reference scale plus one perspective
      // warp on a frame whose size never changes.
      // Everything outside the gate stays on the byte-identical legacy path.
      //
      // Spike-verified on FFmpeg 9.1 (lavfi quadrant/solid sources):
      // sense=destination maps the SOURCE frame's corners to the given
      // locations, perspective has no t/n variable (undefined constant),
      // and its `on` counter starts at 1 — so local time is (on-1)/fps,
      // mirrored with rotateSecShift below exactly as rotateTimeVar shifts
      // the legacy t-based tracks. Outside the destination quad the filter
      // clamps sampling to the source edge, so padding at 0:0 would smear
      // the content edge across the area above/left of the rect; the margin
      // below makes that clamped edge transparent pad instead. The given
      // corners are therefore the PADDED BOX corners: content (inset by the
      // margin in source pixels) lands scaled to clip.width*sx(t) by
      // clip.height*sy(t) with its top-left at the legacy
      // x + anchorX - anchorX*sx(t) (likewise y), overlaid at 0:0.
      // The pad box is sized from edgeWidth/edgeHeight, which fall back to
      // clip.width/height when the asset never reported dimensions — the
      // real decoded frame can then be larger than the box. Require finite
      // positive asset dimensions and leave those clips on legacy scale.
      const constantSizeCandidate = hasCustomAnchor
        && Boolean(scaleXExpr || scaleYExpr)
        && Number.isFinite(asset.width) && (asset.width ?? 0) > 0
        && Number.isFinite(asset.height) && (asset.height ?? 0) > 0;
      // Final gate additionally requires the capped pad box to stay within
      // MAX_GATED_PAD_PIXELS (decided from the sized box below); until then
      // every candidate defaults to the byte-identical legacy transform.
      let useConstantSizePerspectiveScale = false;
      let transformFilters: string[] = [
        `scale='${scaleWExpr}':'${scaleHExpr}':flags=bicubic${scaleEval}`,
        ...(rotateChain ? [rotateChain.slice(1)] : []),
      ];
      if (constantSizeCandidate) {
        const perspectiveTimeVar = rotateSecShift !== 0
          ? `((on-1)/${fps})+(${rotateSecShift.toFixed(6)})`
          : `(on-1)/${fps}`;
        // Scale/rotation hold at the last real frame past secondary EOF:
        // tpad clones keep arriving with advancing `on`, but legacy
        // repeats the final scaled/rotated frame, so clamp on at the
        // expected real-frame count entering perspective. That count is
        // the trimmed source window (trimEnd-trimStart source seconds)
        // retimed by speed and resampled by the fps filter upstream:
        // round(window/speed * fps) — exactly clip.durationFrames when
        // the source suffices, the clamped window when it is short.
        // (Graph trim bounds are rounded to 4dp, so this can be off by
        // one frame at the boundary; that only shifts the hold point by
        // one cloned frame.) Position below stays unclamped.
        const realFrameCount = Math.max(1, Math.round(((trimEnd - trimStart) / speed) * fps));
        // Clone padding is needed when displayed canvas frames can run
        // past the secondary stream: a delayed start (framesync pairs
        // local k with canvas k, so the window ends realFrameCount
        // frames before the canvas window does) or a source shorter
        // than the clip (trim window clamped to asset duration).
        const needsTpad = clip.startFrame > 0 || realFrameCount < clip.durationFrames;
        const gatedBlendMode = ffmpegBlendModeForClip(clip);
        const perspectiveScaleTimeVar = needsTpad
          ? (rotateSecShift !== 0
            ? `((min(on,${realFrameCount})-1)/${fps})+(${rotateSecShift.toFixed(6)})`
            : `((min(on,${realFrameCount})-1)/${fps})`)
          : perspectiveTimeVar;
        const perspectiveScaleXExpr = motionExpression(clip.motionScaleX, rotSecPerFrame, perspectiveScaleTimeVar)
          ?? (Number.isFinite(clip.scaleX) ? clip.scaleX.toFixed(6) : '1.000000');
        const perspectiveScaleYExpr = motionExpression(clip.motionScaleY, rotSecPerFrame, perspectiveScaleTimeVar)
          ?? (Number.isFinite(clip.scaleY) ? clip.scaleY.toFixed(6) : '1.000000');
        const perspectiveRotDegExpr = motionExpression(clip.motionRot, rotSecPerFrame, perspectiveScaleTimeVar)
          ?? (Number.isFinite(clip.rotation) ? clip.rotation.toFixed(6) : '0.000000');
        const perspectiveAngleExpr = `(${perspectiveRotDegExpr})*PI/180`;
        // Position tracks are keyed to absolute timeline frames, but the
        // legacy overlay evaluates them on the CANVAS clock (t plus a
        // range-start shift), unlike scale/rotation which evaluate on
        // the PTS-reset secondary clock (hence rotateSecShift). The
        // perspective stream is also PTS-reset, and overlay framesync
        // pairs local frame k with canvas frame k by timestamp, so the
        // baked position must equal the legacy canvas-clock value at
        // that canvas frame: absolute frame = (on-1) + rangeStartFrame.
        // Adding clip.startFrame here would double-count it (spike-
        // verified: at canvas frame 30 with keys (30,40),(90,160) the
        // double-counted form displays x=100, legacy displays x=40).
        const perspectivePositionTimeVar = `((on-1)+(${rangeStartFrame}))/${fps}`;
        const perspectiveMotionXExpr = motionExpression(clip.motionX, rotSecPerFrame, perspectivePositionTimeVar);
        const perspectiveMotionYExpr = motionExpression(clip.motionY, rotSecPerFrame, perspectivePositionTimeVar);
        // Anchor compensation follows the canvas clock (unclamped), as
        // the legacy overlay pivot terms do; only the warp's own
        // scale/rotation (perspectiveScaleTimeVar above) hold past EOF.
        const perspectiveCanvasScaleXExpr = motionExpression(clip.motionScaleX, rotSecPerFrame, perspectivePositionTimeVar)
          ?? (Number.isFinite(clip.scaleX) ? clip.scaleX.toFixed(6) : '1.000000');
        const perspectiveCanvasScaleYExpr = motionExpression(clip.motionScaleY, rotSecPerFrame, perspectivePositionTimeVar)
          ?? (Number.isFinite(clip.scaleY) ? clip.scaleY.toFixed(6) : '1.000000');
        const perspectiveCanvasRotDegExpr = motionExpression(clip.motionRot, rotSecPerFrame, perspectivePositionTimeVar)
          ?? (Number.isFinite(clip.rotation) ? clip.rotation.toFixed(6) : '0.000000');
        const perspectiveCanvasAngleExpr = `(${perspectiveCanvasRotDegExpr})*PI/180`;
        const perspectivePosXExpr = perspectiveMotionXExpr ?? `${Math.round(clip.x)}`;
        const perspectivePosYExpr = perspectiveMotionYExpr ?? `${Math.round(clip.y)}`;
        // Entering-frame dimensions are NOT the probed asset dimensions:
        // probe.ts stores ffprobe's coded stream width/height verbatim and
        // no rotation/display size is stored anywhere on MediaAsset, while
        // FFmpeg autorotates by default (nothing here passes -noautorotate),
        // so a 90/270-degree source enters this transform with swapped
        // dimensions. Sizing pad/scale factors from the coded dims can
        // reject the pad or distort the rect. Normalize first instead: a
        // STATIC scale (constant output size, so hardened builds accept
        // it — only per-frame size changes trip CVE-2026-66036) makes the
        // entering size known regardless of coded/display orientation,
        // exactly as the legacy scale maps the full entering frame to
        // clip.width*sx. Crop (cropChain above) is untouched, so cropped
        // clips keep legacy crop-then-scale order.
        //
        // The reference size also retains source detail at zoom: per axis
        // it is the max of the clip dim and that axis's post-crop coded
        // dim (edgeWidth/edgeHeight). A plain clip-box reference would
        // discard hi-res detail the legacy full-res scale keeps at
        // scale 2. Taking the longest coded side on BOTH axes instead
        // would square the reference (16384x1024 -> 16384x16384) and its
        // perspective table can exceed allocation limits, so the pixel
        // cap below falls back to legacy past a safe pad area. Accepted
        // trade-off: for a rotated source the static scale may lose some
        // detail on the swapped axis versus a square reference, rather
        // than failing the export outright. The perspective maps the
        // full reference frame to the same destination rect, so net
        // geometry is unchanged in both orientations.
        const clipBoxWidth = Number.isFinite(clip.width)
          ? clip.width
          : (Number.isFinite(edgeWidth) && edgeWidth > 0 ? edgeWidth : 1);
        const clipBoxHeight = Number.isFinite(clip.height)
          ? clip.height
          : (Number.isFinite(edgeHeight) && edgeHeight > 0 ? edgeHeight : 1);
        const codedEdgeWidth = Number.isFinite(edgeWidth) && edgeWidth > 0 ? edgeWidth : 0;
        const codedEdgeHeight = Number.isFinite(edgeHeight) && edgeHeight > 0 ? edgeHeight : 0;
        const referenceWidth = Math.max(1, Math.round(Math.max(clipBoxWidth, codedEdgeWidth)));
        const referenceHeight = Math.max(1, Math.round(Math.max(clipBoxHeight, codedEdgeHeight)));
        const contentWidth = referenceWidth;
        const contentHeight = referenceHeight;
        const padMargin = 16;
        // The box must contain the furthest the content rect can reach on
        // the canvas. Evaluating the emitted scale formula over the whole
        // exported interval (absolute frames, as rotateSecShift maps local
        // t back to them), including backward extrapolation before the
        // first keyframe, gives a SIGNED scale range per axis —
        // extrapolated scales can go negative and flip the rect, so a
        // magnitude-only right-edge bound under-covers that case. The end
        // endpoint sits one frame past the last rendered frame so a
        // still-rising segment at clip end is covered. Both rect endpoints
        // at both scale extremes bound the extent:
        // e(0) = pos + anchor + s*(0-anchor) and
        // e(dim) = pos + anchor + s*(dim-anchor), matching contentPos
        // below. Content left of 0 needs no allocation (canvas clips it
        // as legacy); the box width must cover the right extent.
        const intervalStartFrame = clip.startFrame + rangeStartFrame;
        const intervalEndFrame = intervalStartFrame + Math.max(0, clip.durationFrames);
        const scaleRangeX = exportTrackRangeOverInterval(
          clip.motionScaleX, clip.scaleX, intervalStartFrame, intervalEndFrame,
        );
        const scaleRangeY = exportTrackRangeOverInterval(
          clip.motionScaleY, clip.scaleY, intervalStartFrame, intervalEndFrame,
        );
        // Position ranges over the same interval (fallback is the static
        // clip position, rounded exactly as the legacy overlay base).
        const positionRangeX = exportTrackRangeOverInterval(
          clip.motionX, perspectiveMotionXExpr ? clip.x : Math.round(clip.x), intervalStartFrame, intervalEndFrame,
        );
        const positionRangeY = exportTrackRangeOverInterval(
          clip.motionY, perspectiveMotionYExpr ? clip.y : Math.round(clip.y), intervalStartFrame, intervalEndFrame,
        );
        const extentCandidates = (
          range: { min: number; max: number },
          positionRange: { min: number; max: number },
          anchor: number,
          dim: number,
        ): number[] => {
          const values: number[] = [];
          for (const s of [range.min, range.max]) {
            for (const pos of [positionRange.min, positionRange.max]) {
              values.push(pos + anchor + s * (0 - anchor));
              values.push(pos + anchor + s * (dim - anchor));
            }
          }
          return values;
        };
        let extentRight = Math.max(...extentCandidates(scaleRangeX, positionRangeX, anchorX, clipBoxWidth));
        let extentBottom = Math.max(...extentCandidates(scaleRangeY, positionRangeY, anchorY, clipBoxHeight));
        if (rotDegExpr) {
          // Rotated: a corner's x/y over the angle interval is sinusoidal
          // with interior extrema, so endpoint evaluation alone is not a
          // sound bound. Use the anchor radius instead: every dest point
          // stays within |v| of the anchor dest point (base + anchor),
          // where v is a pre-rotation corner vector bounded per axis by
          // maxAbsScale * max(|anchor|, |dim-anchor|). This square bound
          // overshoots the true rotated extent, which the canvas cap and
          // pixel cap below then absorb.
          const cornerRadius = Math.hypot(
            Math.max(Math.abs(scaleRangeX.min), Math.abs(scaleRangeX.max))
              * Math.max(Math.abs(anchorX), Math.abs(clipBoxWidth - anchorX)),
            Math.max(Math.abs(scaleRangeY.min), Math.abs(scaleRangeY.max))
              * Math.max(Math.abs(anchorY), Math.abs(clipBoxHeight - anchorY)),
          );
          extentRight = positionRangeX.max + anchorX + cornerRadius;
          extentBottom = positionRangeY.max + anchorY + cornerRadius;
          if (needsTpad) {
            // Split clocks post-EOF: translation terms now span the
            // canvas-clock compensation and frozen centre/warp terms,
            // so bound by their radii sum (see corner derivation).
            const maxAbsSx = Math.max(Math.abs(scaleRangeX.min), Math.abs(scaleRangeX.max));
            const maxAbsSy = Math.max(Math.abs(scaleRangeY.min), Math.abs(scaleRangeY.max));
            // Frozen centre and warp share R_frozen*S_frozen: combined
            // they are R_frozen*S_frozen*(p - centre), whose norm over
            // content corners is hypot(sx*W/2, sy*H/2) — bounding them
            // separately would sum centre+warp radii and inflate the
            // box into the pixel-cap fallback for wide sources.
            const splitRadius = Math.hypot(
              maxAbsSx * Math.abs(anchorX - clipBoxWidth / 2),
              maxAbsSy * Math.abs(anchorY - clipBoxHeight / 2),
            ) + Math.hypot(maxAbsSx * (clipBoxWidth / 2), maxAbsSy * (clipBoxHeight / 2));
            extentRight = positionRangeX.max + anchorX + splitRadius;
            extentBottom = positionRangeY.max + anchorY + splitRadius;
          }
        } else if (needsTpad) {
          // Unrotated split clocks: left edge uses canvas-clock
          // compensation, right edge adds the frozen warp width.
          // Both scale extremes are candidates for each term.
          let splitRight = -Infinity;
          for (const pos of [positionRangeX.min, positionRangeX.max]) {
            for (const sxCanvas of [scaleRangeX.min, scaleRangeX.max]) {
              for (const sxFrozen of [scaleRangeX.min, scaleRangeX.max]) {
                const left = pos + anchorX - anchorX * sxCanvas;
                splitRight = Math.max(splitRight, left, left + clipBoxWidth * sxFrozen);
              }
            }
          }
          let splitBottom = -Infinity;
          for (const pos of [positionRangeY.min, positionRangeY.max]) {
            for (const syCanvas of [scaleRangeY.min, scaleRangeY.max]) {
              for (const syFrozen of [scaleRangeY.min, scaleRangeY.max]) {
                const top = pos + anchorY - anchorY * syCanvas;
                splitBottom = Math.max(splitBottom, top, top + clipBoxHeight * syFrozen);
              }
            }
          }
          extentRight = splitRight;
          extentBottom = splitBottom;
        }
        const uncappedBoxWidth = Math.max(1, Math.ceil(contentWidth) + 2 * padMargin, Math.ceil(extentRight));
        const uncappedBoxHeight = Math.max(1, Math.ceil(contentHeight) + 2 * padMargin, Math.ceil(extentBottom));
        // Cap only the pad allocation, never the transform: easing
        // extrapolation far outside the keyframes (easeIn at frame 0 for
        // keys at 300/301 gives scale 90001) would otherwise request a
        // multi-megapixel box for content the canvas clips anyway. The
        // cap keeps the full reference frame plus margins (the pad lower
        // bound below is reference + 2*margin, so pad always accepts the
        // static-scale output), and everything
        // up to the canvas edge; the destination corners below are sized
        // from the capped box, so the content mapping inside the canvas
        // is unchanged.
        const boxWidthCap = Math.ceil(Math.max(
          Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 0,
          contentWidth,
        )) + 2 * padMargin;
        const boxHeightCap = Math.ceil(Math.max(
          Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 0,
          contentHeight,
        )) + 2 * padMargin;
        const boxWidth = Math.max(Math.ceil(contentWidth) + 2 * padMargin, Math.min(uncappedBoxWidth, boxWidthCap));
        const boxHeight = Math.max(Math.ceil(contentHeight) + 2 * padMargin, Math.min(uncappedBoxHeight, boxHeightCap));
        const scaleFactorX = clipBoxWidth / contentWidth;
        const scaleFactorY = clipBoxHeight / contentHeight;
        const anchorXText = anchorX.toFixed(6);
        const anchorYText = anchorY.toFixed(6);
        const contentPosX = `(${perspectivePosXExpr})+(${anchorXText})-((${anchorXText})*(${perspectiveCanvasScaleXExpr}))`;
        const contentPosY = `(${perspectivePosYExpr})+(${anchorYText})-((${anchorYText})*(${perspectiveCanvasScaleYExpr}))`;
        let cornerX0 = `(${contentPosX})-(${((padMargin * scaleFactorX).toFixed(6))})*(${perspectiveScaleXExpr})`;
        let cornerY0 = `(${contentPosY})-(${((padMargin * scaleFactorY).toFixed(6))})*(${perspectiveScaleYExpr})`;
        let cornerX1 = `(${cornerX0})+(${((boxWidth * scaleFactorX).toFixed(6))})*(${perspectiveScaleXExpr})`;
        let cornerY1 = cornerY0;
        let cornerX2 = cornerX0;
        let cornerY2 = `(${cornerY0})+(${((boxHeight * scaleFactorY).toFixed(6))})*(${perspectiveScaleYExpr})`;
        let cornerX3 = cornerX1;
        let cornerY3 = cornerY2;
        if (rotDegExpr) {
          // Same affine as legacy, folded into the warp corners: legacy
          // scales, rotates about the scaled centre, then the overlay
          // pivot compensation (existing overlay section) places the
          // anchor point at base + anchor. Cancelling the rotate centre
          // and output-box centre leaves, for a reference-frame point p,
          // D(p) = base + anchor + R(angle) * (sx*(sfX*p.x - anchorX),
          // sy*(sfY*p.y - anchorY)) — T(position)*T(anchor)*R*S*T(-anchor)
          // in reference coordinates (p here is box coords minus margin).
          // Spike-verified against the legacy graph at 45 degrees (bbox
          // and quadrant centroids within ~1px on FFmpeg 9.1).
          // Ratios serialize at round-trip precision, not toFixed(6): here
          // the ratio is multiplied by a frame coordinate AND by the
          // animated scale, whose extrapolated values can reach ~90001,
          // amplifying a 5e-7 rounding error to tens of pixels. (The
          // unrotated margin/span constants are already products, so
          // toFixed(6) there is an absolute ~5e-7 error — negligible.)
          // Post-EOF split (delayed clips): legacy dest is
          // base+anchor - R_canvas(pivot_canvas-centre_canvas)
          // - R_frozen*centre_frozen + R_frozen*warp(p), with warp
          // scale/rotation frozen at the last real frame but the
          // compensation terms on the canvas clock. Pre-EOF (and at
          // start frame 0) the clocks coincide and the compact form
          // below reduces to exactly that.
          const diffCanvasX = `(${perspectiveCanvasScaleXExpr})*(${anchorXText}-(${clipBoxWidth / 2}))`;
          const diffCanvasY = `(${perspectiveCanvasScaleYExpr})*(${anchorYText}-(${clipBoxHeight / 2}))`;
          const centreFrozenX = `(${perspectiveScaleXExpr})*(${clipBoxWidth / 2})`;
          const centreFrozenY = `(${perspectiveScaleYExpr})*(${clipBoxHeight / 2})`;
          const rotatedCorner = (boxX: number, boxY: number): [string, string] => {
            const wx = `(${perspectiveScaleXExpr})*(${String(scaleFactorX)}*(${boxX - padMargin}))`;
            const wy = `(${perspectiveScaleYExpr})*(${String(scaleFactorY)}*(${boxY - padMargin}))`;
            if (needsTpad) {
              const tx = `(${perspectivePosXExpr})+(${anchorXText})-((${diffCanvasX})*cos(${perspectiveCanvasAngleExpr})-(${diffCanvasY})*sin(${perspectiveCanvasAngleExpr}))-(${centreFrozenX}*cos(${perspectiveAngleExpr})-(${centreFrozenY})*sin(${perspectiveAngleExpr}))`;
              const ty = `(${perspectivePosYExpr})+(${anchorYText})-((${diffCanvasX})*sin(${perspectiveCanvasAngleExpr})+(${diffCanvasY})*cos(${perspectiveCanvasAngleExpr}))-(${centreFrozenX}*sin(${perspectiveAngleExpr})+(${centreFrozenY})*cos(${perspectiveAngleExpr}))`;
              return [
                `(${tx})+((${wx})*cos(${perspectiveAngleExpr}))-((${wy})*sin(${perspectiveAngleExpr}))`,
                `(${ty})+((${wx})*sin(${perspectiveAngleExpr}))+((${wy})*cos(${perspectiveAngleExpr}))`,
              ];
            }
            const vx = `(${perspectiveScaleXExpr})*(${String(scaleFactorX)}*(${boxX - padMargin})-(${anchorXText}))`;
            const vy = `(${perspectiveScaleYExpr})*(${String(scaleFactorY)}*(${boxY - padMargin})-(${anchorYText}))`;
            return [
              `(${perspectivePosXExpr})+(${anchorXText})+((${vx})*cos(${perspectiveAngleExpr}))-((${vy})*sin(${perspectiveAngleExpr}))`,
              `(${perspectivePosYExpr})+(${anchorYText})+((${vx})*sin(${perspectiveAngleExpr}))+((${vy})*cos(${perspectiveAngleExpr}))`,
            ];
          };
          [cornerX0, cornerY0] = rotatedCorner(0, 0);
          [cornerX1, cornerY1] = rotatedCorner(boxWidth, 0);
          [cornerX2, cornerY2] = rotatedCorner(0, boxHeight);
          [cornerX3, cornerY3] = rotatedCorner(boxWidth, boxHeight);
        }
        // Delayed-start clips: overlay framesync pairs local frame k with
        // canvas frame k, but the trimmed secondary only carries
        // ~durationFrames frames, so past its EOF the overlay repeats the
        // final warped frame with its position frozen — while legacy
        // keeps evaluating position on the canvas clock over the same
        // repeated frame. Clone-pad before the warp when the rebased
        // start leaves a shortfall, so cloned frames flow through the
        // perspective with advancing `on` (position keeps moving; scale/
        // rotation expressions are clamped by their tracks at clip end
        // in the common case). Clones past the canvas end are never
        // pulled, and the pad pixel cap above bounds their size.
        // Blend clips get no clones: their overlay uses eof_action=pass,
        // so after secondary EOF the base passes through untouched
        // (legacy parity); cloning would keep blending warped frames
        // into that window instead.
        const tpadFilter = needsTpad && !gatedBlendMode
          ? `tpad=stop_mode=clone:stop_duration=${((clip.startFrame + clip.durationFrames + 2) / fps).toFixed(6)}`
          : null;
        if (boxWidth * boxHeight <= MAX_GATED_PAD_PIXELS) {
          useConstantSizePerspectiveScale = true;
          // Fade/opacity run BEFORE the warp on gated clips (suffix
          // chains below suppress their own copies): they are per-frame
          // uniform alpha ops, and tpad clones must inherit the last
          // real frame's faded alpha instead of reaching the fade end
          // state. Interior pixels are exact (uniform alpha commutes
          // with the warp); only edge interpolation can differ by a
          // few alpha levels versus applying them after.
          transformFilters = [
            ...(fadeChain ? [fadeChain.slice(1)] : []),
            ...(opacityChain ? [opacityChain.slice(1)] : []),
            `scale=${referenceWidth}:${referenceHeight}:flags=bicubic`,
            `pad=${boxWidth}:${boxHeight}:${padMargin}:${padMargin}:color=black@0`,
            ...(tpadFilter ? [tpadFilter] : []),
            `perspective=x0='${cornerX0}':y0='${cornerY0}':x1='${cornerX1}':y1='${cornerY1}'`
              + `:x2='${cornerX2}':y2='${cornerY2}':x3='${cornerX3}':y3='${cornerY3}'`
              + ':sense=destination:interpolation=cubic:eval=frame',
          ];
        }
      }
      const suffixFadeChain = useConstantSizePerspectiveScale ? '' : fadeChain;
      const suffixOpacityChain = useConstantSizePerspectiveScale ? '' : opacityChain;
      const transformChain = `,${transformFilters.join(',')}`;
      // Effects subgroups (#157): blur, grain and vignette are linear
      // single-input filters behind invert; clarity and glow need a two-frame
      // graph (clarity reads the source beside its own blur, glow screens two
      // frames), like a partial LUT does. Both therefore force the graph path
      // below, which is the same branch glow already took.
      const fx = effectsOf(clip);
      const fxFilters: string[] = [];
      const glow = fx?.glow;
      const clarity = fx?.clarity;
      if (fx?.blurRadius !== undefined) fxFilters.push(toFfmpegBlurFilter(fx.blurRadius));
      if (fx?.grain) fxFilters.push(toFfmpegGrainFilter(fx.grain));
      if (fx?.vignette) fxFilters.push(toFfmpegVignetteFilter(fx.vignette));
      if (grade && partialLut && !glow && !clarity) {
        const pre = toFfmpegPreLutChain(grade);
        const post = toFfmpegPostLutChain(grade);
        const preLut = `v${i}prelut`;
        const preA = `v${i}preA`;
        const preB = `v${i}preB`;
        const lutOut = `v${i}lut`;
        const blended = `v${i}blended`;
        const preSuffix = pre.length > 0 ? `,${pre.join(',')}` : '';
        filters.push(`[${trimmedLabel}]${processingBase}${preSuffix}[${preLut}]`);
        filters.push(`[${preLut}]split[${preA}][${preB}]`);
        filters.push(`[${preA}]${toFfmpegLutFilter(partialLut)}[${lutOut}]`);
        filters.push(
          `[${lutOut}][${preB}]blend=all_mode='normal':all_opacity=${String(partialLut.intensity)}[${blended}]`,
        );
        const postSuffix = [
          ...post,
          ...fxFilters,
          ...(edgeChain ? [edgeChain.slice(1)] : []),
          ...transformFilters,
          ...(suffixFadeChain ? [suffixFadeChain.slice(1)] : []),
          ...(suffixOpacityChain ? [suffixOpacityChain.slice(1)] : []),
        ];
        filters.push(
          postSuffix.length > 0
            ? `[${blended}]${postSuffix.join(',')}[${scaledLabel}]`
            : `[${blended}]null[${scaledLabel}]`,
        );
      } else if (glow || clarity || (grade && partialLut)) {
        // Graph path: an optional LUT blend first, then the linear
        // post-LUT stages, then the clarity and glow graphs at their canonical
        // slots (clarity before blur as upstream orders it, glow after
        // vignette), then edge/fades.
        let current: string;
        if (grade && partialLut) {
          const pre = toFfmpegPreLutChain(grade);
          const post = toFfmpegPostLutChain(grade);
          const preLut = `v${i}prelut`;
          const preA = `v${i}preA`;
          const preB = `v${i}preB`;
          const lutOut = `v${i}lut`;
          const blended = `v${i}blended`;
          const preSuffix = pre.length > 0 ? `,${pre.join(',')}` : '';
          filters.push(`[${trimmedLabel}]${processingBase}${preSuffix}[${preLut}]`);
          filters.push(`[${preLut}]split[${preA}][${preB}]`);
          filters.push(`[${preA}]${toFfmpegLutFilter(partialLut)}[${lutOut}]`);
          filters.push(
            `[${lutOut}][${preB}]blend=all_mode='normal':all_opacity=${String(partialLut.intensity)}[${blended}]`,
          );
          const mid = [...post, ...(clarity ? [] : fxFilters)];
          if (mid.length > 0) {
            const midLabel = `v${i}mid`;
            filters.push(`[${blended}]${mid.join(',')}[${midLabel}]`);
            current = midLabel;
          } else {
            current = blended;
          }
        } else {
          const mid = [...(grade && !partialLut ? toFfmpegColorChain(grade) : []), ...(clarity ? [] : fxFilters)];
          const midSuffix = mid.length > 0 ? `,${mid.join(',')}` : '';
          const midLabel = `v${i}mid`;
          filters.push(`[${trimmedLabel}]${processingBase}${midSuffix}[${midLabel}]`);
          current = midLabel;
        }
        if (clarity) {
          // Upstream's canonicalOrder puts detail.clarity ahead of blur.*, so
          // the linear fx filters are held back out of `mid` above and applied
          // here, after the graph. edgeWidth/edgeHeight are the post-crop frame
          // size, which is the frame this stage actually sees and the size the
          // preview blurs at.
          const clarified = `v${i}clarified`;
          filters.push(...toFfmpegClarityFilters(
            clarity, current, clarified, edgeWidth, edgeHeight, i,
          ));
          if (fxFilters.length > 0) {
            const afterFx = `v${i}afterFx`;
            filters.push(`[${clarified}]${fxFilters.join(',')}[${afterFx}]`);
            current = afterFx;
          } else {
            current = clarified;
          }
        }
        if (glow) {
          const glowA = `v${i}glowA`;
          const glowB = `v${i}glowB`;
          const glowOut = `v${i}glow`;
          const glowed = `v${i}glowed`;
          filters.push(`[${current}]split[${glowA}][${glowB}]`);
          const branch = [
            toFfmpegGlowThresholdFilter(glow),
            ...(glow.radius > 0 ? [toFfmpegBlurFilter(glow.radius)] : []),
            toFfmpegGlowScaleFilter(glow),
          ];
          filters.push(`[${glowA}]${branch.join(',')}[${glowOut}]`);
          filters.push(toFfmpegGlowBlendFilter(glowOut, glowB, glowed));
          current = glowed;
        }
        const tail = [
          ...(edgeChain ? [edgeChain.slice(1)] : []),
          ...transformFilters,
          ...(suffixFadeChain ? [suffixFadeChain.slice(1)] : []),
          ...(suffixOpacityChain ? [suffixOpacityChain.slice(1)] : []),
        ];
        filters.push(
          tail.length > 0
            ? `[${current}]${tail.join(',')}[${scaledLabel}]`
            : `[${current}]null[${scaledLabel}]`,
        );
      } else {
        const fxJoin = fxFilters.length > 0 ? `,${fxFilters.join(',')}` : '';
        filters.push(
          `[${trimmedLabel}]${processingBase}${colorChain}${fxJoin}${edgeChain}${transformChain}${suffixFadeChain}${suffixOpacityChain}[${scaledLabel}]`,
        );
      }

    // Overlay with enable condition (time window). Motion tracks (#535 v1)
    // drive x/y via piecewise-linear expressions in output seconds; the
    // expression is clamped outside the first/last keyframe, matching the
    // preview's evaluateMotion exactly. This chain runs on the CANVAS's own
    // timeline (`[lastLabel]`, never PTS-reset), so clip.startFrame is
    // already the right absolute position -- only a ranged export's rebase
    // of the canvas's own zero needs correcting for, via rangeStartFrame.
    const secPerFrame = 1 / fps;
    const positionSecShift = rangeStartFrame / fps;
    const positionTimeVar = positionSecShift !== 0 ? `(t)+(${positionSecShift.toFixed(6)})` : 't';
    const motionXExpr = motionExpression(clip.motionX, secPerFrame, positionTimeVar);
    const motionYExpr = motionExpression(clip.motionY, secPerFrame, positionTimeVar);
    // Quoted: a motion expression contains commas (if/lte segments), which
    // the filter parser would otherwise read as option separators — the
    // graph then fails with "No option name near ...".
    let posX = motionXExpr ?? `${Math.round(clip.x)}`;
    let posY = motionYExpr ?? `${Math.round(clip.y)}`;

    if (useConstantSizePerspectiveScale) {
      // The perspective box already sits at canvas coordinates (its
      // destination corners carry the anchor/scale/position translation),
      // so the legacy pivot compensation — and its overlay_w/h terms —
      // must not be applied a second time. Blend clips (now gated in)
      // feed this 0:0 overlay into the same blended graph as legacy:
      // the warped frame's transparent pad composites identically there
      // (spike-verified pixel-identical for multiply/screen).
      posX = '0';
      posY = '0';
    } else if (hasCustomAnchor) {
      const anchorXText = anchorX.toFixed(6);
      const anchorYText = anchorY.toFixed(6);
      const positionScaleXExpr = motionExpression(
        clip.motionScaleX,
        secPerFrame,
        positionTimeVar,
      ) ?? (Number.isFinite(clip.scaleX) ? clip.scaleX.toFixed(6) : '1.000000');
      const positionScaleYExpr = motionExpression(
        clip.motionScaleY,
        secPerFrame,
        positionTimeVar,
      ) ?? (Number.isFinite(clip.scaleY) ? clip.scaleY.toFixed(6) : '1.000000');
      const positionRotExpr = motionExpression(
        clip.motionRot,
        secPerFrame,
        positionTimeVar,
      ) ?? (Number.isFinite(clip.rotation) && clip.rotation !== 0
        ? clip.rotation.toFixed(6)
        : '0.000000');
      const boxWidthText = Number.isFinite(clip.width) ? clip.width.toFixed(1) : '0.0';
      const boxHeightText = Number.isFinite(clip.height) ? clip.height.toFixed(1) : '0.0';

      if (rotDegExpr) {
        // FFmpeg rotates around the scaled frame centre. Align the requested
        // native pivot by subtracting the rotated output centre and the
        // rotated vector from that centre to the scaled anchor. This is the
        // same T(position)·T(anchor)·R·S·T(-anchor) matrix as geometry.rs.
        const pivotX = `(${anchorXText})*(${positionScaleXExpr})`;
        const pivotY = `(${anchorYText})*(${positionScaleYExpr})`;
        const centerX = `(${boxWidthText})*(${positionScaleXExpr})/2`;
        const centerY = `(${boxHeightText})*(${positionScaleYExpr})/2`;
        const angle = `(${positionRotExpr})*PI/180`;
        posX = `(${posX})+(${anchorXText})-(overlay_w/2)-((${pivotX})-(${centerX}))*cos(${angle})+((${pivotY})-(${centerY}))*sin(${angle})`;
        posY = `(${posY})+(${anchorYText})-(overlay_h/2)-((${pivotX})-(${centerX}))*sin(${angle})-((${pivotY})-(${centerY}))*cos(${angle})`;
      } else {
        // With no rotation, the native matrix's translation reduces to
        // position + anchor - scaledAnchor. This is the scale-only pivot
        // correction and leaves the legacy default-anchor path untouched.
        posX = `(${posX})+(${anchorXText})-((${anchorXText})*(${positionScaleXExpr}))`;
        posY = `(${posY})+(${anchorYText})-((${anchorYText})*(${positionScaleYExpr}))`;
      }
    }
    const ffmpegBlendMode = ffmpegBlendModeForClip(clip);
    if (ffmpegBlendMode) {
      filters.push(
        ...buildBlendedOverlayGraph(
          i, lastLabel, scaledLabel, overlayOut, ffmpegBlendMode,
          posX, posY, inTime, outTime,
        ),
      );
    } else {
      // Normal/absent/unknown modes stay on the byte-for-byte legacy path.
      filters.push(
        `[${lastLabel}][${scaledLabel}]overlay=x='${posX}':y='${posY}':enable='between(t,${inTime.toFixed(4)},${outTime.toFixed(4)})'${overlayOut}`,
      );
    }

    if (i < lastVideoIndex) {
      lastLabel = `v${i}out`;
    }
  }

  return filters.join(';');
}
