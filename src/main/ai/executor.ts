/**
 * Tool Executor — runs tool calls against the EditorController.
 * Shared by both the in-app agent and the MCP server.
 */

import { z } from 'zod';
import { execFile } from 'child_process';
import fsSync from 'fs';
import fs from 'fs/promises';
import { writeProjectFile } from '../services/project-writer';
import os from 'os';
import path from 'path';
import { nanoid } from 'nanoid';
import {
  getToolByName,
  MAX_REFERENCE_IMAGE_BYTES,
  REFERENCE_IMAGE_EXTENSIONS,
  type ToolName,
} from './tools';
import { defaultSkillsDir, loadSkillBody } from './skills';
import { clampFrame, MAX_FRAME } from '../../shared/utils/safe-number';
import type { TrimEdge } from '../../shared/editor/controller';
import type { BlendMode } from '../../shared/types/blend-mode';
import { detectSilenceForFile } from '../media/audio-envelope';
import { loadSilenceSettings } from '../media/silence-settings';
import {
  audioTrackStableId,
  describeAudioTracks,
  extractAudioTrack,
  probeAudioTracks,
  probeMedia,
  resolveAudioTrack,
  type AudioTrackInfo,
} from '../media/probe';
import { clipTrimSeconds, effectiveSpeed, secondsToProjectFrames, timelineFrameForSourceSeconds } from '../../shared/media/source-time';
import {
  configuredProvidersFor,
  listGenerationProviders,
  runGeneration,
  validateGenerationDuration,
} from '../generation/manager';
import type { GenerationProvider, GenerationType } from '../generation/types';

/** Bounded wait for a provider render; video gens can be minutes. */
const GENERATION_TIMEOUT_MS = 600_000;
/** Deadline for one remote transcription request/response (executor paths). */
const TRANSCRIPTION_TIMEOUT_MS = 600_000;
import { resolveSilenceConfig, type SilenceConfig, type SilentRange } from '../../shared/audio/silence-detector';
import {
  mapSilenceRangesToTimeline,
  resolveSilenceScope,
  type OmittedSilenceRange,
  type SilenceScopeResolution,
  type SilenceTrackScope,
} from '../../shared/editor/silence-scoping';
import { mergeRippleRanges, type RippleRange } from '../../shared/editor/ripple';
import { diffMarkers } from '../../shared/editor/markers';
import { timelineContentEnd } from '../../shared/editor/edit-points';
import { sanitizeCrop } from '../../shared/media/source-crop';
import { sanitizeMotion } from '../../shared/media/motion';
import {
  SHAPE_ANIMATION_PRESETS,
  sanitizeShapeFillColor,
  sanitizeShapeKind,
  sanitizeShapeStrokeColor,
  sanitizeShapeStrokeWidth,
  shapePresetMotion,
  type ShapeAnimationPreset,
} from '../../shared/editor/shape';
import { mergeChromaKey } from '../../shared/editor/chroma-key';
import {
  applyTitleFillMode,
  applyTitleShadowPatch,
  applyTitleTextAnimationPatch,
  sanitizeTitleTracking,
  sanitizeTitleText,
  titleAlignOf,
  titleAnchorNormalized,
  titleBoxOriginForAnchor,
  sanitizeTitleVariationItal,
  sanitizeTitleVariationSlnt,
  sanitizeTitleVariationWdth,
  sanitizeTitleVariationWght,
} from '../../shared/editor/title';
import {
  applyTitleStyleBackgroundPatch,
  applyTitleStyleOutlinePatch,
  hasTitleStylePatchFields,
  mergeTitleStylePatch,
} from './title-style-patch';
import {
  applyGradePresetTo,
  capturePresetFromClip,
  parseGradePresetPropagateMode,
  resolveGradePresetPropagation,
  type GradePresetPropagateMode,
} from '../../shared/editor/grade-preset-store';
import {
  getGradePresetRepository,
  type GradePresetRepository,
} from '../grade-preset-repository';
import {
  gradeCurvesEqual,
  gradeWheelsEqual,
  hasColorGrade,
  hueCurvesEqual,
  isIdentityGradeCurve,
  isIdentityGradeWheels,
  isIdentityHueCurves,
  parseGradeCurvePatch,
  parseGradeWheelsPatch,
  parseHueCurvesPatch,
  sanitizeColorGrade,
  sanitizeGradeCurve,
  sanitizeGradeWheels,
  sanitizeHueCurves,
  type GradeCurve,
  type GradeCurvePatch,
  type GradeWheels,
  type GradeWheelsPatch,
  type HueCurves,
  type HueCurvesPatch,
} from '../../shared/editor/color-grade';
import { lutRefsEqual, sanitizeLutRef, type LutRef } from '../../shared/editor/lut';
import {
  DEFAULT_CLARITY,
  DEFAULT_GLOW,
  DEFAULT_GRAIN,
  DEFAULT_VIGNETTE,
  EFFECT_LIMITS,
  claritiesEqual,
  glowsEqual,
  grainsEqual,
  hasEffects,
  parseClarityPatch,
  parseGlowPatch,
  parseGrainPatch,
  parseVignettePatch,
  sanitizeBlurRadius,
  sanitizeClarity,
  sanitizeGlow,
  sanitizeGrain,
  sanitizeVignette,
  vignettesEqual,
  type ClarityPatch,
  type GlowPatch,
  type GrainPatch,
  type VignettePatch,
} from '../../shared/editor/effects';
import { sanitizeEq } from '../../shared/audio/eq';
import { hasCompressor, mergeCompressor, normalizeCompressor } from '../../shared/audio/compressor';
import { noiseReductionOf } from '../../shared/audio/denoise';
import { diagnoseTimeline } from '../../shared/editor/diagnostics';
import { folderAssetCount } from '../../shared/media/folders';
import { normalizePlan, planSummary, type PlanStep } from '../../shared/editor/plan';
import { sanitizeVolumeKeyframes } from '../../shared/audio/volume-keyframes';
import { isValidWordTiming, normalizeCaptionPlanOptions, planCaptions } from '../../shared/captions/planner';
import { CaptionPrepQueue } from '../../shared/captions/prep';
import { applyCaptionCues, applyCaptionPlacements, resolveCaptionPlacements } from '../../shared/captions/apply';
import { captionGroupTextClipIds } from '../../shared/captions/group';
import { resolveTimelineTrackTranscriptionScope, type TimelineTranscriptionScope } from '../../shared/captions/track-scope';
import {
  buildSessionWords,
  CUT_AGGRESSIVENESS_KEPT_GAP_MS,
  hasSameWordMapping,
  msToFrames,
  normalizedWordMatch,
  parseWordMatches,
  parseWordSpans,
  resolveAutomaticTranscriptionTargets,
  resolveTrackTranscriptionTargets,
  snapshotTarget,
  wordCutRanges,
  type CutAggressiveness,
  type SessionWord,
  type SourceWord,
  type TranscriptSession,
} from '../../shared/captions/transcript-session';
import {
  groupSessionWordsIntoPhrases,
  staleReasonForTranscriptSession,
  type TranscriptDocumentResult,
  type TranscriptDocumentRow,
} from '../../shared/captions/transcript-document';
import type { TranscriptionResult } from './transcribe';
import {
  readTranscriptCacheEntriesForAssets,
  resolveTranscriptCacheDir,
  statAssetIdentity,
  storeTranscriptCacheEntry,
  type TranscriptCacheEntry,
} from './transcript-cache';
import {
  DEFAULT_LOCAL_MODEL,
  isKnownLocalModel,
  normalizeSttEngine,
  probeLocalBinary,
  resolveLocalSttPaths,
  resolveSttEngine,
  runLocalTranscription as runWhisperLocal,
} from '../media/whisper-local';
import { parseFcpxml } from '../../shared/fcpxml/importer';
import { exportFcpxmlWithReport } from '../../shared/fcpxml/exporter';
import { applyImportedAdjustments, applyImportedTitleStyle, degenerateRateRefusal, frameRescaler, withProjectKeyframeFrames } from '../../shared/fcpxml/apply';
import { createHash } from 'crypto';
import { validateLutFile } from '../media/lut-loader';
import { inspectFramePath, rgbaToPng } from '../media/frame-png';
import {
  MAX_CANVAS_EDGE,
  aspectRatioLabel,
  findQualityPreset,
  parseAspectRatio,
  resolutionForAspectRatio,
  resolutionForQuality,
} from '../../shared/project/aspect-ratio';
import { createEmptyProject } from '../../shared/types/project';
import type { Clip, MediaAsset, ProjectSettings, Timeline } from '../../shared/types/project';
import type { ExportEventSink, ExportOptions } from '../media/exporter';
import { EditorController } from '../../shared/editor/controller';
import { markSessionDocumentSwitch, sessionDocumentEpochOf } from '../session-project-path';
import { sessionForController } from '../sessions';

export interface ToolResult {
  success: boolean;
  data?: unknown;
  error?: string;
}

/**
 * Scope a timeline inspection, not its editable state. Windows keeps its
 * flat clip/track representation (including both linked A/V halves).
 * Match full half-open intervals; do not trim, rebase, or mutate anything.
 */
function readTimelineWindow(timeline: Timeline, start: number, end: number | undefined, fps: number) {
  const totalFrames = timelineContentEnd(timeline.clips);
  // A legacy project (or a placement whose independently bounded start and
  // duration sum past the limit) can otherwise report an unroundtrippable
  // window or non-finite extent. Even an explicit in-range window reports
  // the whole scope's extent, so refuse rather than clamp or hide bad clips.
  if (!Number.isSafeInteger(totalFrames) || totalFrames < 0 || totalFrames > MAX_FRAME + 1
    || timeline.clips.some((clip) => !Number.isSafeInteger(clip.startFrame)
      || clip.startFrame < 0 || clip.startFrame > MAX_FRAME
      || !Number.isSafeInteger(clip.durationFrames) || clip.durationFrames < 1
      || clip.durationFrames > MAX_FRAME
      || clip.startFrame + clip.durationFrames > MAX_FRAME + 1)) {
    throw new Error('Invalid timeline window: scope contains unsupported clip frame geometry. Omit window bounds to inspect the scope.');
  }
  // Point markers may sit at or beyond the last clip. An open-ended read
  // must include those too, and its effective window must not invert.
  const validMarkerTimes = (marker: NonNullable<Timeline['markers']>[number]) =>
    Number.isSafeInteger(marker?.startFrame) && marker.startFrame >= 0
    && Number.isSafeInteger(marker.durationFrames) && marker.durationFrames >= 0
    && marker.startFrame + marker.durationFrames <= MAX_FRAME;
  const windowEnd = end ?? (timeline.markers ?? []).reduce(
    (extent, marker) => validMarkerTimes(marker)
      ? Math.max(extent, marker.startFrame + Math.max(1, marker.durationFrames))
      : extent,
    Math.max(start, totalFrames),
  );
  const overlaps = (at: number, duration: number) => duration > 0 && at < windowEnd && at + duration > start;
  const totals = new Map<string, number>();
  const truncated = new Set<string>();
  const clips = timeline.clips.filter((clip) => {
    totals.set(clip.trackId, (totals.get(clip.trackId) ?? 0) + 1);
    const visible = overlaps(clip.startFrame, clip.durationFrames);
    if (!visible) truncated.add(clip.trackId);
    return visible;
  });
  const tracks = timeline.tracks.map((track) => truncated.has(track.id)
    ? { ...track, totalClips: totals.get(track.id)! }
    : track);
  const markers = timeline.markers?.filter((marker) => validMarkerTimes(marker) && (marker.durationFrames === 0
    ? marker.startFrame >= start && marker.startFrame < windowEnd
    : overlaps(marker.startFrame, marker.durationFrames)));

  return {
    ...timeline, tracks, clips,
    ...(markers === undefined ? {} : { markers }),
    // Explicit end bounds describe the actual requested window, even beyond
    // content. totalFrames separately reports the scope's true clip extent.
    window: [start, windowEnd] as [number, number],
    totalFrames,
    durationSeconds: totalFrames / (Number.isFinite(fps) && fps > 0 ? fps : 1),
  };
}

/**
 * Arguments a tool accepts, as validated by its Zod schema in `tools.ts`.
 *
 * `dispatch` switches on the tool name, which TypeScript cannot use to narrow
 * an argument bag, so each case re-asserts its own schema's shape with
 * `toolArgs` instead of reading it as `any`. The runtime guard is the `parse`
 * in `execute`; these types only describe what it already proved.
 */
type ToolEntry<N extends ToolName> = Extract<NonNullable<ReturnType<typeof getToolByName>>, { name: N }>;
type ToolArgsFor<N extends ToolName> = z.infer<ToolEntry<N>['parameters']>;
type ToolArgsUnion = ToolArgsFor<ToolName>;

function toolArgs<N extends ToolName>(_name: N, raw: ToolArgsUnion): ToolArgsFor<N> {
  return raw as ToolArgsFor<N>;
}

/** Omitted detected spans grouped by reason, or null when none were omitted. */
function omissionCounts(
  omitted: readonly OmittedSilenceRange[],
): Record<OmittedSilenceRange['reason'], number> | null {
  if (omitted.length === 0) return null;
  const counts = { 'outside-clip': 0, 'invalid-range': 0 } as Record<
    OmittedSilenceRange['reason'],
    number
  >;
  for (const span of omitted) counts[span.reason] += 1;
  return counts;
}

/**
 * A receipt note for detected spans that produced no cut.
 *
 * A span with no overlap in a clip is omitted rather than clamped to the
 * nearest edge, because clamping would cut audio the detector never called
 * silent. That decision is only honest if it is reported: without this note the
 * receipt reads as an absence of silence in audio that has some.
 */
function omissionNote(
  removedSomething: boolean,
  counts: Record<OmittedSilenceRange['reason'], number>,
): string {
  const total = counts['outside-clip'] + counts['invalid-range'];
  const why = [
    ...(counts['outside-clip'] > 0 ? [`${counts['outside-clip']} outside any clip's trimmed window`] : []),
    ...(counts['invalid-range'] > 0 ? [`${counts['invalid-range']} with invalid timings`] : []),
  ].join(', ');
  const spans = `silent span${total === 1 ? '' : 's'}`;
  return removedSomething
    ? `${total} detected ${spans} produced no cut: ${why}.`
    : `The detector found ${total} ${spans}, but ${why} — nothing was removed.`;
}

/**
 * Speed-quantization delta notes (upstream trim_clips 46b297e).
 *
 * Upstream quantizes each clip's timeline delta through its source window
 * (`sourceDelta = round(delta * speed)`, then back with
 * `round(sourceShift / speed)`) and notes a linked partner whose quantized
 * move differs from the lead's. Windows applies ONE timeline delta to a
 * linked group and rebuilds every source window as
 * `inPoint + round(durationFrames * speed)` (`sourceWindowForSlice`, and
 * `setClipSpeed` for the speed setter), so the quantity that snaps here is
 * the SOURCE span change: measured before/after, against the exact
 * `durationDelta * effectiveSpeed(speed)`. Receipt-layer only — these
 * helpers read clips, they never write them.
 */
const QUANTIZATION_EPSILON = 1e-9;

/** An exact (pre-rounding) frame count, without float noise such as 86.249999. */
function formatExactFrames(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function sourceSpanFrames(clip: { inPoint: number; outPoint: number }): number {
  return clip.outPoint - clip.inPoint;
}

/**
 * Turn `set_project_settings` arguments into concrete fps/width/height
 * (upstream PR #417's `validateProjectSettings` + `resolve(for:)`).
 *
 * The rules, all of which are refusals rather than silent corrections:
 *
 *   - at least one field must be present;
 *   - width and height only arrive together;
 *   - explicit dimensions cannot be mixed with aspectRatio or quality, since
 *     that would make the resulting canvas ambiguous;
 *   - aspectRatio preserves the current short edge unless quality overrides it.
 *
 * Exported so the contract is testable without an agent transport.
 */
export function resolveProjectSettings(
  args: {
    fps?: number;
    width?: number;
    height?: number;
    aspectRatio?: string;
    quality?: string;
  },
  current: ProjectSettings,
): { fps?: number; width?: number; height?: number } {
  const hasWidth = args.width !== undefined;
  const hasHeight = args.height !== undefined;

  if (
    args.fps === undefined
    && !hasWidth
    && !hasHeight
    && args.aspectRatio === undefined
    && args.quality === undefined
  ) {
    throw new Error('Provide at least one of: fps, width, height, aspectRatio, quality');
  }
  if (hasWidth !== hasHeight) {
    throw new Error('Provide both width and height');
  }
  if (hasWidth && (args.aspectRatio !== undefined || args.quality !== undefined)) {
    throw new Error("Explicit dimensions can't be combined with aspectRatio or quality");
  }

  const quality = args.quality === undefined ? undefined : findQualityPreset(args.quality);
  if (args.quality !== undefined && !quality) {
    throw new Error(`Unknown quality '${args.quality}'.`);
  }

  let size = { width: args.width ?? current.width, height: args.height ?? current.height };
  if (args.aspectRatio !== undefined) {
    // parseAspectRatio / resolutionForAspectRatio raise AspectRatioError with a
    // user-facing message; let it surface unchanged.
    size = resolutionForAspectRatio(
      parseAspectRatio(args.aspectRatio),
      quality?.shortEdge ?? Math.min(current.width, current.height),
    );
  } else if (quality) {
    size = resolutionForQuality(quality, size);
  }

  const changesResolution = hasWidth || args.aspectRatio !== undefined || quality !== undefined;
  if (
    size.width < 1
    || size.height < 1
    || (changesResolution && (size.width > MAX_CANVAS_EDGE || size.height > MAX_CANVAS_EDGE))
  ) {
    throw new Error(
      `Resolution must be positive and no larger than ${MAX_CANVAS_EDGE} pixels on either edge`,
    );
  }

  return {
    ...(args.fps === undefined ? {} : { fps: args.fps }),
    // Leave the resolution untouched when nothing asked to change it, so an
    // fps-only edit preserves an oversized legacy canvas.
    ...(changesResolution ? { width: size.width, height: size.height } : {}),
  };
}

/** A validated reference image, or the exact reason the call is refused. */
export type ReferenceImageCheck = { ok: true; path: string } | { ok: false; error: string };

/**
 * Boundary check for `generate_media`'s reference image.
 *
 * The path is untrusted input from a model or an MCP client, so every fact is
 * established here, before a provider is contacted and before the project is
 * touched: which model it is aimed at, that the path is absolute, that it is a
 * readable file of a supported image type, and that it is within the size cap.
 * Every refusal names its reason, mirroring the LUT-path contract, so a bad
 * reference costs no provider call instead of silently degrading the result.
 *
 * A reference is only accepted for image generation: the fal.ai and Replicate
 * adapters put it in the image input their image models read. Their video
 * models take a first frame under a different parameter, and Higgs Field is
 * video-only with a hosted-URL parameter, so a reference there would be
 * dropped or rejected rather than shape the result. Refused, not ignored.
 * Exported so the contract is testable without a generation transport.
 */
export function validateReferenceImage(
  raw: string,
  target: { type: GenerationType; providerName: string; model: string },
): ReferenceImageCheck {
  if (target.type !== 'image') {
    return {
      ok: false,
      error: `${target.providerName} ${target.model} is a ${target.type} model and reads no reference image, so it would be ignored. Drop referenceImagePath, or generate the image first and place it on the timeline with add_clip.`,
    };
  }

  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (candidate.length === 0) {
    return { ok: false, error: 'referenceImagePath is empty.' };
  }
  if (!path.isAbsolute(candidate)) {
    return { ok: false, error: `referenceImagePath must be an absolute path (got "${candidate}").` };
  }

  let stats: fsSync.Stats;
  try {
    stats = fsSync.statSync(candidate);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { ok: false, error: `Reference image not found: ${candidate}` };
    return {
      ok: false,
      error: `Reference image could not be read: ${candidate} (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  if (!stats.isFile()) return { ok: false, error: `Reference image is not a file: ${candidate}` };

  const extension = path.extname(candidate).toLowerCase();
  if (!REFERENCE_IMAGE_EXTENSIONS.includes(extension)) {
    return {
      ok: false,
      error: `Reference image must be one of ${REFERENCE_IMAGE_EXTENSIONS.join(', ')} (got "${extension || candidate}").`,
    };
  }

  if (stats.size === 0) return { ok: false, error: `Reference image is empty: ${candidate}` };
  if (stats.size > MAX_REFERENCE_IMAGE_BYTES) {
    const mib = (bytes: number): string => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
    return {
      ok: false,
      error: `Reference image is ${mib(stats.size)}; the cap is ${mib(MAX_REFERENCE_IMAGE_BYTES)}: ${candidate}`,
    };
  }

  return { ok: true, path: candidate };
}

/** Injected capability seams — Electron-bound defaults live in ./ipc. */
export interface ToolExecutorDeps {
  /**
   * OpenAI-compatible runtime (baseUrl + decrypted key) for audio
   * transcription. Null = no usable provider configured.
   */
  getTranscriptionRuntime?: () => Promise<{ baseUrl: string; apiKey: string } | null>;
  /**
   * Desktop app-data directory for the local whisper.cpp engine (#39).
   * Null = local transcription unavailable (tests, non-Electron hosts).
   * Defaults to Electron userData in the main process.
   */
  getLocalSttDir?: () => Promise<string | null> | string | null;
  /**
   * Directory of the per-asset transcript cache (upstream
   * TranscriptCache disk store, #504/#557). Null = cache disabled
   * (tests, non-Electron hosts). Defaults to Electron
   * userData/transcripts in the main process.
   */
  getTranscriptCacheDir?: () => string | null;
  /**
   * Local transcription runner. Defaults to the real whisper.cpp runner;
   * tests inject a stub so `transcribe_audio` is covered without a binary.
   */
  runLocalTranscription?: (input: {
    audioPath: string;
    language?: string;
    modelId: string;
    /** Absolute ffprobe stream index of the selected embedded audio stream (#429). */
    audioStreamIndex?: number;
    /** Stable ffprobe id of the selected stream (#429). */
    audioTrackId?: string;
  }) => Promise<TranscriptionResult>;
  /**
   * Audio-stream enumeration/extraction for transcribe_audio track
   * selection (#429). Defaults to ffprobe/ffmpeg in ../media/probe;
   * tests inject fakes so no media binary is needed.
   */
  probeAudioTracks?: (filePath: string) => Promise<AudioTrackInfo[]>;
  extractAudioTrack?: (filePath: string, track: AudioTrackInfo) => Promise<string>;
  /**
   * Vision runtime for `describe_media` (BYOK; Anthropic or
   * OpenAI-compatible). Null = no usable vision provider configured.
   * Tests inject a stub so no network is needed.
   */
  getVisionRuntime?: () => Promise<{
    kind: 'anthropic' | 'openai-compatible';
    baseUrl?: string;
    apiKey: string;
    model: string;
    providerId?: string;
  } | null>;
  /**
   * Vision transport stub. Defaults to the real `./describe` module;
   * tests inject a fake so `describe_media` is covered without network.
   */
  describeImage?: (
    runtime: {
      kind: 'anthropic' | 'openai-compatible';
      baseUrl?: string;
      apiKey: string;
      model: string;
      providerId?: string;
    },
    imagePath: string,
  ) => Promise<{ description: string; model: string; provider: string }>;
  /**
   * FFmpeg export runner. Defaults to the real exporter (`media/exporter`);
   * tests inject a fake so `export_project` is covered without encoding.
   */
  runExport?: (
    project: ReturnType<EditorController['getProject']>,
    options: ExportOptions,
    sink: ExportEventSink,
  ) => Promise<void>;
  /**
   * Session plan updates (L3). The plan is UI state, so the executor reports
   * it outward instead of storing it anywhere near the project.
   */
  onPlanUpdate?: (plan: PlanStep[]) => void;
  /**
   * Skills root for `load_skill` (Track 2, L7). Defaults to the bundled
   * `skills/` directory; tests inject a fixture root.
   */
  skillsDir?: string;
  /** App-wide named preset repository shared by IPC, Agent, and MCP. */
  gradePresets?: GradePresetRepository;
}

/**
 * Electron userData for the local STT engine. Electron-absent hosts (unit
 * tests) resolve null so the resolver treats local as unavailable.
 */
async function defaultLocalSttDir(): Promise<string | null> {
  try {
    const { app } = await import('electron');
    const dir = (app as { getPath?: (name: string) => string } | undefined)?.getPath?.('userData');
    return typeof dir === 'string' && dir.length > 0 ? dir : null;
  } catch {
    return null;
  }
}

export class ToolExecutor {
  private deps: ToolExecutorDeps;
  private gradePresets: GradePresetRepository;
  /**
   * The remembered transcript session (upstream PR #429 `TranscriptSession`):
   * created by a timeline-scoped `transcribe_audio`, consumed by
   * `remove_words`. In-memory only, one per executor (one per editor
   * controller on every surface), and cleared on a document switch — the
   * local analog of upstream's bindProject clearing it.
   */
  private lastTranscriptSession: TranscriptSession | null = null;
  /**
   * Grouped Index rows for the remembered session, cached per session
   * object: a transcribe refresh remembers a new session object and a
   * document switch clears both, so identity is the invalidation.
   * Source drift between refreshes is caught by the snapshot check in
   * getTranscriptDocumentForIndex, not by this cache.
   */
  private transcriptDocumentCache: { session: TranscriptSession; rows: TranscriptDocumentRow[] } | null = null;
  constructor(private editor: EditorController, deps: ToolExecutorDeps = {}) {
    this.deps = deps;
    this.gradePresets = deps.gradePresets ?? getGradePresetRepository();
  }

  /**
   * Record which .vproj the session behind this controller now holds.
   *
   * Every surface builds an executor from a controller — this session's for the
   * in-app agent and for `editor:execute`, a freshly resolved one per MCP
   * request — and the controller names its session exactly once, in
   * `createSession`. So the identity is main's own and no caller supplies it.
   * An executor over a controller no session owns (a unit test, the windowless
   * `--mcp-server` mode that has no window at all) has no record to keep and
   * says nothing.
   */
  private rememberSessionPath(filePath: string | null): void {
    this.lastTranscriptSession = null;
    this.transcriptDocumentCache = null;
    // A document switch, not a path write: this is the main-initiated
    // replacement of the session's document (new_project / open_project
    // below, the only callers), so it also draws the next document epoch.
    // The epoch is what lets a window tell that switch from an ordinary
    // edit on the document it already holds — including the untitled to
    // untitled and same-path reopen cases a path comparison cannot see --
    // and clear its history instead of adopting the new document on top
    // of the old one's entries. Ordinary adoptProject edits (FCPXML
    // import, media folder ops) never come through here and never draw one.
    const session = sessionForController(this.editor);
    if (session) markSessionDocumentSwitch(session, filePath);
  }

  async execute(toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = getToolByName(toolName);
    if (!tool) {
      return { success: false, error: `Unknown tool: ${toolName}` };
    }

    // Validate args against schema
    try {
      const validated = tool.parameters.parse(args);
      return await this.dispatch(toolName, validated);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return { success: false, error: `Validation error: ${err.issues.map((e) => e.message).join(', ')}` };
      }
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * trim_clips — batch edge trims by absolute project frames, optionally
   * rippling, as one undoable action (upstream `upstream/trim-clips`
   * 46b297e). Validation runs against the current state before any mutation,
   * so a refused call changes nothing; the edits then execute through the
   * same trimClipEdge domain operation the UI drag uses, inside one
   * controller transaction so the whole batch is a single undo step. Because
   * each edit reads live state, an earlier extend that overwrites a later
   * edit's clip is reported and skipped rather than corrupting the timeline.
   */
  private trimClips(args: {
    edits: { clipId: string; startFrame?: number; endFrame?: number }[];
    ripple?: boolean;
  }): ToolResult {
    const ripple = args.ripple === true;

    interface PlannedEdge {
      path: string;
      clipId: string;
      edge: TrimEdge;
      delta: number;
      requestedDurationDelta: number;
      requestedFrame: number;
      edgeName: 'start' | 'end';
    }

    // Pass 1 — validate and plan without mutating, so any refusal leaves the
    // timeline exactly as it was.
    const edgeEdits: PlannedEdge[] = [];
    const claimed = new Set<string>();
    for (const [idx, edit] of args.edits.entries()) {
      const path = `edits[${idx}]`;
      if (edit.startFrame === undefined && edit.endFrame === undefined) {
        return { success: false, error: `${path}: at least one of 'startFrame' or 'endFrame' is required.` };
      }
      const clip = this.editor.getClips().find((c) => c.id === edit.clipId);
      if (!clip) {
        return { success: false, error: `${path}: clip not found: ${edit.clipId}` };
      }

      const currentEnd = clip.startFrame + clip.durationFrames;
      const newStart = edit.startFrame ?? clip.startFrame;
      const newEnd = edit.endFrame ?? currentEnd;
      if (newEnd <= newStart) {
        return {
          success: false,
          error: `${path}: resulting duration must be at least 1 frame (start ${newStart}, end ${newEnd}).`,
        };
      }

      // Plan the end edge first so both edges of one clip carry correct
      // deltas regardless of order.
      const clipEdges: PlannedEdge[] = [];
      if (edit.endFrame !== undefined && edit.endFrame !== currentEnd) {
        clipEdges.push({
          path,
          clipId: clip.id,
          edge: 'right',
          delta: edit.endFrame - currentEnd,
          requestedDurationDelta: edit.endFrame - currentEnd,
          requestedFrame: edit.endFrame,
          edgeName: 'end',
        });
      }
      if (edit.startFrame !== undefined && edit.startFrame !== clip.startFrame) {
        clipEdges.push({
          path,
          clipId: clip.id,
          edge: 'left',
          delta: edit.startFrame - clip.startFrame,
          requestedDurationDelta: -(edit.startFrame - clip.startFrame),
          requestedFrame: edit.startFrame,
          edgeName: 'start',
        });
      }

      // A clip, its linked partners, and (in ripple mode) everything that
      // would shift with it may appear in at most one edit.
      const group = new Set(this.editor.expandLinkedClipIds([clip.id]));
      for (const id of group) {
        if (claimed.has(id)) {
          return {
            success: false,
            error: `${path}: clip ${edit.clipId} overlaps an earlier edit — the same clip or a linked partner that trims together.`,
          };
        }
      }
      for (const id of group) claimed.add(id);
      edgeEdits.push(...clipEdges);
    }

    const notes: string[] = [];
    if (edgeEdits.length === 0) {
      notes.push('No change: every requested edge matches the clip\u2019s current frames.');
      return { success: true, data: { touched: args.edits.map((edit) => edit.clipId), notes } };
    }

    // Pass 2 — execute. Every trim goes through the shared undoable domain
    // operation, and the whole batch runs inside one transaction so it lands as
    // a single undo step by construction rather than by counting entries.
    // Marker spans are snapshotted up front so the receipt reports the net
    // marker delta of the whole batch (upstream #560) instead of per-edge
    // fragments.
    const markersBefore = this.editor.getMarkers();
    this.editor.transaction('Trim clips (Agent)', () => {
      for (const planned of edgeEdits) {
        const live = this.editor.getClips().find((c) => c.id === planned.clipId);
        if (!live) {
          notes.push(`${planned.path}: clip was removed when an earlier edit extended over it — this trim was skipped.`);
          continue;
        }
        // Snapshot the group's source windows so the receipt can measure
        // each clip's source-span change for this edge (see the
        // speed-quantization helpers above).
        const groupIds = this.editor.expandLinkedClipIds([planned.clipId]);
        const clipsBefore = new Map(
          groupIds.flatMap((id) => {
            const clip = this.editor.getClips().find((c) => c.id === id);
            return clip ? [[id, clip] as const] : [];
          }),
        );
        // Absolute frames are re-read from the live clip in non-ripple mode:
        // an earlier edit in this batch may have overwritten part of this
        // clip, and reusing the precomputed delta would land the edge at the
        // wrong frame. Ripple keeps the planned amount-based delta.
        let effectiveDelta = planned.delta;
        let effectiveRequestedDurationDelta = planned.requestedDurationDelta;
        if (!ripple) {
          const liveEdgeFrame =
            planned.edge === 'right' ? live.startFrame + live.durationFrames : live.startFrame;
          effectiveDelta = planned.requestedFrame - liveEdgeFrame;
          effectiveRequestedDurationDelta = planned.edge === 'right' ? effectiveDelta : -effectiveDelta;
          if (effectiveDelta === 0) {
            notes.push(`${planned.path}: ${planned.edgeName} edge already at frame ${planned.requestedFrame} after an earlier overwrite — skipped.`);
            continue;
          }
        }
        const report = this.editor.trimClipEdge(planned.clipId, planned.edge, effectiveDelta, ripple);
        if (!report) {
          // In ripple mode the controller recorded why; say that instead of
          // guessing between headroom and a locked track.
          const refusal = ripple ? this.editor.getLastRippleRefusal()?.message.replace(/\.$/, '') : undefined;
          notes.push(
            `${planned.path}: ${planned.edgeName} edge could not move ${planned.delta > 0 ? '+' : ''}${planned.delta} frames (${refusal ?? 'no headroom, or a linked clip sits on a locked track'}) — skipped.`,
          );
          continue;
        }
        if (report.durationDelta !== effectiveRequestedDurationDelta) {
          notes.push(
            `${planned.path}: ${planned.edgeName} edge clamped to ${Math.abs(report.durationDelta)} of the requested ${Math.abs(effectiveRequestedDurationDelta)} frames.`,
          );
        }

        // Speed-quantization delta: the applied source-span change snapped
        // to whole frames differs from the exact durationDelta * speed.
        // The lead note states requested-vs-applied; a partner whose own
        // quantization delta differs from the lead's gets upstream's
        // partner-drift note (46b297e), in source frames. Rounding a span
        // change to whole frames moves it by under one source frame, so a
        // larger measured delta is a stale window being rebuilt, not
        // quantization, and stays unnoted here.
        const leadBefore = clipsBefore.get(planned.clipId);
        const leadAfter = this.editor.getClips().find((c) => c.id === planned.clipId);
        if (leadBefore && leadAfter) {
          const leadApplied = sourceSpanFrames(leadAfter) - sourceSpanFrames(leadBefore);
          const leadSpeed = effectiveSpeed(leadBefore.speed);
          const leadExact = report.durationDelta * leadSpeed;
          const leadDelta = leadApplied - leadExact;
          if (Math.abs(leadDelta) > QUANTIZATION_EPSILON && Math.abs(leadDelta) <= 1 + QUANTIZATION_EPSILON) {
            notes.push(
              `${planned.path}: ${planned.edgeName} edge source move quantized to ${Math.abs(leadApplied)} of the exact ${formatExactFrames(Math.abs(leadExact))} source frames at ${formatExactFrames(leadSpeed)}x (speed rounding).`,
            );
          }
          for (const partnerId of groupIds) {
            if (partnerId === planned.clipId) continue;
            const partnerBefore = clipsBefore.get(partnerId);
            const partnerAfter = this.editor.getClips().find((c) => c.id === partnerId);
            if (!partnerBefore || !partnerAfter) continue;
            const partnerApplied = sourceSpanFrames(partnerAfter) - sourceSpanFrames(partnerBefore);
            const partnerExact = report.durationDelta * effectiveSpeed(partnerBefore.speed);
            const partnerDelta = partnerApplied - partnerExact;
            if (Math.abs(partnerDelta - leadDelta) <= QUANTIZATION_EPSILON) continue;
            if (Math.abs(partnerDelta) > 1 + QUANTIZATION_EPSILON || Math.abs(leadDelta) > 1 + QUANTIZATION_EPSILON) continue;
            if (Math.abs(partnerApplied) === Math.abs(leadApplied)) {
              // Only the partner's own quantization is reported here: when
              // the partner moved exactly and the LEAD quantized (trimming
              // the retimed half), the lead note already carries it.
              if (Math.abs(partnerDelta) <= QUANTIZATION_EPSILON) continue;
              // Same applied move, different rounding residual (e.g. a
              // partner at 1.01x trimming 25 frames: exact 25.25, applied
              // 25): report the partner's exact expectation instead of
              // claiming the moves themselves differ.
              notes.push(
                `${planned.path}: linked partner ${partnerId} ${planned.edgeName} edge source move quantized to ${Math.abs(partnerApplied)} of the exact ${formatExactFrames(Math.abs(partnerExact))} source frames at ${formatExactFrames(effectiveSpeed(partnerBefore.speed))}x (speed rounding) where ${planned.clipId} moves ${Math.abs(leadApplied)}.`,
              );
              continue;
            }
            notes.push(
              `${planned.path}: linked partner ${partnerId} moves ${Math.abs(partnerApplied)} source frames where ${planned.clipId} moves ${Math.abs(leadApplied)} (speed rounding or partner source limits) — their ${planned.edgeName} source windows moved by different amounts.`,
            );
          }
        }

        // ripple=false contract (upstream): extending overwrites whatever the
        // new span overlaps on that track — through the same span-clearing the
        // overwrite-placement mode uses, so partially overlapped neighbors are
        // split and the covered middle dropped with source mapping intact.
        if (!ripple && report.durationDelta > 0) {
          const lead = this.editor.getClips().find((c) => c.id === planned.clipId);
          if (lead) {
            // The span is the extended clip's new span inset by one frame at
            // the far end — mirroring the end-edge inset for the start edge —
            // so a neighbor merely adjacent on that side is never cleared.
            const span =
              planned.edge === 'right'
                ? { start: lead.startFrame + 1, end: lead.startFrame + lead.durationFrames }
                : { start: lead.startFrame, end: lead.startFrame + lead.durationFrames - 1 };
            const resizedSpans = new Map<string, Array<{ start: number; end: number }>>();
            for (const groupId of this.editor.expandLinkedClipIds([planned.clipId])) {
              const resized = this.editor.getClips().find((c) => c.id === groupId);
              if (!resized) continue;
              const resizedSpan =
                planned.edge === 'right'
                  ? { start: resized.startFrame + 1, end: resized.startFrame + resized.durationFrames }
                  : { start: resized.startFrame, end: resized.startFrame + resized.durationFrames - 1 };
              const ranges = resizedSpans.get(resized.trackId) ?? [];
              ranges.push(resizedSpan);
              resizedSpans.set(resized.trackId, ranges);
            }
            const overwrite = this.editor.overwriteClearSpan(
              span,
              this.editor.expandLinkedClipIds([planned.clipId]),
              resizedSpans,
            );
            if (overwrite === null) {
              notes.push(
                `${planned.path}: the extended span overlaps a locked track — covered clips were left in place.`,
              );
            } else {
              if (overwrite.removedClipIds.length > 0) {
                notes.push(
                  `${planned.path}: extending the ${planned.edgeName} edge overwrote ${overwrite.removedClipIds.join(', ')} (fully covered).`,
                );
              }
              if (overwrite.trimmedClipIds.length > 0) {
                notes.push(
                  `${planned.path}: extending the ${planned.edgeName} edge trimmed covered parts of ${overwrite.trimmedClipIds.join(', ')}.`,
                );
              }
            }
          }
        }
      }
    });

    // Receipt: report where every edge actually landed so the caller verifies
    // against the result instead of assuming the requested frames held, plus
    // the net marker delta so review notes can be patched without re-reading
    // the timeline (upstream #560).
    const markerDelta = diffMarkers(markersBefore, this.editor.getMarkers());
    if (!ripple) {
      for (const planned of edgeEdits) {
        const clip = this.editor.getClips().find((c) => c.id === planned.clipId);
        if (!clip) continue;
        const landed = planned.edge === 'left' ? clip.startFrame : clip.startFrame + clip.durationFrames;
        if (landed !== planned.requestedFrame) {
          notes.push(
            `${planned.path}: ${planned.edgeName} edge landed at frame ${landed}, not the requested ${planned.requestedFrame} (source bounds or an overwrite from an earlier edit).`,
          );
        }
      }
    }

    return {
      success: true,
      data: {
        touched: args.edits.map((edit) => edit.clipId),
        notes,
        shiftedMarkers: markerDelta.shiftedMarkers,
        removedMarkerIds: markerDelta.removedMarkerIds,
      },
    };
  }

  private async dispatch(name: string, rawArgs: ToolArgsUnion): Promise<ToolResult> {
    switch (name) {
      // ── Read operations ───────────────────────────────────────────────────
      case 'get_timeline': {
        const args = toolArgs('get_timeline', rawArgs);
        const startFrame = args.startFrame ?? 0;
        if (args.endFrame !== undefined && args.endFrame <= startFrame) {
          return { success: false, error: 'Invalid timeline window: endFrame must be greater than startFrame.' };
        }
        // The tool contract promises project settings alongside the timeline, and
        // set_project_settings is only useful if the agent can read the canvas
        // back (upstream #417).
        const project = this.editor.getProject();
        // Explicit scope only: an omitted scopeTimelineId reads the main
        // timeline (exactly today's behavior), never the UI's open nest.
        let timeline = project.timeline;
        let scopeTimelineId: string | null = null;
        if (args.scopeTimelineId !== undefined) {
          try {
            timeline = this.editor.getTimelineInScope(args.scopeTimelineId);
            scopeTimelineId = args.scopeTimelineId;
          } catch (err) {
            return {
              success: false,
              error: err instanceof Error ? err.message : 'Scope lookup failed.',
            };
          }
        }
        const nested = project.timelines ?? {};
        // Omitted bounds (or start=0 alone) keep the legacy full response.
        const view = args.endFrame !== undefined || startFrame > 0
          ? readTimelineWindow(timeline, startFrame, args.endFrame, project.settings.fps)
          : timeline;
        return {
          success: true,
          data: {
            ...view,
            // Title readback carries the normalized alignment-relative
            // anchor (#509) alongside the raw pixel box, so agents can
            // read back exactly the x/y they set. Copies only — the
            // project clips themselves are never annotated.
            clips: view.clips.map((clip) => {
              if (clip.type !== 'title') return clip;
              const anchor = titleAnchorNormalized(clip, project.settings.width, project.settings.height);
              return { ...clip, anchorX: anchor.x, anchorY: anchor.y };
            }),
            settings: project.settings,
            width: project.settings.width,
            height: project.settings.height,
            fps: project.settings.fps,
            aspectRatio: aspectRatioLabel(project.settings.width, project.settings.height),
            scopeTimelineId,
            ...(Object.keys(nested).length > 0
              ? {
                timelines: Object.entries(nested).map(([id, nestedTimeline]) => ({
                  id,
                  name: nestedTimeline.name ?? 'Nested sequence',
                  clipCount: nestedTimeline.clips.length,
                })),
              }
              : {}),
          },
        };
      }

      case 'get_clips': {
        const args = toolArgs('get_clips', rawArgs);
        // Explicit scope only, like get_timeline: omitted means the main
        // timeline even if the UI has a nest open elsewhere.
        let scoped;
        try {
          scoped = this.editor.getTimelineInScope(args.scopeTimelineId ?? null);
        } catch {
          return { success: false, error: `Nested timeline "${args.scopeTimelineId}" no longer exists.` };
        }
        let clips = [...scoped.clips];
        if (args.trackId) {
          clips = clips.filter((c) => c.trackId === args.trackId);
        }
        return { success: true, data: clips };
      }

      case 'get_media':
        return { success: true, data: this.editor.getMedia() };

      case 'list_grade_presets':
        return { success: true, data: { presets: this.gradePresets.list() } };

      case 'update_plan': {
        const args = toolArgs('update_plan', rawArgs);
        const steps = normalizePlan(args.steps);
        // Reported to the session, never persisted: no project change, no
        // undo entry, and an empty plan is a valid "clear".
        this.deps.onPlanUpdate?.(steps);
        return {
          success: true,
          data: { steps, summary: planSummary(steps), count: steps.length },
        };
      }

      case 'load_skill': {
        const args = toolArgs('load_skill', rawArgs);
        // L7: advisory text only. The body is returned as data; nothing in it
        // is interpreted, dispatched, or executed — a skill cannot invoke
        // tools or mutate state by itself. No project access, no undo entry.
        const loaded = loadSkillBody(this.deps.skillsDir ?? defaultSkillsDir(), args.name);
        if (!loaded.ok) return { success: false, error: loaded.reason };
        return {
          success: true,
          data: {
            name: loaded.skill.name,
            description: loaded.skill.description,
            body: loaded.skill.body,
          },
        };
      }

      case 'verify_timeline': {
        const args = toolArgs('verify_timeline', rawArgs);
        const project = this.editor.getProject();
        // The audit is pure; the executor supplies the one fact it cannot
        // know, whether each library file is still on disk.
        const offlinePaths = new Set(
          project.media
            .filter((asset) => !fsSync.existsSync(asset.path))
            .map((asset) => asset.path),
        );
        const issues = diagnoseTimeline(project, {
          offlinePaths,
          maxIssues: typeof args.limit === 'number' ? args.limit : 50,
        });
        return {
          success: true,
          data: {
            issues,
            errorCount: issues.filter((issue) => issue.severity === 'error').length,
            warningCount: issues.filter((issue) => issue.severity === 'warning').length,
            checked: {
              clips: project.timeline.clips.length,
              markers: (project.timeline.markers ?? []).length,
              media: project.media.length,
            },
          },
        };
      }

      case 'manage_clip_links': {
        const args = toolArgs('manage_clip_links', rawArgs);
        try {
          const receipt = args.action === 'link'
            ? this.editor.linkClips(args.clipIds)
            : this.editor.unlinkClips(args.clipIds);
          return { success: true, data: receipt };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Link operation failed.',
          };
        }
      }

      case 'swap_clip_media': {
        const args = toolArgs('swap_clip_media', rawArgs);
        try {
          const receipt = this.editor.swapClipMedia(args.clipId, args.assetId);
          return { success: true, data: receipt };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Media swap failed.',
          };
        }
      }

      case 'normalize_audio': {
        const args = toolArgs('normalize_audio', rawArgs);
        try {
          const clip = this.editor.getClips().find((c) => c.id === args.clipId);
          if (!clip) return { success: false, error: `Clip not found: ${args.clipId}` };
          if (clip.type !== 'audio') {
            return { success: false, error: 'Only audio clips can be normalized.' };
          }
          const asset = this.editor.getMedia().find((m) => m.id === clip.assetId);
          if (!asset) return { success: false, error: `Source asset not found for clip.` };

          // Analyze via the same FFmpeg volumedetect used by the UI.
          const analysis = await new Promise<{ success: boolean; maxVolumeDb?: number; error?: string }>((resolve) => {
            execFile('ffmpeg', ['-i', asset.path, '-af', 'volumedetect', '-f', 'null', '-'],
              (err: unknown, _stdout: unknown, stderr: unknown) => {
                const output = typeof stderr === 'string' ? stderr : '';
                const match = output.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
                if (err && !match) {
                  resolve({ success: false, error: 'Volume analysis failed.' });
                } else if (!match) {
                  resolve({ success: false, error: 'No audio stream detected.' });
                } else {
                  resolve({ success: true, maxVolumeDb: parseFloat(match[1]) });
                }
              });
          });
          if (!analysis.success) return analysis;

          const targetDb = args.targetDb ?? -3;
          const currentPeak = (analysis as { maxVolumeDb: number }).maxVolumeDb;
          const delta = targetDb - currentPeak;
          const gainLinear = Math.min(16, Math.max(0, Math.pow(10, delta / 20)));
          const newVolume = Math.min(1, Math.max(0, (clip.volume ?? 1) * gainLinear));

          const receipt = this.editor.applyClipProperties(
            [args.clipId],
            `Normalize to ${targetDb} dBFS`,
            (draft) => {
              draft.volume = newVolume;
              return true;
            },
          );
          return {
            success: true,
            data: {
              normalized: args.clipId,
              peakBeforeDb: currentPeak,
              targetDb,
              volumeApplied: newVolume,
              changedClipIds: receipt.changedClipIds,
            },
          };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Normalization failed.',
          };
        }
      }

      case 'set_clip_speed': {
        const args = toolArgs('set_clip_speed', rawArgs);
        try {
          const clipsBefore = new Map(this.editor.getClips().map((c) => [c.id, c]));
          const ok = this.editor.setClipSpeed(args.clipId, args.speed);
          if (!ok) {
            return { success: false, error: 'Clip not found, is audio/title (visual clips only), or speed is out of range.' };
          }
          // Speed-quantization delta: setClipSpeed keeps the timeline
          // duration and writes the source window as round(duration * speed),
          // so the applied span can snap away from the exact product. Note
          // each target (lead and linked partners) whose span snapped;
          // the receipt shape is unchanged when nothing quantized.
          const notes: string[] = [];
          for (const id of this.editor.expandLinkedClipIds([args.clipId])) {
            const before = clipsBefore.get(id);
            const after = this.editor.getClips().find((c) => c.id === id);
            if (!before || !after) continue;
            const applied = sourceSpanFrames(after);
            const exact = before.durationFrames * effectiveSpeed(args.speed);
            if (Math.abs(applied - exact) <= QUANTIZATION_EPSILON) continue;
            const who = id === args.clipId ? id : `linked partner ${id}`;
            notes.push(
              `${who}: source window quantized to ${applied} of the exact ${formatExactFrames(exact)} source frames at ${formatExactFrames(args.speed)}x (speed rounding).`,
            );
          }
          return {
            success: true,
            data: { clipId: args.clipId, speed: args.speed, ...(notes.length > 0 ? { notes } : {}) },
          };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Speed change failed.',
          };
        }
      }

      case 'add_texts': {
        const args = toolArgs('add_texts', rawArgs);
        try {
          const results: Array<{ clipId: string; text: string }> = [];
          const errors: string[] = [];
          for (const entry of args.entries) {
            // Creation + styling are ONE undo step per entry (#509 review):
            // an x/y-only entry used to publish "Add title" then "Style
            // title", so one undo restored the position but kept the title.
            const clipId = this.editor.transaction('Add title', () => {
              const newClipId = this.editor.addTitleClip({
                trackId: entry.trackId,
                startFrame: entry.startFrame,
                durationFrames: entry.durationFrames,
                text: entry.text,
              });
              if (!newClipId) return '';
              // Nested style patch (#330) converges onto the flat fields
              // here, at the tool boundary only: nested wins per field,
              // flat-only entries merge to themselves unchanged.
              const style = mergeTitleStylePatch(entry, entry.style);
              const styleFields = [
                style.fontSize !== undefined, style.color !== undefined,
                style.bold !== undefined, style.fontFamily !== undefined,
                style.align !== undefined, entry.x !== undefined, entry.y !== undefined,
                entry.backgroundColor !== undefined,
                style.backgroundPadding !== undefined, style.lineSpacing !== undefined,
                style.fontCase !== undefined, style.tracking !== undefined,
                style.shadowEnabled !== undefined, style.shadowColor !== undefined,
                style.shadowOpacity !== undefined, style.shadowOffsetX !== undefined,
                style.shadowOffsetY !== undefined, style.shadowBlur !== undefined,
                hasTitleStylePatchFields(entry.style),
                entry.fillMode !== undefined,
                style.blurRadius !== undefined, entry.tiltX !== undefined,
                entry.tiltY !== undefined,
                entry.variationWght !== undefined, entry.variationWdth !== undefined,
                entry.variationSlnt !== undefined, entry.variationItal !== undefined,
                entry.animation !== undefined && entry.animation !== 'off',
              ];
              if (styleFields.some(Boolean)) {
                this.editor.applyClipProperties([newClipId], 'Style title', (draft) => {
                  if (style.fontSize !== undefined) {
                    draft.titleSizeRatio = style.fontSize / this.editor.getProject().settings.height;
                  }
                  if (style.color !== undefined) draft.titleColor = style.color;
                  if (style.bold !== undefined) draft.titleBold = style.bold;
                  if (style.fontFamily !== undefined) draft.titleFontFamily = style.fontFamily;
                  if (style.align !== undefined) {
                    draft.titleAlign = style.align;
                  }
                  // Alignment-relative anchor (#509): when either coordinate
                  // is set, the omitted one defaults to the centred 0.5
                  // (upstream's centred add defaults); with neither set the
                  // default full-canvas box is left untouched. The box
                  // width/height never change here (#507 fitted sizes).
                  if (entry.x !== undefined || entry.y !== undefined) {
                    const settings = this.editor.getProject().settings;
                    const origin = titleBoxOriginForAnchor(
                      draft,
                      { x: entry.x ?? 0.5, y: entry.y ?? 0.5 },
                      titleAlignOf(draft),
                      settings.width,
                      settings.height,
                    );
                    draft.x = origin.x;
                    draft.y = origin.y;
                  }
                  if (entry.backgroundColor !== undefined) {
                    draft.titleBackgroundColor = entry.backgroundColor;
                  }
                  if (style.backgroundPadding !== undefined) {
                    draft.titleBackgroundPadding = style.backgroundPadding;
                  }
                  if (style.lineSpacing !== undefined) draft.titleLineSpacing = style.lineSpacing;
                  if (style.fontCase !== undefined) draft.titleFontCase = style.fontCase;
                  if (style.tracking !== undefined) {
                    const clean = sanitizeTitleTracking(style.tracking);
                    if (clean === undefined) delete draft.titleTracking;
                    else draft.titleTracking = clean;
                  }
                  applyTitleShadowPatch(draft, {
                    enabled: style.shadowEnabled, color: style.shadowColor,
                    opacity: style.shadowOpacity, offsetX: style.shadowOffsetX,
                    offsetY: style.shadowOffsetY, blur: style.shadowBlur,
                  });
                  if (entry.style?.background) {
                    applyTitleStyleBackgroundPatch(draft, entry.style.background);
                  }
                  if (entry.style?.outline) {
                    applyTitleStyleOutlinePatch(draft, entry.style.outline);
                  }
                  // Absent stays solid; there is no explicit color entry here.
                  // Absent stays solid; there is no explicit color entry here.
                  // Upstream #530: entering footage stamps the matte into
                  // the text color (the merged color here, else black).
                  if (entry.fillMode !== undefined) {
                    applyTitleFillMode(draft, entry.fillMode, style.color);
                  }
                  if (style.blurRadius !== undefined) {
                    // 0 clears rather than storing a no-op radius.
                    if (style.blurRadius === 0) delete draft.titleBlurRadius;
                    else draft.titleBlurRadius = style.blurRadius;
                  }
                  if (entry.tiltX !== undefined) {
                    if (entry.tiltX === 0) delete draft.titleTiltXDeg;
                    else draft.titleTiltXDeg = entry.tiltX;
                  }
                  if (entry.tiltY !== undefined) {
                    if (entry.tiltY === 0) delete draft.titleTiltYDeg;
                    else draft.titleTiltYDeg = entry.tiltY;
                  }
                  // Variable-font axes (#50): sanitize maps defaults (400/100/
                  // 0/0) to undefined, so a default clears like blur/tilt zeros.
                  if (entry.variationWght !== undefined) {
                    const clean = sanitizeTitleVariationWght(entry.variationWght);
                    if (clean === undefined) delete draft.titleVariationWght;
                    else draft.titleVariationWght = clean;
                  }
                  if (entry.variationWdth !== undefined) {
                    const clean = sanitizeTitleVariationWdth(entry.variationWdth);
                    if (clean === undefined) delete draft.titleVariationWdth;
                    else draft.titleVariationWdth = clean;
                  }
                  if (entry.variationSlnt !== undefined) {
                    const clean = sanitizeTitleVariationSlnt(entry.variationSlnt);
                    if (clean === undefined) delete draft.titleVariationSlnt;
                    else draft.titleVariationSlnt = clean;
                  }
                  if (entry.variationItal !== undefined) {
                    const clean = sanitizeTitleVariationItal(entry.variationItal);
                    if (clean === undefined) delete draft.titleVariationItal;
                    else draft.titleVariationItal = clean;
                  }
                  // Text animation preset (upstream parseTextAnimation):
                  // on add, highlightColor only applies with a preset.
                  if (entry.animation !== undefined) {
                    applyTitleTextAnimationPatch(draft, {
                      animation: entry.animation,
                      highlightColor: entry.animation === 'off' ? undefined : entry.highlightColor,
                    });
                  }
                  return true;
                });
              }
            return newClipId;
            });
            if (!clipId) {
              errors.push(`entries[${results.length}]: could not place title on track "${entry.trackId}".`);
              continue;
            }
            results.push({ clipId, text: entry.text });
          }
          if (errors.length > 0 && results.length === 0) {
            return { success: false, error: errors[0] };
          }
          return { success: true, data: { added: results, errors } };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Title creation failed.',
          };
        }
      }

      case 'import_srt': {
        const args = toolArgs('import_srt', rawArgs);
        const track = this.editor.getTracks().find((t) => t.id === args.trackId);
        if (!track) {
          return { success: false, error: `No track "${args.trackId}" on this timeline.` };
        }
        if (track.type !== 'video') {
          return { success: false, error: 'SRT import requires a video track.' };
        }
        if (track.locked) {
          return { success: false, error: `Track "${track.name}" is locked.` };
        }
        const ids = this.editor.importSrt(
          args.trackId,
          args.srtContent,
          args.startFrame,
        );
        if (ids.length === 0) {
          return { success: false, error: 'No usable subtitles found in that SRT content.' };
        }
        return { success: true, data: { importedClipIds: ids, count: ids.length } };
      }

      case 'import_vtt': {
        const args = toolArgs('import_vtt', rawArgs);
        const vt = this.editor.getTracks().find((t) => t.id === args.trackId);
        if (!vt) {
          return { success: false, error: `No track "${args.trackId}" on this timeline.` };
        }
        if (vt.type !== 'video') {
          return { success: false, error: 'VTT import requires a video track.' };
        }
        if (vt.locked) {
          return { success: false, error: `Track "${vt.name}" is locked.` };
        }
        const vttIds = this.editor.importVtt(
          args.trackId,
          args.vttContent,
          args.startFrame,
        );
        if (vttIds.length === 0) {
          return { success: false, error: 'No usable subtitles found in that VTT content.' };
        }
        return { success: true, data: { importedClipIds: vttIds, count: vttIds.length } };
      }

      case 'set_title_text': {
        const args = toolArgs('set_title_text', rawArgs);
        try {
          // Resolve and type-check before any mutation: a style-only call used
          // to reach the mutator with no guard, so a non-title clip was
          // reported as updated while the batch silently skipped it. Every
          // sibling case (set_shape_style, set_clip_edge_effects, …) refuses
          // the wrong clip type up front; this one now does too.
          //
          // Scope: an explicit clipId, and/or every text clip of a caption
          // group (upstream update_text: clipIds plus the group's text ids,
          // unioned in order, refused when the group has none).
          const targetIds: string[] = [];
          const seenTargets = new Set<string>();
          const addTarget = (id: string): void => {
            if (seenTargets.has(id)) return;
            seenTargets.add(id);
            targetIds.push(id);
          };
          if (args.clipId !== undefined) addTarget(args.clipId);
          if (args.captionGroupId !== undefined) {
            const groupIds = captionGroupTextClipIds(this.editor.getClips(), args.captionGroupId);
            if (groupIds.length === 0) {
              return {
                success: false,
                error: `No caption clips found for captionGroupId: ${args.captionGroupId}`,
              };
            }
            for (const id of groupIds) addTarget(id);
          }
          const groupScoped = args.captionGroupId !== undefined;
          // One index for validation instead of a scan per target (a group can
          // be most of the timeline).
          const clipsById = new Map(this.editor.getClips().map((clip) => [clip.id, clip]));
          for (const id of targetIds) {
            const target = clipsById.get(id);
            if (!target) {
              return { success: false, error: groupScoped ? `Clip not found: ${id}` : 'Clip not found.' };
            }
            if (target.type !== 'title') {
              return {
                success: false,
                error: groupScoped
                  ? `Only title clips carry title text and styling: ${id} is ${target.type}.`
                  : 'Only title clips carry title text and styling.',
              };
            }
          }
          // Validated here so setTitleText's false below can only mean "the
          // text is already this", never "the text was unusable".
          if (args.text !== undefined && !sanitizeTitleText(args.text)) {
            return { success: false, error: 'Title text is invalid.' };
          }
          // Nested style patch (#330) converges onto the flat fields at
          // the tool boundary only: nested wins per field, flat-only
          // calls merge to themselves unchanged.
          const style = mergeTitleStylePatch(args, args.style);
          const styleFields = [style.fontSize, style.color, style.bold, style.fontFamily, style.align, args.x, args.y, args.backgroundColor, style.backgroundPadding, style.lineSpacing, style.fontCase, style.tracking, style.shadowEnabled, style.shadowColor, style.shadowOpacity, style.shadowOffsetX, style.shadowOffsetY, style.shadowBlur, hasTitleStylePatchFields(args.style), args.fillMode, style.blurRadius, args.tiltX, args.tiltY, args.variationWght, args.variationWdth, args.variationSlnt, args.variationItal, args.animation, args.highlightColor];
          // Capture the pre-edit anchor (#509): content/style changes refit
          // the measured text (renderers fit every frame), and an align
          // change without x must keep this anchor point, exactly as
          // upstream preserves it across auto-fit and layout changes.
          const anchorSettings = this.editor.getProject().settings;
          // One tool call is one undo step: text and style land together, so a
          // single undo reverts both. A scope collecting only one command
          // publishes it as-is, so a text-only or style-only call keeps its
          // exact existing history label.
          let textChanged = false;
          const styleReceipt = this.editor.transaction('Edit title text and style', () => {
            if (args.text !== undefined) {
              // Same content to every target, like upstream's per-clip loop,
              // but as ONE bulk mutation: setTitleText per id would run a full
              // index pass and command per caption. The label and no-op rule
              // match setTitleText exactly.
              const cleanText = args.text;
              const textReceipt = this.editor.applyClipProperties(targetIds, 'Edit title text', (draft) => {
                if (draft.type !== 'title') return false;
                if (draft.text === cleanText) return false;
                draft.text = cleanText;
                draft.label = cleanText.slice(0, 60);
                return true;
              });
              textChanged = textReceipt.changedClipIds.length > 0;
            }
            if (!styleFields.some((v) => v !== undefined)) return null;
            return this.editor.applyClipProperties(targetIds, 'Style title', (draft) => {
              if (draft.type !== 'title') return false;
              // Captured per clip before any mutation, exactly where upstream
              // reads originalAnchorX at the top of its loop: an align change
              // without x preserves THIS clip's anchor, which differs across a
              // caption group.
              const originalAnchor = titleAnchorNormalized(draft, anchorSettings.width, anchorSettings.height);
              if (style.fontSize !== undefined) {
                draft.titleSizeRatio = style.fontSize / this.editor.getProject().settings.height;
              }
              if (style.color !== undefined) draft.titleColor = style.color;
              if (style.bold !== undefined) draft.titleBold = style.bold;
              if (style.fontFamily !== undefined) draft.titleFontFamily = style.fontFamily;
              if (style.align !== undefined) draft.titleAlign = style.align;
              if (style.align !== undefined || args.x !== undefined || args.y !== undefined) {
                const origin = titleBoxOriginForAnchor(
                  draft,
                  {
                    x: args.x ?? originalAnchor.x,
                    y: args.y ?? originalAnchor.y,
                  },
                  titleAlignOf(draft),
                  anchorSettings.width,
                  anchorSettings.height,
                );
                draft.x = origin.x;
                draft.y = origin.y;
              }
              if (args.backgroundColor !== undefined) {
                // Explicit null is the documented way to remove the box, so
                // the field is cleared rather than stored as null.
                if (args.backgroundColor === null) delete draft.titleBackgroundColor;
                else draft.titleBackgroundColor = args.backgroundColor;
              }
              if (style.backgroundPadding !== undefined) draft.titleBackgroundPadding = style.backgroundPadding;
              if (style.lineSpacing !== undefined) draft.titleLineSpacing = style.lineSpacing;
              if (style.fontCase !== undefined) draft.titleFontCase = style.fontCase;
              if (style.tracking !== undefined) {
                const clean = sanitizeTitleTracking(style.tracking);
                if (clean === undefined) delete draft.titleTracking;
                else draft.titleTracking = clean;
              }
              applyTitleShadowPatch(draft, {
                enabled: style.shadowEnabled, color: style.shadowColor,
                opacity: style.shadowOpacity, offsetX: style.shadowOffsetX,
                offsetY: style.shadowOffsetY, blur: style.shadowBlur,
              });
              if (args.style?.background) {
                applyTitleStyleBackgroundPatch(draft, args.style.background);
              }
              if (args.style?.outline) {
                applyTitleStyleOutlinePatch(draft, args.style.outline);
              }
              // "color" is the documented way back to solid styling.
              // Upstream #530: entering footage stamps the matte into
              // the text color (the merged color here, else black); a
              // repeated footage update keeps the existing matte.
              if (args.fillMode !== undefined) {
                applyTitleFillMode(draft, args.fillMode, style.color);
              }
              if (style.blurRadius !== undefined) {
                if (style.blurRadius === 0) delete draft.titleBlurRadius;
                else draft.titleBlurRadius = style.blurRadius;
              }
              if (args.tiltX !== undefined) {
                if (args.tiltX === 0) delete draft.titleTiltXDeg;
                else draft.titleTiltXDeg = args.tiltX;
              }
              if (args.tiltY !== undefined) {
                if (args.tiltY === 0) delete draft.titleTiltYDeg;
                else draft.titleTiltYDeg = args.tiltY;
              }
              if (args.variationWght !== undefined) {
                const clean = sanitizeTitleVariationWght(args.variationWght);
                if (clean === undefined) delete draft.titleVariationWght;
                else draft.titleVariationWght = clean;
              }
              if (args.variationWdth !== undefined) {
                const clean = sanitizeTitleVariationWdth(args.variationWdth);
                if (clean === undefined) delete draft.titleVariationWdth;
                else draft.titleVariationWdth = clean;
              }
              if (args.variationSlnt !== undefined) {
                const clean = sanitizeTitleVariationSlnt(args.variationSlnt);
                if (clean === undefined) delete draft.titleVariationSlnt;
                else draft.titleVariationSlnt = clean;
              }
              if (args.variationItal !== undefined) {
                const clean = sanitizeTitleVariationItal(args.variationItal);
                if (clean === undefined) delete draft.titleVariationItal;
                else draft.titleVariationItal = clean;
              }
              // Text animation preset (upstream update_text semantics):
              // 'off' clears, a preset preserves perWordFrames/highlight
              // unless highlightColor is given, highlightColor alone
              // updates only the highlight.
              if (args.animation !== undefined || args.highlightColor !== undefined) {
                applyTitleTextAnimationPatch(draft, {
                  animation: args.animation,
                  highlightColor: args.highlightColor,
                });
              }
              return true;
            });
          });
          // Report what actually happened: the batch mutator skips a clip it
          // leaves unchanged, and setTitleText returns false for text that is
          // already set, so "success" here would be a lie.
          if (!textChanged && (styleReceipt?.changedClipIds.length ?? 0) === 0) {
            return {
              success: true,
              data: {
                updated: targetIds[0],
                ...(targetIds.length > 1 ? { updatedIds: targetIds } : {}),
                changed: false,
              },
            };
          }
          return {
            success: true,
            data: {
              updated: targetIds[0],
              ...(targetIds.length > 1 ? { updatedIds: targetIds } : {}),
            },
          };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Text update failed.',
          };
        }
      }

      case 'add_shapes': {
        const args = toolArgs('add_shapes', rawArgs);
        try {
          const result = this.editor.addShapeClips(args.entries.map((entry) => ({
            trackId: entry.trackId,
            startFrame: entry.startFrame,
            durationFrames: entry.durationFrames,
            shapeKind: entry.kind,
            ...(entry.x !== undefined ? { x: entry.x } : {}),
            ...(entry.y !== undefined ? { y: entry.y } : {}),
            ...(entry.width !== undefined ? { width: entry.width } : {}),
            ...(entry.height !== undefined ? { height: entry.height } : {}),
            ...(entry.strokeColor !== undefined ? { strokeColor: entry.strokeColor } : {}),
            ...(entry.strokeWidth !== undefined ? { strokeWidth: entry.strokeWidth } : {}),
            ...(entry.fillColor !== undefined ? { fillColor: entry.fillColor } : {}),
            ...(entry.preset !== undefined ? { preset: entry.preset } : {}),
          })));
          if (result.errors.length > 0 && result.added.length === 0) {
            return { success: false, error: result.errors[0] };
          }
          return { success: true, data: { added: result.added, errors: result.errors } };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Shape creation failed.',
          };
        }
      }

      case 'set_shape_style': {
        const args = toolArgs('set_shape_style', rawArgs);
        try {
          const clip = this.editor.getClips().find((c) => c.id === args.clipId);
          if (!clip) return { success: false, error: 'Clip not found.' };
          if (clip.type !== 'shape') {
            return { success: false, error: 'Only shape clips carry shape style.' };
          }
          const styleFields = [
            args.kind, args.strokeColor, args.strokeWidth, args.fillColor, args.preset,
          ];
          if (styleFields.every((v) => v === undefined)) {
            return { success: false, error: 'Pass at least one field to update.' };
          }
          if (args.kind !== undefined && sanitizeShapeKind(args.kind) === undefined) {
            return { success: false, error: 'Unknown shape kind.' };
          }
          if (args.strokeColor !== undefined && sanitizeShapeStrokeColor(args.strokeColor) === undefined) {
            return { success: false, error: 'strokeColor must be #RRGGBB.' };
          }
          if (args.strokeWidth !== undefined && sanitizeShapeStrokeWidth(args.strokeWidth) === undefined) {
            return { success: false, error: 'strokeWidth must be a finite number.' };
          }
          if (
            args.fillColor !== undefined && args.fillColor !== null
            && sanitizeShapeFillColor(args.fillColor) === undefined
          ) {
            return { success: false, error: 'fillColor must be #RRGGBBAA or null.' };
          }
          let preset: ShapeAnimationPreset | undefined;
          if (args.preset !== undefined) {
            if (
              typeof args.preset !== 'string'
              || !(SHAPE_ANIMATION_PRESETS as readonly string[]).includes(args.preset)
            ) {
              return { success: false, error: 'Unknown animation preset.' };
            }
            preset = args.preset as ShapeAnimationPreset;
          }
          const fps = this.editor.getProject().settings.fps;
          this.editor.applyClipProperties([args.clipId], 'Style shape', (draft) => {
            if (draft.type !== 'shape') return false;
            if (args.kind !== undefined) {
              const kind = sanitizeShapeKind(args.kind)!;
              draft.shapeKind = kind;
              draft.label = kind.charAt(0).toUpperCase() + kind.slice(1);
            }
            if (args.strokeColor !== undefined) {
              draft.shapeStrokeColor = sanitizeShapeStrokeColor(args.strokeColor)!;
            }
            if (args.strokeWidth !== undefined) {
              const width = sanitizeShapeStrokeWidth(args.strokeWidth)!;
              if (width === 0) delete draft.shapeStrokeWidth;
              else draft.shapeStrokeWidth = width;
            }
            if (args.fillColor !== undefined) {
              if (args.fillColor === null) delete draft.shapeFillColor;
              else draft.shapeFillColor = sanitizeShapeFillColor(args.fillColor)!;
            }
            if (preset) {
              const motion = shapePresetMotion(preset, {
                startFrame: draft.startFrame,
                durationFrames: draft.durationFrames,
                fps,
                x: draft.x,
                y: draft.y,
                width: draft.width,
                height: draft.height,
              });
              if (motion.motionX) draft.motionX = motion.motionX;
              if (motion.motionY) draft.motionY = motion.motionY;
              if (motion.motionRot) draft.motionRot = motion.motionRot;
              if (motion.motionScaleX) draft.motionScaleX = motion.motionScaleX;
              if (motion.motionScaleY) draft.motionScaleY = motion.motionScaleY;
            }
            return true;
          });
          return { success: true, data: { updated: args.clipId } };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Shape update failed.',
          };
        }
      }

      case 'set_clip_pan': {
        const args = toolArgs('set_clip_pan', rawArgs);
        try {
          const ok = this.editor.setClipPan(args.clipId, args.pan);
          return ok
            ? { success: true, data: { clipId: args.clipId, pan: args.pan } }
            : { success: false, error: 'Clip not found or is not an audio clip.' };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Pan change failed.',
          };
        }
      }

      case 'set_clip_eq': {
        const args = toolArgs('set_clip_eq', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'audio') {
          return { success: false, error: 'EQ applies to audio clips only.' };
        }
        const clear = args.clear === true;
        const sanitized = sanitizeEq({
          ...(args.lowDb !== undefined ? { lowDb: args.lowDb } : {}),
          ...(args.midDb !== undefined ? { midDb: args.midDb } : {}),
          ...(args.highDb !== undefined ? { highDb: args.highDb } : {}),
        });
        const receipt = this.editor.applyClipProperties(
          [clip.id],
          clear ? 'Reset audio EQ' : 'Audio EQ',
          (draft) => {
            if (clear) {
              delete draft.eqLowDb;
              delete draft.eqMidDb;
              delete draft.eqHighDb;
              return true;
            }
            const fields = { lowDb: 'eqLowDb', midDb: 'eqMidDb', highDb: 'eqHighDb' } as const;
            for (const key of ['lowDb', 'midDb', 'highDb'] as const) {
              if (args[key] === undefined) continue;
              const value = sanitized[key];
              if (value === undefined) continue;
              // A band passed at 0 dB clears it, so an equalized clip can
              // return to structurally neutral without a separate clear.
              if (value === 0) delete draft[fields[key]];
              else draft[fields[key]] = value;
            }
            return true;
          },
        );
        const updated = this.editor.getClips().find((candidate) => candidate.id === clip.id);
        return {
          success: true,
          data: {
            clipId: clip.id,
            changed: receipt.changedClipIds.length > 0,
            lowDb: updated?.eqLowDb ?? 0,
            midDb: updated?.eqMidDb ?? 0,
            highDb: updated?.eqHighDb ?? 0,
            cleared:
              (updated?.eqLowDb ?? 0) === 0
              && (updated?.eqMidDb ?? 0) === 0
              && (updated?.eqHighDb ?? 0) === 0,
          },
        };
      }

      case 'set_clip_compressor': {
        const args = toolArgs('set_clip_compressor', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'audio') {
          return { success: false, error: 'Compression applies to audio clips only.' };
        }
        const clear = args.clear === true;
        const receipt = this.editor.applyClipProperties(
          [clip.id],
          clear ? 'Remove compressor' : 'Compressor',
          (draft) => {
            if (clear) {
              delete draft.compressor;
              return true;
            }
            const merged = mergeCompressor(draft.compressor, {
              thresholdDb: args.thresholdDb,
              ratio: args.ratio,
              attackMs: args.attackMs,
              releaseMs: args.releaseMs,
              makeupDb: args.makeupDb,
            });
            // ratio 1 (or an arming call without a ratio) resolves to 1:1
            // and removes the stage, matching the Inspector's checkbox.
            if (merged) draft.compressor = merged;
            else delete draft.compressor;
            return true;
          },
        );
        const updated = this.editor.getClips().find((candidate) => candidate.id === clip.id);
        return {
          success: true,
          data: {
            clipId: clip.id,
            changed: receipt.changedClipIds.length > 0,
            compressor: updated && hasCompressor(updated) ? normalizeCompressor(updated.compressor) : null,
            cleared: !updated || !hasCompressor(updated),
          },
        };
      }

      case 'set_clip_noise_reduction': {
        const args = toolArgs('set_clip_noise_reduction', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'audio') {
          return { success: false, error: 'Noise reduction applies to audio clips only.' };
        }
        // 0 and clear both DELETE the field — the same contract as the
        // Inspector slider, which removes noiseReduction at 0 instead of
        // storing an off value (absent and 0 are both "off" for readers).
        const clear = args.clear === true || args.noiseReduction === 0;
        const receipt = this.editor.applyClipProperties(
          [clip.id],
          clear ? 'Remove noise reduction' : 'Noise reduction',
          (draft) => {
            if (clear) {
              delete draft.noiseReduction;
              return true;
            }
            draft.noiseReduction = args.noiseReduction;
            return true;
          },
        );
        const updated = this.editor.getClips().find((candidate) => candidate.id === clip.id);
        return {
          success: true,
          data: {
            clipId: clip.id,
            changed: receipt.changedClipIds.length > 0,
            noiseReduction: updated ? noiseReductionOf(updated) : null,
            cleared: !updated || noiseReductionOf(updated) === null,
          },
        };
      }

      case 'manage_tracks': {
        const args = toolArgs('manage_tracks', rawArgs);
        try {
          const receipt = this.editor.manageTracks({
            ...(args.reorder !== undefined ? { reorder: args.reorder } : {}),
            ...(args.set !== undefined ? { set: args.set } : {}),
            ...(args.remove !== undefined ? { remove: args.remove } : {}),
          });
          return receipt
            ? { success: true, data: receipt }
            : { success: true, data: { noOp: true } };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Track operation failed.',
          };
        }
      }

      case 'copy_clip_settings': {
        const args = toolArgs('copy_clip_settings', rawArgs);
        try {
          let targetClipIds: string[];
          let targetTrackSelection: Record<string, unknown> | undefined;
          if (args.targetClipIds !== undefined) {
            const seen = new Set<string>();
            targetClipIds = args.targetClipIds.filter((id: string) => !seen.has(id) && seen.add(id));
            if (targetClipIds.length === 0) {
              return { success: false, error: "Provide a non-empty 'targetClipIds' array" };
            }
          } else {
            const track = this.editor
              .getTracks()
              .find((t) => t.id === args.targetTrack?.trackId);
            if (!track) {
              return {
                success: false,
                error: `Track not found: ${String(args.targetTrack?.trackId)}`,
              };
            }
            const source = this.editor.getClips().find((c) => c.id === args.sourceClipId);
            if (!source) {
              return { success: false, error: `Clip not found: ${String(args.sourceClipId)}` };
            }
            const range = args.targetTrack!.range;
            const scoped = this.editor
              .getClips()
              .filter(
                (clip) =>
                  clip.trackId === track.id
                  && clip.type === source.type
                  && clip.id !== source.id
                  && (!range || (clip.startFrame < range[1] && clip.startFrame + clip.durationFrames > range[0])),
              );
            targetClipIds = scoped.map((clip) => clip.id);
            targetTrackSelection = {
              trackId: track.id,
              ...(range ? { range } : {}),
            };
            if (targetClipIds.length === 0) {
              return {
                success: false,
                error: `No ${source.type} clips matched targetTrack ${track.id}`,
              };
            }
          }

          const receipt = this.editor.transferClipSettings(args.sourceClipId, targetClipIds);
          return {
            success: true,
            data: {
              ...receipt,
              changed: receipt.changedClipIds.length > 0,
              sourceClipId: args.sourceClipId,
              mediaType: this.editor.getClips().find((c) => c.id === args.sourceClipId)?.type,
              ...(targetTrackSelection ? { targetTrack: targetTrackSelection } : {}),
            },
          };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Settings transfer failed.',
          };
        }
      }

      case 'manage_markers': {
        const args = toolArgs('manage_markers', rawArgs);
        try {
          if (args.action === 'create') {
            if (args.name === undefined || args.startFrame === undefined) {
              return { success: false, error: 'Creating a marker requires name and startFrame.' };
            }
            const receipt = this.editor.changeTimelineMarkers({
              creates: [{
                name: args.name,
                startFrame: args.startFrame,
                ...(args.durationFrames !== undefined ? { durationFrames: args.durationFrames } : {}),
                ...(args.color !== undefined ? { color: args.color } : {}),
                ...(args.comment !== undefined ? { comment: args.comment } : {}),
                ...(args.status !== undefined ? { status: args.status } : {}),
              }],
            }, 'Add marker');
            return receipt
              ? { success: true, data: { created: receipt.created } }
              : { success: true, data: { noOp: true } };
          }
          if (args.action === 'update') {
            if (args.markerId === undefined) {
              return { success: false, error: 'Updating a marker requires markerId.' };
            }
            const patch = {
              id: args.markerId,
              ...(args.name !== undefined ? { name: args.name } : {}),
              ...(args.startFrame !== undefined ? { startFrame: args.startFrame } : {}),
              ...(args.durationFrames !== undefined ? { durationFrames: args.durationFrames } : {}),
              ...(args.color !== undefined ? { color: args.color } : {}),
              ...(args.comment !== undefined ? { comment: args.comment } : {}),
              ...(args.status !== undefined ? { status: args.status } : {}),
            };
            const fields = Object.keys(patch).filter((key) => key !== 'id');
            if (fields.length === 0) {
              return { success: false, error: 'Updating a marker requires at least one field to change.' };
            }
            const receipt = this.editor.changeTimelineMarkers({ updates: [patch] }, 'Update marker');
            return receipt
              ? { success: true, data: { updated: receipt.updated } }
              : { success: true, data: { noOp: true } };
          }
          // delete
          if (args.markerId === undefined) {
            return { success: false, error: 'Deleting a marker requires markerId.' };
          }
          const receipt = this.editor.changeTimelineMarkers(
            { deleteIds: [args.markerId] },
            'Delete marker',
          );
          return receipt
            ? { success: true, data: { deletedMarkerId: args.markerId } }
            : { success: true, data: { noOp: true } };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Marker operation failed.',
          };
        }
      }

      case 'manage_media_folders': {
        const args = toolArgs('manage_media_folders', rawArgs);
        try {
          if (args.action === 'list') {
            const project = this.editor.getProject();
            return {
              success: true,
              data: {
                folders: this.editor.getMediaFolders().map((folder) => ({
                  id: folder.id,
                  name: folder.name,
                  assetCount: folderAssetCount(project, folder.id),
                })),
                rootAssetCount: folderAssetCount(project, undefined),
              },
            };
          }
          if (args.action === 'create') {
            if (args.name === undefined) {
              return { success: false, error: 'Creating a folder requires name.' };
            }
            const folder = this.editor.createMediaFolder(args.name);
            return { success: true, data: { folder } };
          }
          if (args.action === 'rename') {
            if (args.folderId === undefined || args.folderId === null) {
              return { success: false, error: 'Renaming a folder requires folderId.' };
            }
            if (args.name === undefined) {
              return { success: false, error: 'Renaming a folder requires name.' };
            }
            const before = this.editor.getMediaFolders().find((f) => f.id === args.folderId);
            const folder = this.editor.renameMediaFolder(args.folderId, args.name);
            // renameMediaFolder returns the untouched target when the cleaned
            // name case-insensitively matches the current one — a no-op that
            // added no history, reported like every other no-op receipt.
            if (before && before.name === folder.name) {
              return { success: true, data: { noOp: true } };
            }
            return { success: true, data: { folder } };
          }
          if (args.action === 'delete') {
            if (args.folderId === undefined || args.folderId === null) {
              return { success: false, error: 'Deleting a folder requires folderId.' };
            }
            return { success: true, data: this.editor.deleteMediaFolder(args.folderId) };
          }
          // move_assets — an omitted or null folderId is the library root.
          if (args.assetIds === undefined) {
            return { success: false, error: 'Moving assets requires assetIds.' };
          }
          const receipt = this.editor.moveAssetsToFolder(args.assetIds, args.folderId ?? null);
          if (receipt.movedAssetIds.length === 0) {
            return { success: true, data: { noOp: true } };
          }
          return { success: true, data: receipt };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Folder operation failed.',
          };
        }
      }

      // ── Write operations ──────────────────────────────────────────────────
      case 'add_clip': {
        const args = toolArgs('add_clip', rawArgs);
        if (args.mode !== undefined || args.source !== undefined) {
          const placed = this.editor.placeClipWithMode({
            assetId: args.assetId,
            trackId: args.trackId,
            ...(args.mode !== undefined ? { mode: args.mode } : {}),
            ...(args.startFrame !== undefined ? { startFrame: clampFrame(args.startFrame) } : {}),
            ...(args.durationFrames !== undefined
              ? { durationFrames: clampFrame(args.durationFrames, 1) }
              : {}),
            ...(args.source !== undefined ? { source: args.source } : {}),
          });
          if (!placed) {
            return {
              success: false,
              error: `Cannot place ${String(args.assetId)} on track "${String(args.trackId)}": unknown ids, incompatible types, or the track is locked.`,
            };
          }
          return { success: true, data: { clipIds: placed.clipIds } };
        }
        const clipId = this.editor.addClip({
          assetId: args.assetId,
          trackId: args.trackId,
          startFrame: clampFrame(args.startFrame),
          durationFrames: args.durationFrames === undefined ? undefined : clampFrame(args.durationFrames, 1),
        });
        if (!clipId) {
          // Naming the tracks that do exist, because the alternative is a model
          // retrying the same invented id. Reported as a failure rather than a
          // clip id, so the model does not build on a placement that did not
          // happen.
          const available = this.editor.getTracks().map((track) => track.id).join(', ');
          return {
            success: false,
            error: `No track "${String(args.trackId)}". Available tracks: ${available}.`,
          };
        }
        return { success: true, data: { clipId } };
      }

      case 'remove_clip': {
        const args = toolArgs('remove_clip', rawArgs);
        const removed = this.editor.removeClip(args.clipId);
        return removed
          ? { success: true, data: { removed: args.clipId } }
          : { success: false, error: 'Clip not found or its track is locked.' };
      }

      case 'ripple_delete_clips': {
        const args = toolArgs('ripple_delete_clips', rawArgs);
        const report = this.editor.rippleDeleteClips(args.clipIds);
        return report
          ? { success: true, data: report }
          : {
              success: false,
              error: this.editor.getLastRippleRefusal()?.message
                ?? 'No matching clips found or a selected track is locked.',
            };
      }

      case 'ripple_delete_gap': {
        const args = toolArgs('ripple_delete_gap', rawArgs);
        const report = this.editor.rippleDeleteGap(args.trackId, {
          start: clampFrame(args.startFrame),
          end: clampFrame(args.endFrame, 1),
        });
        return report
          ? { success: true, data: report }
          : {
              success: false,
              error: this.editor.getLastRippleRefusal()?.message
                ?? 'Gap is invalid, occupied, blocked, or has no following clips.',
            };
      }

      case 'ripple_delete_ranges': {
        const args = toolArgs('ripple_delete_ranges', rawArgs);
        const report = this.editor.rippleDeleteRanges(
          args.trackId,
          args.ranges.map(([start, end]: [number, number]) => ({
            start: clampFrame(start),
            end: clampFrame(end),
          })),
          { ignoreSyncLockedTrackIds: args.ignoreSyncLockedTracks },
        );
        return report
          ? { success: true, data: report }
          : {
              success: false,
              error: this.editor.getLastRippleRefusal()?.message
                ?? 'Range extract could not be applied. Check range order, track locks, and affected clips.',
            };
      }

      case 'ripple_trim_clip': {
        const args = toolArgs('ripple_trim_clip', rawArgs);
        const report = this.editor.trimClipEdge(
          args.clipId,
          args.edge,
          args.deltaFrames,
          true,
        );
        return report
          ? { success: true, data: report }
          : {
              success: false,
              error: this.editor.getLastRippleRefusal()?.message
                ?? 'Ripple trim could not be applied.',
            };
      }

      case 'trim_clips': {
        const args = toolArgs('trim_clips', rawArgs);
        return this.trimClips(args);
      }

      case 'move_clip': {
        const args = toolArgs('move_clip', rawArgs);
        this.editor.moveClip(args.clipId, clampFrame(args.startFrame), args.trackId);
        return { success: true, data: { moved: args.clipId } };
      }

      case 'trim_clip': {
        const args = toolArgs('trim_clip', rawArgs);
        this.editor.trimClip(args.clipId, clampFrame(args.inPoint), clampFrame(args.outPoint, 1));
        return { success: true, data: { trimmed: args.clipId } };
      }

      case 'split_clip': {
        const args = toolArgs('split_clip', rawArgs);
        const newClipId = this.editor.splitClip(args.clipId, clampFrame(args.atFrame));
        if (!newClipId) {
          return { success: false, error: 'Split failed — invalid frame or clip not found.' };
        }
        return { success: true, data: { originalClipId: args.clipId, newClipId } };
      }

      case 'nest_clips': {
        const args = toolArgs('nest_clips', rawArgs);
        try {
          const receipt = this.editor.nestClips(args.clipIds, { name: args.name, scopeTimelineId: args.scopeTimelineId ?? null });
          return { success: true, data: receipt };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Nest failed.',
          };
        }
      }

      case 'flatten_compound': {
        const args = toolArgs('flatten_compound', rawArgs);
        try {
          const receipt = this.editor.flattenCompound(args.clipId, { scopeTimelineId: args.scopeTimelineId ?? null });
          return { success: true, data: receipt };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Flatten failed.',
          };
        }
      }

      case 'add_track': {
        const args = toolArgs('add_track', rawArgs);
        const trackId = this.editor.addTrack(args.type, args.name);
        return { success: true, data: { trackId } };
      }

      case 'set_playhead': {
        const args = toolArgs('set_playhead', rawArgs);
        const frame = clampFrame(args.frame);
        this.editor.setPlayhead(frame);
        return { success: true, data: { frame } };
      }

      case 'set_clip_blend_mode': {
        const args = toolArgs('set_clip_blend_mode', rawArgs);
        const applied = this.editor.setClipBlendMode(args.clipId, args.blendMode as BlendMode);
        if (!applied) {
          return {
            success: false,
            error: 'Blend mode not applied — clip not found or is an audio clip (audio has no compositing stage).',
          };
        }
        return { success: true, data: { clipId: args.clipId, blendMode: args.blendMode } };
      }

      case 'remove_silence': {
        const args = toolArgs('remove_silence', rawArgs);
        const legacySingle = args.clipId !== undefined;
        const scoped = args.clipIds !== undefined;
        if (legacySingle && scoped) {
          return { success: false, error: 'Pass either clipId or clipIds, not both.' };
        }

        // Resolved against the user's saved controls rather than the built-in
        // defaults, so a no-argument request performs the edit the Inspector
        // describes; supplied arguments override for this call only and do not
        // rewrite the controls. Normalizing both layers matters because the MCP
        // socket is another caller — an out-of-range threshold would otherwise
        // report the whole clip silent (upstream PR #426).
        const config = resolveSilenceConfig(loadSilenceSettings(), {
          ...(args.thresholdDb !== undefined ? { thresholdDb: args.thresholdDb } : {}),
          ...(args.minSilenceSeconds !== undefined ? { minSilenceSec: args.minSilenceSeconds } : {}),
          ...(args.edgePaddingSeconds !== undefined ? { edgePaddingSec: args.edgePaddingSeconds } : {}),
        });

        if (scoped) {
          return this.removeSilenceScoped(args.clipIds as string[], config);
        }
        if (!legacySingle) {
          return this.removeSilenceTimeline(config);
        }

        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        const asset = this.editor.getMedia().find((m) => m.id === clip.assetId);
        if (!asset) return { success: false, error: 'Source media for clip not found.' };

        try {
          const ranges = await detectSilenceForFile(asset.path, config);
          if (ranges.length === 0) {
            return { success: true, data: { removed: 0, message: 'No silence detected above threshold.' } };
          }
          // The controller maps these spans for the cut; mapping here too is
          // what makes an omitted span reportable instead of silently absent
          // (0 from the controller means the ripple refused, e.g. a locked
          // anchor, so nothing was cut even when spans mapped).
          const mapping = mapSilenceRangesToTimeline(
            clip,
            this.editor.getProject().settings.fps,
            ranges,
          );
          const committed = this.editor.removeSilence(clip.id, ranges);
          const omitted = omissionCounts(mapping.omitted);
          return {
            success: true,
            data: {
              removed: committed > 0 ? mapping.ranges.length : 0,
              ranges: ranges.length,
              ...(omitted ? { notes: [omissionNote(committed > 0, omitted)] } : {}),
            },
          };
        } catch (err) {
          return { success: false, error: `Silence detection failed: ${err instanceof Error ? err.message : String(err)}` };
        }
      }

      case 'set_clip_fade': {
        const args = toolArgs('set_clip_fade', rawArgs);
        const fps = this.editor.getProject().settings.fps;
        const fin = args.fadeInSeconds === undefined ? undefined : Math.round(args.fadeInSeconds * fps);
        const fout = args.fadeOutSeconds === undefined ? undefined : Math.round(args.fadeOutSeconds * fps);
        const applied = this.editor.setClipFade(args.clipId, fin, fout);
        if (!applied) return { success: false, error: 'Clip not found.' };
        return { success: true, data: { clipId: args.clipId, fadeInFrames: fin, fadeOutFrames: fout } };
      }

      case 'cross_dissolve': {
        const args = toolArgs('cross_dissolve', rawArgs);
        const fps = this.editor.getProject().settings.fps;
        const d = Math.round(args.durationSeconds * fps);
        const ok = this.editor.createCrossDissolve(args.firstClipId, args.secondClipId, d);
        if (!ok) {
          return {
            success: false,
            error: 'Cross-dissolve failed — clips must be adjacent on the same track and longer than the dissolve.',
          };
        }
        return { success: true, data: { durationFrames: d } };
      }

      case 'set_clip_transition': {
        const args = toolArgs('set_clip_transition', rawArgs);
        const fps = this.editor.getProject().settings.fps;
        if (args.type === 'none') {
          const ok = this.editor.setClipTransition(args.clipId, null);
          return ok ? { success: true, data: { cleared: true } } : { success: false, error: 'Clip not found.' };
        }
        if (!args.direction || args.durationSeconds === undefined) {
          return { success: false, error: 'wipe/slide require a direction and durationSeconds.' };
        }
        const ok = this.editor.setClipTransition(args.clipId, {
          type: args.type,
          direction: args.direction,
          frames: Math.round(args.durationSeconds * fps),
          softness: args.softness,
        });
        return ok
          ? { success: true, data: { clipId: args.clipId, type: args.type, direction: args.direction } }
          : { success: false, error: 'Clip not found.' };
      }

      case 'set_project_settings': {
        const args = toolArgs('set_project_settings', rawArgs);
        let resolved: { fps?: number; width?: number; height?: number };
        try {
          resolved = resolveProjectSettings(args, this.editor.getProject().settings);
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }

        const report = this.editor.applyProjectSettings(resolved);
        if (!report) {
          return {
            success: false,
            error: `Resolution must be positive and no larger than ${MAX_CANVAS_EDGE} pixels on either edge.`,
          };
        }
        return {
          success: true,
          data: {
            fps: report.fps,
            resolution: `${report.width}x${report.height}`,
            aspectRatio: aspectRatioLabel(report.width, report.height),
            changed: report.changed,
            ...(report.changed.length === 0 ? { note: 'Settings already matched.' } : {}),
          },
        };
      }

      case 'undo': {
        const undone = this.editor.undo();
        if (undone) return { success: true, data: { action: 'undo' } };
        // The stale wording comes from the controller, which shares it with the
        // editor:undo IPC so the two surfaces cannot tell the user different
        // things about the same refusal.
        return {
          success: false,
          error: this.editor.undoRefusalMessage('undo') ?? 'Nothing to undo.',
        };
      }

      case 'redo': {
        const redone = this.editor.redo();
        if (redone) return { success: true, data: { action: 'redo' } };
        return {
          success: false,
          error: this.editor.undoRefusalMessage('redo') ?? 'Nothing to redo.',
        };
      }

      case 'new_project': {
        const args = toolArgs('new_project', rawArgs);
        try {
          const project = createEmptyProject(
            typeof args.name === 'string' && args.name.trim().length > 0
              ? args.name.trim()
              : 'Untitled Project',
          );
          // A new document owns no file, and the one it replaces must stop
          // being the session's: leaving it there is how the next Save
          // overwrites the project the agent just discarded.
          this.rememberSessionPath(null);
          this.editor.adoptProject(project, 'New project');
          // Drop the switch entry itself, here, rather than waiting for a
          // window's cleared-history report: until that report lands, an
          // agent/MCP undo in main would pass the history guard (no window
          // branch is on record yet) and restore the replaced document --
          // which every window would then adopt as an ordinary edit of the
          // new document, resurrecting it. Clearing at the switch makes
          // undo-of-the-switch impossible from the moment it completes;
          // the window report later forgets again, harmlessly.
          this.editor.forgetHistory();
          return {
            success: true,
            data: { name: project.name, tracks: project.timeline.tracks.length, clips: 0, media: 0 },
          };
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : 'Could not create the project.' };
        }
      }

      case 'open_project': {
        const args = toolArgs('open_project', rawArgs);
        if (typeof args.path !== 'string' || args.path.length === 0) {
          return { success: false, error: 'A project file path is required.' };
        }
        try {
          const json = await fs.readFile(args.path, 'utf8');
          const project = EditorController.deserialize(json).getProject();
          // Recorded here rather than by `project:save`: this read never
          // reaches a main-owned file handler, and the window that receives the
          // project by push cannot learn the path any other way — the project
          // document does not carry one. `ToolExecutor` holds a controller, not
          // a session, so the session comes from the registry rather than from
          // a caller passing an id it could get wrong.
          this.rememberSessionPath(args.path);
          this.editor.adoptProject(project, 'Open project');
          // As in new_project: the switch entry must not survive for an
          // undo issued before a window reports the switch.
          this.editor.forgetHistory();
          return {
            success: true,
            data: {
              path: args.path,
              name: project.name,
              clips: project.timeline.clips.length,
              media: project.media.length,
              tracks: project.timeline.tracks.length,
            },
          };
        } catch (err) {
          return {
            success: false,
            error: `Could not open ${args.path}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'save_project': {
        const args = toolArgs('save_project', rawArgs);
        if (typeof args.path !== 'string' || args.path.length === 0) {
          return { success: false, error: 'A project file path is required.' };
        }
        try {
          const json = this.editor.serialize();
          // Share the GUI's per-destination FIFO and unique-temp atomic write
          // contract so concurrent MCP saves cannot race on one staging path.
          await writeProjectFile(args.path, json);
          return { success: true, data: { path: args.path, bytes: Buffer.byteLength(json, 'utf8') } };
        } catch (err) {
          return {
            success: false,
            error: `Could not save ${args.path}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'export_project': {
        const args = toolArgs('export_project', rawArgs);
        const outputPath = typeof args.outputPath === 'string' ? args.outputPath : '';
        if (!path.isAbsolute(outputPath)) {
          return { success: false, error: 'outputPath must be an absolute path.' };
        }
        const format = args.format ?? 'mp4';
        const quality = args.quality ?? 'normal';
        // HDR profile (upstream #59): rides the same options object as
        // format/quality, schema-validated by the tool enum; absent means
        // the SDR default. Export settings are delivery options, not project
        // state, so like format/quality they enter no undo domain.
        const hdr = args.hdr;
        const options = {
          outputPath,
          format,
          quality,
          ...(hdr !== undefined ? { hdr } : {}),
        };

        // The exporter reports through the same events the delivery panel
        // consumes; capture them so an error that only arrives as an event
        // (e.g. FFmpeg's stderr tail) reaches the caller instead of a bare
        // exit-code message, and so a layer the graph could not render
        // faithfully (a missing LUT, an unbaked shape, an advanced title
        // degraded to drawtext) is named in the receipt rather than dropped
        // silently by a zero exit code.
        const events: { error?: string; bytes?: number; warnings: string[] } = { warnings: [] };
        const sink = {
          send: (channel: string, payload?: unknown) => {
            if (channel === 'export:complete') {
              events.bytes = (payload as { bytes?: number } | undefined)?.bytes;
            }
            if (channel === 'export:error') {
              events.error = typeof payload === 'string' ? payload : String(payload);
            }
            if (channel === 'export:warning') {
              events.warnings.push(typeof payload === 'string' ? payload : String(payload));
            }
          },
        };

        try {
          if (this.deps.runExport) {
            await this.deps.runExport(this.editor.getProject(), options, sink);
          } else {
            const { getExporter } = await import('../media/exporter');
            await getExporter().export(this.editor.getProject(), options, sink);
          }
          if (events.error) return { success: false, error: events.error };
          return {
            success: true,
            data: {
              outputPath,
              format,
              quality,
              bytes: events.bytes ?? null,
              ...(hdr !== undefined ? { hdr } : {}),
              ...(events.warnings.length > 0 ? { warnings: events.warnings } : {}),
            },
          };
        } catch (err) {
          // A failed export is already loud; the warnings describe a render
          // that never delivered, so they ride the success receipt only.
          return {
            success: false,
            error: events.error ?? (err instanceof Error ? err.message : String(err)),
          };
        }
      }

      case 'import_fcpxml': {
        const args = toolArgs('import_fcpxml', rawArgs);
        const xml = await fs.readFile(args.path, 'utf8');
        const plan = parseFcpxml(xml);
        const projectFps = this.editor.getProject().settings.fps;
        if (!plan.fps) {
          return { success: false, error: 'The file has no usable <format frameDuration>; frame mapping is undefined.' };
        }
        // The dialog path (shared/fcpxml/apply.ts) owns this rule and this
        // wording; asking it here keeps the two surfaces from drifting on what
        // counts as an unmappable rate. Asked before any asset is probed, so a
        // refused document leaves the library untouched.
        const rateRefusal = degenerateRateRefusal(plan, projectFps);
        if (rateRefusal !== null) {
          return { success: false, error: rateRefusal };
        }
        const toProjectFrames = frameRescaler(projectFps, plan.fps);

        // Assets: probe each unique path into the library; missing files are
        // reported and their clips skipped rather than failing the import.
        const assetIdByPath = new Map<string, string>();
        const dimsByPath = new Map<string, { width?: number; height?: number }>();
        const offline: string[] = [];
        for (const asset of plan.assets) {
          if (!fsSync.existsSync(asset.path)) {
            offline.push(asset.path);
            continue;
          }
          try {
            const probed = await probeMedia(asset.path);
            const id = nanoid();
            this.editor.addMedia({
              id,
              addedAt: new Date().toISOString(),
              ...probed,
              // The XML's source timecode fills in when the container has
              // none (#154); a container tag wins because it describes the
              // bytes.
              ...(asset.startTimecode && !probed.startTimecode
                ? { startTimecode: asset.startTimecode }
                : {}),
            });
            assetIdByPath.set(asset.path, id);
            dimsByPath.set(asset.path, { width: probed.width, height: probed.height });
          } catch {
            offline.push(asset.path);
          }
        }

        // Lanes materialize as fresh tracks so an import never collides with
        // existing content (additive contract stated in the tool description).
        const videoLaneTrack = new Map<number, string>();
        const audioLaneTrack = new Map<number, string>();
        const maxVLane = Math.max(0, ...plan.clips.filter((c) => c.kind !== 'audio').map((c) => c.lane));
        for (let lane = 0; lane <= maxVLane; lane++) {
          videoLaneTrack.set(lane, this.editor.addTrack('video'));
        }
        const audioLanes = plan.clips.filter((c) => c.kind === 'audio').map((c) => c.lane);
        for (const lane of [...new Set(audioLanes)].sort((a, b) => a - b)) {
          if (!audioLaneTrack.has(lane)) audioLaneTrack.set(lane, this.editor.addTrack('audio'));
        }

        let placed = 0;
        let titles = 0;
        for (const clip of plan.clips) {
          const startFrame = toProjectFrames(clip.startFrame);
          const durationFrames = Math.max(1, toProjectFrames(clip.durationFrames));
          const placedClip = withProjectKeyframeFrames(clip, toProjectFrames);

          if (clip.kind === 'title') {
            const trackId = videoLaneTrack.get(clip.lane);
            if (!trackId) continue;
            const titleId = this.editor.addTitleClip({
              trackId,
              text: clip.text,
              startFrame,
              durationFrames,
            });
            applyImportedTitleStyle(this.editor, titleId, placedClip);
            titles += 1;
            continue;
          }

          const assetId = assetIdByPath.get(clip.assetPath);
          if (!assetId) continue; // its source was offline
          const trackId = clip.kind === 'audio'
            ? audioLaneTrack.get(clip.lane)
            : videoLaneTrack.get(clip.lane);
          if (!trackId) continue;
          const sourceIn = toProjectFrames(clip.sourceInFrame);
          const newClipId = this.editor.addClip({
            assetId,
            trackId,
            startFrame,
            durationFrames,
          });
          // Source trim is a follow-up edit: addClip has no In/Out params.
          if (clip.sourceInFrame > 0) {
            this.editor.trimClip(newClipId, sourceIn, sourceIn + durationFrames);
          }
          // Imported adjustments ride one undoable batch — the linked twin's
          // share of the speed and its own level included, exactly as the dialog
          // path does (shared/fcpxml/apply.ts). A clip carrying none adds no
          // history.
          const dims = dimsByPath.get(clip.assetPath);
          applyImportedAdjustments(this.editor, newClipId, placedClip, {
            canvasWidth: this.editor.getProject().settings.width,
            canvasHeight: this.editor.getProject().settings.height,
            sourceWidth: dims?.width,
            sourceHeight: dims?.height,
          }, plan.clips, durationFrames);
          placed += 1;
        }

        return {
          success: true,
          data: {
            placedClips: placed,
            titles,
            assetsAdded: assetIdByPath.size,
            tracksCreated: videoLaneTrack.size + audioLaneTrack.size,
            offline,
            unsupported: plan.unsupported,
            note: 'Each placement is a separate undo step.',
          },
        };
      }

      case 'export_fcpxml': {
        const args = toolArgs('export_fcpxml', rawArgs);
        const report = exportFcpxmlWithReport(this.editor.getProject());
        await fs.writeFile(args.path, report.xml, 'utf8');
        // Mirror import_fcpxml's unsupported list, truncated for context:
        // one line per skipped clip, with counts so nothing is lost silently.
        const unsupported = report.unsupported.slice(0, 20);
        return {
          success: true,
          data: {
            path: args.path,
            exportedClips: report.exportedClips,
            skippedClips: report.skippedClips,
            unsupported,
            unsupportedTotal: report.unsupported.length,
            unsupportedTruncated: report.unsupported.length > unsupported.length,
          },
        };
      }

      case 'inspect_frame': {
        const args = toolArgs('inspect_frame', rawArgs);
        const asset = this.editor.getMedia().find((m) => m.id === args.assetId);
        if (!asset) return { success: false, error: 'Asset not found.' };
        if (asset.type === 'audio') {
          return { success: false, error: 'Audio assets have no frames to inspect.' };
        }
        const atSeconds = Math.max(0, args.atSeconds);
        const width = Math.min(1920, Math.max(160, args.width ?? 640));
        const height = Math.max(90, Math.round((width / (asset.width ?? 16)) * (asset.height ?? 9)));

        const { getFrameDecoder } = await import('../media/frame-decoder');
        const decoded = await getFrameDecoder().getFrame({
          assetPath: asset.path,
          width,
          height,
          sourceSeconds: atSeconds,
        });
        if (!decoded?.data) {
          return { success: false, error: `Could not decode a frame at ${atSeconds}s — check the offset against the asset duration.` };
        }

        const hash = createHash('sha1')
          .update(`${asset.path}|${atSeconds}|${width}`)
          .digest('hex')
          .slice(0, 12);
        // Real Electron stores frames under userData; tests (where the
        // electron module is a stub) fall back to the OS temp dir.
        let baseDir: string;
        try {
          type ElectronAppHost = { app?: { getPath(name: string): string }; default?: { app?: { getPath(name: string): string } } };
          const electronModule = (await import('electron')) as unknown as ElectronAppHost;
          const app = electronModule.app ?? electronModule.default?.app;
          baseDir = app ? app.getPath('userData') : path.join(os.tmpdir(), 'palmier-inspect-frames');
        } catch {
          baseDir = path.join(os.tmpdir(), 'palmier-inspect-frames');
        }
        const outPath = inspectFramePath(baseDir, hash);
        await rgbaToPng(decoded.data, width, height, outPath);

        const timecode = `${Math.floor(atSeconds / 60)}:${String(Math.floor(atSeconds % 60)).padStart(2, '0')}`;
        const imageBase64 = decoded.data.length < 2_000_000
          ? (await fs.readFile(outPath)).toString('base64')
          : undefined;
        return {
          success: true,
          data: {
            path: outPath,
            width,
            height,
            timecode: `${timecode} (${atSeconds.toFixed(2)}s)`,
            note: 'Open/read the PNG at `path` to view this frame.',
            ...(imageBase64 ? { imageBase64 } : {}),
          },
        };
      }

      case 'set_clip_motion': {
        const args = toolArgs('set_clip_motion', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        // Titles animate text size only (#539): sx/sy reuse the ordinary
        // scale tracks and scale the glyphs in preview and drawtext
        // export (shared titleTextScaleAt). Position/rotation tracks on a
        // title would be written but never rendered by any title path, so
        // they stay refused rather than silently inert.
        if (clip.type === 'title' && args.axis !== 'sx' && args.axis !== 'sy') {
          return { success: false, error: 'Title clips animate text size only: set_clip_motion on a title accepts sx/sy axes (animated text size, upstream #539); position and rotation keyframes do not apply to titles.' };
        }
        if (clip.type !== 'video' && clip.type !== 'image' && clip.type !== 'shape' && clip.type !== 'title') {
          return { success: false, error: 'Motion animation applies to video, image, shape, and title (sx/sy text size) clips only.' };
        }
        if (Array.isArray(args.points) && args.points.length === 0) {
          this.editor.applyClipProperties([args.clipId], 'Clear motion', (draft) => {
            if (args.axis === 'x') delete draft.motionX;
            else if (args.axis === 'y') delete draft.motionY;
            else if (args.axis === 'sx') delete draft.motionScaleX;
            else if (args.axis === 'sy') delete draft.motionScaleY;
            else delete draft.motionRot;
            return true;
          });
          return { success: true, data: { clipId: args.clipId, axis: args.axis, cleared: true } };
        }
        // A text-size factor must be positive: zero or a flip has no font
        // rendering (preview would degrade it to static size), so refuse
        // it at write time instead of storing an inert track. Media scale
        // axes keep their sign (a negative sx flips the picture). This
        // checks the ORIGINAL points, before sanitizeMotion's duplicate
        // collapse: [{0, 0}, {0, 1}, {60, 2}] must refuse, not silently
        // succeed once the zero is collapsed away by the later POINT at
        // the same frame.
        if (clip.type === 'title' && Array.isArray(args.points)
          && args.points.some((point: { value?: unknown }) => typeof point?.value === 'number' && point.value <= 0)) {
          return { success: false, error: 'Title text-size keyframes must be positive scale factors (greater than 0); 1 is the static size.' };
        }
        const track = sanitizeMotion(args.points);
        if (!track) {
          return { success: false, error: 'Need at least two keyframes with finite frame and value.' };
        }
        this.editor.applyClipProperties([args.clipId], 'Set motion', (draft) => {
          if (args.axis === 'x') draft.motionX = track;
          else if (args.axis === 'y') draft.motionY = track;
          else if (args.axis === 'sx') draft.motionScaleX = track;
          else if (args.axis === 'sy') draft.motionScaleY = track;
          else draft.motionRot = track;
          return true;
        });
        return {
          success: true,
          data: {
            clipId: args.clipId,
            axis: args.axis,
            keyframes: track,
          },
        };
      }

      case 'set_clip_opacity_keyframes': {
        const args = toolArgs('set_clip_opacity_keyframes', rawArgs);
        const clip = this.editor.getClips().find((candidate) => candidate.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        // Match the Inspector's decoded-media eligibility: video, image, and
        // generated clips share the media alpha path. Titles, shapes, audio,
        // and compound clips use separate render/transport paths.
        if (clip.type !== 'video' && clip.type !== 'image' && clip.type !== 'generated') {
          return {
            success: false,
            error: 'Opacity keyframes apply to video, image, and generated clips only; titles, shapes, audio, and compound clips use separate render/transport paths.',
          };
        }

        if (args.points.length === 0) {
          const changed = this.editor.setClipOpacityTrack(args.clipId, []);
          const current = this.editor.getClips().find((candidate) => candidate.id === args.clipId)?.opacityTrack;
          return {
            success: true,
            data: {
              clipId: args.clipId,
              changed,
              cleared: changed,
              keyframes: current ?? [],
            },
          };
        }

        // Validate the complete track before calling the sanctioned controller
        // mutation. The schema has already rejected non-finite/out-of-range
        // values; this catches short tracks and duplicate-frame collapse.
        const track = sanitizeMotion(args.points);
        const bounded = track?.filter((point) => point.value >= 0 && point.value <= 1) ?? [];
        if (bounded.length < 2) {
          return {
            success: false,
            error: 'Opacity keyframes need at least two distinct, finite points with values from 0 to 1.',
          };
        }

        const changed = this.editor.setClipOpacityTrack(args.clipId, args.points);
        const current = this.editor.getClips().find((candidate) => candidate.id === args.clipId)?.opacityTrack;
        return {
          success: true,
          data: {
            clipId: args.clipId,
            changed,
            cleared: false,
            keyframes: current ?? bounded,
          },
        };
      }

      case 'set_clip_volume_keyframes': {
        const args = toolArgs('set_clip_volume_keyframes', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'audio') {
          return { success: false, error: 'Volume keyframes apply to audio clips only.' };
        }
        if (Array.isArray(args.points) && args.points.length === 0) {
          this.editor.applyClipProperties([args.clipId], 'Clear volume keyframes', (draft) => {
            delete draft.volumeDb;
            return true;
          });
          return { success: true, data: { clipId: args.clipId, cleared: true } };
        }
        const track = sanitizeVolumeKeyframes(args.points);
        if (!track) {
          return { success: false, error: 'Need at least two keyframes with finite frame and value.' };
        }
        this.editor.applyClipProperties([args.clipId], 'Set volume keyframes', (draft) => {
          draft.volumeDb = track;
          return true;
        });
        return {
          success: true,
          data: {
            clipId: args.clipId,
            keyframes: track,
          },
        };
      }

      case 'set_clip_crop': {
        const args = toolArgs('set_clip_crop', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'video' && clip.type !== 'image') {
          return { success: false, error: 'Only video and image clips can be cropped.' };
        }
        const sanitized = sanitizeCrop(args);
        this.editor.applyClipProperties([args.clipId], 'Set crop', (draft) => {
          if (sanitized) draft.crop = sanitized;
          else delete draft.crop;
          return true;
        });
        return {
          success: true,
          data: {
            clipId: args.clipId,
            ...(sanitized ? { crop: sanitized } : {}),
            ...(sanitized ? {} : { cleared: true }),
          },
        };
      }

      case 'set_clip_edge_effects': {
        const args = toolArgs('set_clip_edge_effects', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'video' && clip.type !== 'image') {
          return { success: false, error: 'Edge effects apply to video and image clips only.' };
        }
        const rounding = args.edgeRounding;
        const softness = args.edgeSoftness;
        const receipt = this.editor.applyClipProperties([clip.id], 'Set edge effects', (draft) => {
          if (rounding !== undefined) {
            if (rounding === 0) delete draft.edgeRounding;
            else draft.edgeRounding = rounding;
          }
          if (softness !== undefined) {
            if (softness === 0) delete draft.edgeSoftness;
            else draft.edgeSoftness = softness;
          }
          return true;
        });
        if (receipt.changedClipIds.length === 0) {
          return {
            success: true,
            data: {
              clipId: clip.id,
              changed: false,
              edgeRounding: clip.edgeRounding ?? 0,
              edgeSoftness: clip.edgeSoftness ?? 0,
            },
          };
        }
        const updated = this.editor.getClips().find((candidate) => candidate.id === clip.id);
        return {
          success: true,
          data: {
            clipId: clip.id,
            changed: true,
            edgeRounding: updated?.edgeRounding ?? 0,
            edgeSoftness: updated?.edgeSoftness ?? 0,
            cleared: (updated?.edgeRounding ?? 0) === 0 && (updated?.edgeSoftness ?? 0) === 0,
          },
        };
      }

      case 'set_clip_chroma_key': {
        const args = toolArgs('set_clip_chroma_key', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'video' && clip.type !== 'image') {
          return { success: false, error: 'Chroma key applies to video and image clips only.' };
        }
        const merged = mergeChromaKey(clip.chromaKey, {
          keyColor: args.keyColor,
          tolerance: args.tolerance,
          softness: args.softness,
          spill: args.spill,
        });
        const receipt = this.editor.applyClipProperties([clip.id], 'Set chroma key', (draft) => {
          if (merged) draft.chromaKey = merged;
          else delete draft.chromaKey;
          return true;
        });
        if (receipt.changedClipIds.length === 0) {
          return {
            success: true,
            data: {
              clipId: clip.id,
              changed: false,
              chromaKey: clip.chromaKey ?? null,
            },
          };
        }
        const updated = this.editor.getClips().find((candidate) => candidate.id === clip.id);
        return {
          success: true,
          data: {
            clipId: clip.id,
            changed: true,
            chromaKey: updated?.chromaKey ?? null,
            cleared: !updated?.chromaKey,
          },
        };
      }

      case 'save_grade_preset': {
        const args = toolArgs('save_grade_preset', rawArgs);
        const clip = this.editor.getClips().find((candidate) => candidate.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'video' && clip.type !== 'image') {
          return { success: false, error: 'Color grading applies to video and image clips only.' };
        }
        const captured = capturePresetFromClip(clip, this.editor.getProject().settings);
        const result = this.gradePresets.save(args.name, captured.grade, captured.shot);
        if (!result.ok) return { success: false, error: result.error };
        return {
          success: true,
          data: {
            clipId: clip.id,
            preset: result.preset,
            presets: result.presets,
          },
        };
      }

      case 'rename_grade_preset': {
        const args = toolArgs('rename_grade_preset', rawArgs);
        const result = this.gradePresets.rename(args.presetId, args.name);
        if (!result.ok) return { success: false, error: result.error };
        return {
          success: true,
          data: {
            presetId: result.preset.id,
            preset: result.preset,
            presets: result.presets,
          },
        };
      }

      case 'delete_grade_preset': {
        const args = toolArgs('delete_grade_preset', rawArgs);
        const referencingClipIds = this.editor.getClips()
          .filter((clip) => clip.gradePresetId === args.presetId)
          .map((clip) => clip.id);
        const result = this.gradePresets.delete(args.presetId);
        if (!result.ok) return { success: false, error: result.error };
        return {
          success: true,
          data: {
            presetId: args.presetId,
            changed: result.changed,
            referencingClipIds,
            presets: result.presets,
          },
        };
      }

      case 'apply_grade_preset': {
        const args = toolArgs('apply_grade_preset', rawArgs);
        const targetModes = [
          args.clipId !== undefined,
          args.clipIds !== undefined,
          args.allProjectClips !== undefined,
        ].filter(Boolean).length;
        if (targetModes !== 1) {
          return { success: false, error: 'Provide exactly one of clipId, clipIds, or allProjectClips:true.' };
        }

        const allProjectClips = args.allProjectClips === true;
        const availableClips = this.editor.getClips();
        const clipIds = allProjectClips
          ? availableClips.map((clip) => clip.id)
          : args.clipId !== undefined
            ? [args.clipId as string]
            : [...new Set(args.clipIds as string[])];
        const clips = clipIds.map((clipId) => availableClips.find((candidate) => candidate.id === clipId));
        for (const [index, clip] of clips.entries()) {
          if (!clip) {
            return { success: false, error: `Clip not found: ${clipIds[index]}` };
          }
          if (clip.type !== 'video' && clip.type !== 'image') {
            return { success: false, error: 'Color grading applies to video and image clips only.' };
          }
        }
        const preset = this.gradePresets.get(args.presetId);
        if (!preset) return { success: false, error: 'Grade preset not found.' };

        // Propagation is opt-in per call and never inferred: an omitted flag
        // resolves to the requested clips alone, and a mode this tool does not
        // know is refused rather than quietly downgraded to that.
        let propagate: GradePresetPropagateMode | undefined;
        if (args.propagate !== undefined) {
          const parsed = parseGradePresetPropagateMode(args.propagate);
          if (!parsed.ok) return { success: false, error: parsed.error };
          propagate = parsed.mode;
        }
        const cover = resolveGradePresetPropagation(
          this.editor,
          clipIds,
          propagate === undefined ? [] : [propagate],
          (clip) => clip.type === 'video' || clip.type === 'image',
        );
        if (!cover.ok) return { success: false, error: cover.error };

        const linkPreset = args.linkPreset !== false;
        const report = applyGradePresetTo(this.editor, cover.cover.clipIds, preset, linkPreset);
        return {
          success: true,
          data: {
            presetId: preset.id,
            label: preset.label,
            clipIds: cover.cover.clipIds,
            linkPreset,
            ...(allProjectClips ? { allProjectClips: true } : {}),
            ...(propagate === undefined
              ? {}
              : { propagate, relatedClipIds: cover.cover.relatedClipIds }),
            changed: report.changedClipIds.length > 0,
            changedClipIds: report.changedClipIds,
            skippedClipIds: report.skippedClipIds,
          },
        };
      }

      case 'set_clip_color_grade': {
        const args = toolArgs('set_clip_color_grade', rawArgs);
        const clip = this.editor.getClips().find((c) => c.id === args.clipId);
        if (!clip) return { success: false, error: 'Clip not found.' };
        if (clip.type !== 'video' && clip.type !== 'image') {
          return { success: false, error: 'Color grading applies to video and image clips only.' };
        }
        const clear = args.clear === true;
        // Curves, wheels and hue curves are validated strictly: a malformed
        // point refuses the call rather than silently dropping part of the
        // requested look.
        let curvesPatch: GradeCurvePatch | undefined;
        if (args.curves !== undefined) {
          const parsed = parseGradeCurvePatch(args.curves);
          if (!parsed.ok) return { success: false, error: parsed.error };
          curvesPatch = parsed.patch;
        }
        let wheelsPatch: GradeWheelsPatch | undefined;
        if (args.wheels !== undefined) {
          const parsed = parseGradeWheelsPatch(args.wheels);
          if (!parsed.ok) return { success: false, error: parsed.error };
          wheelsPatch = parsed.patch;
        }
        let hueCurvesPatch: HueCurvesPatch | undefined;
        if (args.hueCurves !== undefined) {
          const parsed = parseHueCurvesPatch(args.hueCurves);
          if (!parsed.ok) return { success: false, error: parsed.error };
          hueCurvesPatch = parsed.patch;
        }
        // Effect stages (#157 subgroups) are validated strictly like the
        // wheels: a malformed component refuses the call rather than
        // silently rendering a different look.
        let clarityPatch: ClarityPatch | undefined;
        if (args.clarity !== undefined) {
          const parsed = parseClarityPatch(args.clarity);
          if (!parsed.ok) return { success: false, error: parsed.error };
          clarityPatch = parsed.patch;
        }
        let vignettePatch: VignettePatch | undefined;
        if (args.vignette !== undefined) {
          const parsed = parseVignettePatch(args.vignette);
          if (!parsed.ok) return { success: false, error: parsed.error };
          vignettePatch = parsed.patch;
        }
        let grainPatch: GrainPatch | undefined;
        if (args.grain !== undefined) {
          const parsed = parseGrainPatch(args.grain);
          if (!parsed.ok) return { success: false, error: parsed.error };
          grainPatch = parsed.patch;
        }
        let glowPatch: GlowPatch | undefined;
        if (args.glow !== undefined) {
          const parsed = parseGlowPatch(args.glow);
          if (!parsed.ok) return { success: false, error: parsed.error };
          glowPatch = parsed.patch;
        }
        if (args.blurRadius !== undefined
          && (!Number.isFinite(args.blurRadius)
            || args.blurRadius < EFFECT_LIMITS.blurRadius.min
            || args.blurRadius > EFFECT_LIMITS.blurRadius.max)) {
          return { success: false, error: 'Blur radius must be between 0 and 100.' };
        }
        // LUT paths are validated at the boundary: a missing or invalid
        // .cube file refuses the call with the reason instead of storing a
        // dead reference that would silently render ungraded.
        let lutRef: LutRef | 'clear' | undefined;
        let lutIntensityArg: number | undefined;
        if (args.lutPath !== undefined) {
          if (args.lutPath === '') {
            lutRef = 'clear';
          } else {
            if (typeof args.lutIntensity !== 'undefined'
              && (!Number.isFinite(args.lutIntensity) || args.lutIntensity < 0 || args.lutIntensity > 1)) {
              return { success: false, error: 'LUT intensity must be between 0 and 1.' };
            }
            const intensity = args.lutIntensity !== undefined
              ? args.lutIntensity
              : sanitizeLutRef(clip.lut)?.intensity ?? 1;
            const validation = validateLutFile(args.lutPath, intensity);
            if (!validation.ok) return { success: false, error: validation.error };
            lutRef = validation.ref;
          }
        } else if (args.lutIntensity !== undefined) {
          if (!Number.isFinite(args.lutIntensity) || args.lutIntensity < 0 || args.lutIntensity > 1) {
            return { success: false, error: 'LUT intensity must be between 0 and 1.' };
          }
          if (!sanitizeLutRef(clip.lut)) {
            return { success: false, error: 'No LUT is set on this clip — pass lutPath to choose one first.' };
          }
          lutIntensityArg = args.lutIntensity;
        }
        const sanitized = sanitizeColorGrade({
          ...(args.brightness !== undefined ? { brightness: args.brightness } : {}),
          ...(args.contrast !== undefined ? { contrast: args.contrast } : {}),
          ...(args.saturation !== undefined ? { saturation: args.saturation } : {}),
          ...(args.hueRotation !== undefined ? { hueRotation: args.hueRotation } : {}),
          ...(args.exposure !== undefined ? { exposure: args.exposure } : {}),
          ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
          ...(args.tint !== undefined ? { tint: args.tint } : {}),
          ...(args.vibrance !== undefined ? { vibrance: args.vibrance } : {}),
          ...(args.highlights !== undefined ? { highlights: args.highlights } : {}),
          ...(args.shadows !== undefined ? { shadows: args.shadows } : {}),
          ...(args.blacks !== undefined ? { blacks: args.blacks } : {}),
          ...(args.whites !== undefined ? { whites: args.whites } : {}),
          ...(args.invertColors !== undefined ? { invertColors: args.invertColors } : {}),
        });
        const receipt = this.editor.applyClipProperties(
          [clip.id],
          clear ? 'Reset color grade' : 'Set color grade',
          (draft) => {
            if (clear) {
              delete draft.brightness;
              delete draft.contrast;
              delete draft.saturation;
              delete draft.hueRotation;
              delete draft.exposure;
              delete draft.temperature;
              delete draft.tint;
              delete draft.vibrance;
              delete draft.highlights;
              delete draft.shadows;
              delete draft.blacks;
              delete draft.whites;
              delete draft.invertColors;
              delete draft.curves;
              delete draft.wheels;
              delete draft.hueCurves;
              delete draft.lut;
              delete draft.blurRadius;
              delete draft.clarity;
              delete draft.vignette;
              delete draft.grain;
              delete draft.glow;
              return true;
            }
            // A field passed at its default clears it, so a graded clip can
            // return to ungraded without a separate clear call.
            const defaults = { brightness: 0, contrast: 1, saturation: 1, hueRotation: 0, exposure: 0, temperature: 6500, tint: 0, vibrance: 0, highlights: 0, shadows: 0, blacks: 0, whites: 0 } as const;
            for (const field of ['brightness', 'contrast', 'saturation', 'hueRotation', 'exposure', 'temperature', 'tint', 'vibrance', 'highlights', 'shadows', 'blacks', 'whites'] as const) {
              if (args[field] === undefined) continue;
              const value = sanitized[field];
              if (value === undefined) continue;
              if (value === defaults[field]) delete draft[field];
              else draft[field] = value;
            }
            if (args.invertColors === true) draft.invertColors = true;
            else if (args.invertColors === false) delete draft.invertColors;
            if (curvesPatch) {
              // Per-channel merge like upstream GradeState.apply: a provided
              // channel replaces, an omitted one stays, and an empty channel
              // clears it. All-identity drops the field entirely.
              const existing: GradeCurve = sanitizeGradeCurve(draft.curves)
                ?? { master: [], red: [], green: [], blue: [] };
              const merged: GradeCurve = { ...existing, ...curvesPatch };
              const next = isIdentityGradeCurve(merged) ? undefined : merged;
              // Reference-stable no-op: clipsShallowEqual compares object
              // identity, so an identical patch must not rewrite the field.
              if (!gradeCurvesEqual(next, draft.curves)) {
                if (next) draft.curves = next;
                else delete draft.curves;
              }
            }
            if (wheelsPatch) {
              // Per-component merge like the scalar fields: a provided x, y,
              // or m replaces, an omitted one stays. All-identity drops the
              // field entirely, so steering every zone back to default clears
              // the wheels without a separate clear call.
              const existing: GradeWheels = sanitizeGradeWheels(draft.wheels)
                ?? { lift: { x: 0, y: 0, m: 0 }, gamma: { x: 0, y: 0, m: 1 }, gain: { x: 0, y: 0, m: 1 } };
              const merged: GradeWheels = {
                lift: { ...existing.lift, ...wheelsPatch.lift },
                gamma: { ...existing.gamma, ...wheelsPatch.gamma },
                gain: { ...existing.gain, ...wheelsPatch.gain },
              };
              const next = isIdentityGradeWheels(merged) ? undefined : merged;
              // Reference-stable no-op, like the curves stage above.
              if (!gradeWheelsEqual(next, draft.wheels)) {
                if (next) draft.wheels = next;
                else delete draft.wheels;
              }
            }
            if (hueCurvesPatch) {
              // Per-channel merge like the tone curves: a provided channel
              // replaces, an omitted one stays, and an empty channel clears
              // it. All-neutral drops the field entirely.
              const existing: HueCurves = sanitizeHueCurves(draft.hueCurves)
                ?? { hueVsHue: [], hueVsSat: [], hueVsLum: [] };
              const merged: HueCurves = { ...existing, ...hueCurvesPatch };
              const next = isIdentityHueCurves(merged) ? undefined : merged;
              // Reference-stable no-op, like the stages above.
              if (!hueCurvesEqual(next, draft.hueCurves)) {
                if (next) draft.hueCurves = next;
                else delete draft.hueCurves;
              }
            }
            if (lutRef === 'clear') {
              delete draft.lut;
            } else if (lutRef) {
              // Reference-stable no-op, like the stages above: an identical
              // path + intensity rewrites nothing, so the call adds no
              // history entry.
              if (!lutRefsEqual(lutRef, draft.lut)) draft.lut = lutRef;
            } else if (lutIntensityArg !== undefined) {
              // Re-blend the existing LUT (upstream's strength-only call):
              // the boundary already refused a missing LUT.
              const existing = sanitizeLutRef(draft.lut) ?? sanitizeLutRef(clip.lut);
              if (existing) {
                const next = { ...existing, intensity: lutIntensityArg };
                if (!lutRefsEqual(next, draft.lut)) draft.lut = next;
              }
            }
            // Blur radius is scalar-like: 0 clears the field, anything else
            // sets it. An identical value rewrites nothing (no history).
            if (args.blurRadius !== undefined) {
              const clean = sanitizeBlurRadius(args.blurRadius);
              if ((clean ?? null) !== (sanitizeBlurRadius(draft.blurRadius) ?? null)) {
                if (clean === undefined) delete draft.blurRadius;
                else draft.blurRadius = clean;
              }
            }
            if (clarityPatch && Object.keys(clarityPatch).length > 0) {
              const merged = { ...(sanitizeClarity(draft.clarity) ?? { ...DEFAULT_CLARITY }), ...clarityPatch };
              const next = sanitizeClarity(merged);
              if (!claritiesEqual(next, draft.clarity)) {
                if (next) draft.clarity = next;
                else delete draft.clarity;
              }
            }
            if (vignettePatch && Object.keys(vignettePatch).length > 0) {
              // Per-component merge like the wheels: a provided component
              // replaces, an omitted one stays. All-default drops the field
              // entirely, so steering every slider back to default clears
              // the vignette without a separate clear call.
              const merged = { ...(sanitizeVignette(draft.vignette) ?? { ...DEFAULT_VIGNETTE }), ...vignettePatch };
              const next = sanitizeVignette(merged);
              if (!vignettesEqual(next, draft.vignette)) {
                if (next) draft.vignette = next;
                else delete draft.vignette;
              }
            }
            if (grainPatch && Object.keys(grainPatch).length > 0) {
              const merged = { ...(sanitizeGrain(draft.grain) ?? { ...DEFAULT_GRAIN }), ...grainPatch };
              const next = sanitizeGrain(merged);
              if (!grainsEqual(next, draft.grain)) {
                if (next) draft.grain = next;
                else delete draft.grain;
              }
            }
            if (glowPatch && Object.keys(glowPatch).length > 0) {
              const merged = { ...(sanitizeGlow(draft.glow) ?? { ...DEFAULT_GLOW }), ...glowPatch };
              const next = sanitizeGlow(merged);
              if (!glowsEqual(next, draft.glow)) {
                if (next) draft.glow = next;
                else delete draft.glow;
              }
            }
            return true;
          },
        );
        const updated = this.editor.getClips().find((candidate) => candidate.id === clip.id);
        return {
          success: true,
          data: {
            clipId: clip.id,
            changed: receipt.changedClipIds.length > 0,
            brightness: updated?.brightness ?? 0,
            contrast: updated?.contrast ?? 1,
            saturation: updated?.saturation ?? 1,
            hueRotation: updated?.hueRotation ?? 0,
            exposure: updated?.exposure ?? 0,
            temperature: updated?.temperature ?? 6500,
            tint: updated?.tint ?? 0,
            vibrance: updated?.vibrance ?? 0,
            highlights: updated?.highlights ?? 0,
            shadows: updated?.shadows ?? 0,
            blacks: updated?.blacks ?? 0,
            whites: updated?.whites ?? 0,
            invertColors: updated?.invertColors ?? false,
            curves: sanitizeGradeCurve(updated?.curves) ?? null,
            wheels: sanitizeGradeWheels(updated?.wheels) ?? null,
            hueCurves: sanitizeHueCurves(updated?.hueCurves) ?? null,
            lut: sanitizeLutRef(updated?.lut) ?? null,
            blurRadius: sanitizeBlurRadius(updated?.blurRadius) ?? 0,
            clarity: sanitizeClarity(updated?.clarity) ?? null,
            vignette: sanitizeVignette(updated?.vignette) ?? null,
            grain: sanitizeGrain(updated?.grain) ?? null,
            glow: sanitizeGlow(updated?.glow) ?? null,
            cleared: !updated || (!hasColorGrade(updated) && !hasEffects(updated)),
          },
        };
      }

      case 'remove_words': {
        const args = toolArgs('remove_words', rawArgs);
        return this.removeWords(args);
      }

      case 'transcribe_audio': {
        const args = toolArgs('transcribe_audio', rawArgs);
        // Source scope (#429): asset-scoped (assetId, optional embedded
        // trackIndex) XOR timeline-track-scoped (timelineTrackIndex).
        // Upstream rejects clipId+trackIndex together; here the embedded
        // trackIndex likewise cannot combine with the timeline scope,
        // because a timeline clip plays its asset's default stream.
        const hasTimelineScope = args.timelineTrackIndex !== undefined;
        if (hasTimelineScope && args.assetId !== undefined) {
          return { success: false, error: 'Pass either assetId or timelineTrackIndex, not both.' };
        }
        if (hasTimelineScope && args.trackIndex !== undefined) {
          return {
            success: false,
            error: 'timelineTrackIndex cannot be combined with trackIndex (the embedded-stream selection). A timeline track resolves each clip to its asset with the backend default stream selection; to transcribe a non-default embedded stream, pass assetId with trackIndex instead.',
          };
        }
        if (!hasTimelineScope && args.assetId === undefined) {
          return { success: false, error: 'assetId is required unless timelineTrackIndex is passed.' };
        }
        if (args.transcriptOnly && !hasTimelineScope) {
          return { success: false, error: 'transcriptOnly requires timelineTrackIndex: it refreshes the remembered timeline transcript (and places no captions); the asset-scoped form has no timeline words to return.' };
        }
        // The prep revision is captured with the scope, before any await:
        // the timeline scope retains clip objects, so an edit during engine
        // setup (another request moving a clip) must stale the commit below
        // rather than place cues at the retained positions (#372, #429).
        const revisionAtStart = this.editor.getProject().updatedAt;
        let timelineScope: TimelineTranscriptionScope | null = null;
        if (hasTimelineScope) {
          try {
            timelineScope = resolveTimelineTrackTranscriptionScope(
              this.editor.getTracks(), this.editor.getClips(), this.editor.getMedia(),
              args.timelineTrackIndex!,
            );
          } catch (err: unknown) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        }
        const asset: MediaAsset | null = timelineScope
          ? null
          : (this.editor.getMedia().find((m) => m.id === args.assetId) ?? null);
        if (!timelineScope && !asset) return { success: false, error: 'Asset not found.' };

        // Audio-track selection (#429): validate the positional trackIndex
        // once against the asset's ffprobe audio streams and resolve it to
        // the stream's stable identity (absolute stream index + ffprobe id);
        // engines below consume only that resolution. Omitted preserves
        // each backend's existing default stream selection, with no probe.
        let selectedTrack: AudioTrackInfo | null = null;
        if (!timelineScope && args.trackIndex !== undefined) {
          let available: AudioTrackInfo[];
          try {
            available = await (this.deps.probeAudioTracks ?? probeAudioTracks)(asset!.path);
          } catch (err: unknown) {
            return {
              success: false,
              error: 'Could not enumerate audio tracks of "' + asset!.filename + '" to validate trackIndex ' + String(args.trackIndex) + ': ' + (err instanceof Error ? err.message : String(err)),
            };
          }
          selectedTrack = resolveAudioTrack(available, args.trackIndex) ?? null;
          if (!selectedTrack) {
            return {
              success: false,
              error: 'Audio track ' + String(args.trackIndex) + ' does not exist in "' + asset!.filename + '". Available audio tracks: ' + describeAudioTracks(available) + '. Omit trackIndex to use the backend default stream selection.',
            };
          }
        }
        const trackReceipt = selectedTrack ? {
          audioTrackIndex: selectedTrack.trackIndex,
          audioTrackId: audioTrackStableId(selectedTrack),
          audioStreamIndex: selectedTrack.streamIndex,
        } : {};
        const timelineReceipt = timelineScope ? {
          timelineTrackIndex: timelineScope.trackIndex,
          timelineTrackId: timelineScope.track.id,
          timelineTrackName: timelineScope.track.name,
          sourceClipIds: timelineScope.targets.map((target) => target.clip.id),
          sourceAssetIds: [...new Set(timelineScope.targets.map((target) => target.asset.id))],
        } : {};

        // Engine resolution + per-asset transcription now live in
        // transcribeAssets (shared with remove_words' fresh/recompute paths);
        // the prep revision above was captured with the scope, before any
        // await, exactly as before.
        let transcription: TranscriptionResult;
        const timelineTranscriptions = new Map<string, TranscriptionResult>();
        let transcriptionProvider = '';
        let transcriptionModel: string | undefined;
        try {
          const assetsToTranscribe = timelineScope
            ? [...new Map(timelineScope.targets.map((target) => [target.asset.id, target.asset])).values()]
            : [asset!];
          const run = await this.transcribeAssets(assetsToTranscribe, {
            language: args.language,
            engine: args.engine,
            model: args.model,
            selectedTrack,
          });
          transcriptionProvider = run.provider;
          transcriptionModel = run.model;
          for (const [assetId, result] of run.byAssetId) timelineTranscriptions.set(assetId, result);
          transcription = timelineScope
            ? timelineTranscriptions.get(timelineScope.targets[0]!.asset.id)!
            : timelineTranscriptions.get(asset!.id)!;
        } catch (err: unknown) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
        const allTranscriptions = timelineScope ? [...timelineTranscriptions.values()] : [transcription];
        if (allTranscriptions.every((entry) => entry.words.length === 0 && entry.segments.length === 0)) {
          // Upstream stores the session even for an empty transcript; the
          // timeline scope does the same here (with no words to index).
          if (timelineScope) {
            // A slow empty result must not overwrite a newer session: the
            // revision captured with the scope gates publishing, exactly
            // as the placement commit gates cues.
            if (this.editor.getProject().updatedAt !== revisionAtStart) {
              return { success: false, error: 'The timeline changed while the asset was being transcribed; captions were not placed. Run transcribe_audio again.' };
            }
            this.rememberTranscriptSession({
              scopeTrackId: timelineScope.track.id,
              targets: timelineScope.targets,
              transcriptionsByAssetId: timelineTranscriptions,
              provider: transcriptionProvider,
              model: transcriptionModel,
              language: typeof args.language === 'string' ? args.language : undefined,
              fps: this.editor.getProject().settings.fps,
            });
          }
          return {
            success: true,
            data: { cues: 0, words: 0, text: transcription.text, note: 'Transcription returned no timed words — nothing was placed.', ...trackReceipt, ...timelineReceipt, ...(timelineScope ? this.transcriptWordsReceipt([]) : {}) },
          };
        }

        const planOptions = normalizeCaptionPlanOptions({
          ...(args.maxWordsPerCue !== undefined ? { maxWordsPerCue: args.maxWordsPerCue } : {}),
          ...(args.maxCharsPerLine !== undefined ? { maxCharsPerLine: args.maxCharsPerLine } : {}),
          ...(args.maxLines !== undefined ? { maxLines: args.maxLines } : {}),
          ...(args.pauseBreakSec !== undefined ? { pauseBreakSec: args.pauseBreakSec } : {}),
          ...(args.closeGapSec !== undefined ? { closeGapSec: args.closeGapSec } : {}),
        });
        // Planning is the fast pure pass; the commit is the guarded step: it
        // revalidates the revision captured above, so a project edited during
        // transcription (a user in the window, another agent tool) cannot be
        // overwritten with cues anchored to the old state.
        const staleError = (status: string) => (status === 'stale'
          ? 'The timeline changed while the asset was being transcribed; captions were not placed. Run transcribe_audio again.'
          : 'Caption preparation was cancelled; nothing was placed.');
        if (args.transcriptOnly) {
          // Transcript-only refresh (upstream get_transcript is read-only):
          // remember the session and return its words without placing a
          // caption track, so refreshing indices after a cut does not stack
          // duplicate captions. The revision captured with the scope gates
          // publishing, exactly as the placement commit below gates cues.
          if (this.editor.getProject().updatedAt !== revisionAtStart) {
            return { success: false, error: staleError('stale') };
          }
          const sessionWords = this.rememberTranscriptSession({
            scopeTrackId: timelineScope!.track.id,
            targets: timelineScope!.targets,
            transcriptionsByAssetId: timelineTranscriptions,
            provider: transcriptionProvider,
            model: transcriptionModel,
            language: typeof args.language === 'string' ? args.language : undefined,
            fps: this.editor.getProject().settings.fps,
          });
          return {
            success: true,
            data: {
              cues: 0,
              trackId: '',
              words: sessionWords.length,
              model: [...new Set([...timelineTranscriptions.values()].map((entry) => entry.model))].join(', '),
              previewText: sessionWords[0]?.text ?? '',
              ...(sessionWords.length === 0 ? { note: 'Transcription returned no valid timed words in the selected timeline range.' } : {}),
              ...trackReceipt,
              ...timelineReceipt,
              ...this.transcriptWordsReceipt(sessionWords),
            },
          };
        }
        let applied: ReturnType<typeof applyCaptionCues>;
        let previewText = '';
        const assetWordCount = transcription.words.filter(
          (word) => word.word.trim().length > 0 && isValidWordTiming(word),
        ).length;
        let modelName = transcription.model;
        if (timelineScope) {
          const fps = this.editor.getProject().settings.fps;
          let placements: ReturnType<typeof resolveCaptionPlacements> = [];
          const preparedTl = new CaptionPrepQueue({
            currentRevision: () => this.editor.getProject().updatedAt,
          }).begin({ revision: revisionAtStart }).commit(() => {
            // Per-clip anchoring with the SAME placement math as the asset
            // path (placeCaptionCue from the clip's start frame): the
            // timeline scope changes which clips are sources, not how a
            // cue is laid out over its source. Placements ride in this
            // closure because the prep queue's commit is cue-typed.
            const allCues: ReturnType<typeof planCaptions> = [];
            placements = timelineScope!.targets.flatMap((target) => {
              // Map this clip's words through its own source window (trim
              // inPoint + speed, via the shared source-time model): select
              // words overlapping the played window, express them in
              // clip-local seconds, plan, then clamp each placement into
              // the clip's played range. Without this a trimmed or repeated
              // fragment would receive the whole asset's words at the clip
              // start — duplicated and misaligned captions. The asset path
              // above keeps its long-standing base-frame anchoring; the
              // timeline scope is per-clip by construction (upstream maps
              // per fragment the same way).
              const { clip } = target;
              const window = clipTrimSeconds(clip, fps);
              const clipEnd = clip.startFrame + clip.durationFrames;
              const localWords = (timelineTranscriptions.get(target.asset.id)!.words)
                .filter((word) => isValidWordTiming(word) && word.endSec > window.start && word.startSec < window.end)
                .map((word) => ({
                  word: word.word,
                  startSec: Math.max(0, (timelineFrameForSourceSeconds(clip, word.startSec, fps) - clip.startFrame) / fps),
                  endSec: Math.max(0, (timelineFrameForSourceSeconds(clip, word.endSec, fps) - clip.startFrame) / fps),
                }));
              const cues = planCaptions(localWords, planOptions);
              allCues.push(...cues);
              return resolveCaptionPlacements(clip.startFrame, cues, fps)
                .map((placement) => {
                  const startFrame = Math.max(placement.startFrame, clip.startFrame);
                  const endFrame = Math.min(placement.startFrame + placement.durationFrames, clipEnd);
                  return { ...placement, startFrame, durationFrames: Math.max(1, endFrame - startFrame) };
                })
                .filter((placement) => placement.startFrame < clipEnd
                  && placement.startFrame + placement.durationFrames > clip.startFrame);
            });
            return allCues;
          });
          if (preparedTl.status !== 'current') {
            return { success: false, error: staleError(preparedTl.status) };
          }
          applied = applyCaptionPlacements(this.editor, placements, { closeGapSec: planOptions.closeGapSec });
          previewText = placements[0]?.text ?? '';
          modelName = [...new Set([...timelineTranscriptions.values()].map((entry) => entry.model))].join(', ');
        } else {
          const prepared = new CaptionPrepQueue({
            currentRevision: () => this.editor.getProject().updatedAt,
          }).begin({ revision: revisionAtStart }).commit(
            () => planCaptions(transcription.words, planOptions),
          );
          if (prepared.status !== 'current') {
            return { success: false, error: staleError(prepared.status) };
          }
          // Anchored on the source asset, so cues land over the clip the speech
          // is in rather than at frame 0 (see shared/captions/apply.ts).
          applied = applyCaptionCues(this.editor, prepared.cues, { assetId: asset!.id, closeGapSec: planOptions.closeGapSec });
          previewText = prepared.cues[0]?.text ?? '';
        }

        // The timeline scope remembers its transcript as the session
        // remove_words gates on, and returns its word rows so the indices
        // it assigned are the ones a later index-based removal cuts.
        const sessionWords = timelineScope
          ? this.rememberTranscriptSession({
              scopeTrackId: timelineScope.track.id,
              targets: timelineScope.targets,
              transcriptionsByAssetId: timelineTranscriptions,
              provider: transcriptionProvider,
              model: transcriptionModel,
              language: typeof args.language === 'string' ? args.language : undefined,
              fps: this.editor.getProject().settings.fps,
            })
          : null;
        return {
          success: true,
          data: {
            cues: applied.count,
            trackId: applied.trackId,
            // Timeline words count indexed rows across played clip windows,
            // including repeated clips, before the receipt's row cap.
            words: sessionWords?.length ?? assetWordCount,
            model: modelName,
            previewText,
            ...(applied.count === 0 ? { note: 'Transcription produced no placeable caption cues in the selected source range — nothing was placed.' } : {}),
            ...trackReceipt,
            ...timelineReceipt,
            ...(sessionWords ? this.transcriptWordsReceipt(sessionWords) : {}),
          },
        };
      }

      case 'apply_layout': {
        const args = toolArgs('apply_layout', rawArgs);
        try {
          // Upstream PR #493 parity: every layout item must resolve before
          // anything mutates — an unknown id (including a nested timeline's
          // id passed where a clip id belongs) refuses the whole call, the
          // same "clip not found" shape nest_clips/flatten_compound report.
          // Compound clips (upstream mediaType 'sequence') are visual layout
          // items like video/image clips: the layout positions the compound
          // clip itself and never touches its nested content. Audio clips
          // keep the controller's documented skip.
          const knownClipIds = new Set(this.editor.getClips().map((clip) => clip.id));
          for (const clipId of args.clipIds) {
            if (!knownClipIds.has(clipId)) {
              return { success: false, error: `Clip not found: ${clipId}` };
            }
          }
          const count = this.editor.applyLayout(args.clipIds, args.preset);
          if (count === 0) {
            return {
              success: false,
              error: 'apply_layout found no visual clips to arrange (audio clips are skipped).',
            };
          }
          return {
            success: true,
            data: {
              preset: args.preset,
              clipsArranged: count,
              requested: args.clipIds.length,
            },
          };
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : 'Layout application failed.',
          };
        }
      }

      case 'generate_media': {
        const args = toolArgs('generate_media', rawArgs);
        const configured = configuredProvidersFor(args.type);
        if (configured.length === 0) {
          return {
            success: false,
            error: `No generation provider with an API key supports ${args.type}. Add a key under Settings → Generation (providers: ${listGenerationProviders().map((p) => p.id).join(', ')}).`,
          };
        }
        const provider = ((args.providerId && configured.find((p) => p.id === args.providerId))
          ?? configured[0]!) as GenerationProvider;
        const modelId = args.modelId ?? provider.getModels(args.type)[0];

        // A duration the resolved model cannot honour (per the limits its
        // provider publishes) refuses here, before any provider call — same
        // boundary discipline as the reference check below. Omitted passes:
        // the provider applies its own default.
        const durationError = validateGenerationDuration(provider, modelId, args.durationSeconds);
        if (durationError) return { success: false, error: durationError };

        // A reference image is validated against the resolved model before the
        // request exists, so a refused path costs no provider call and leaves
        // the project untouched. Omitted means text-to-image exactly as before.
        let referenceImagePath: string | undefined;
        if (args.referenceImagePath !== undefined) {
          const reference = validateReferenceImage(args.referenceImagePath, {
            type: args.type,
            providerName: provider.name,
            model: modelId,
          });
          if (!reference.ok) return { success: false, error: reference.error };
          referenceImagePath = reference.path;
        }

        // The generated file lands in the generation cache; import it as a
        // first-class library asset so the model can place it like anything
        // else. A probe failure still imports nothing but reports cleanly.
        const result = await runGeneration(
          {
            type: args.type,
            prompt: args.prompt,
            provider: provider.id,
            durationSeconds: args.durationSeconds,
            width: args.width,
            height: args.height,
            negativePrompt: args.negativePrompt,
            ...(referenceImagePath ? { referenceImagePath } : {}),
            extra: { model: modelId },
          },
          { timeoutMs: GENERATION_TIMEOUT_MS },
        );
        if (result.status !== 'completed' || !result.outputPath) {
          return {
            success: false,
            error: `Generation failed: ${result.error ?? 'provider returned no output'}`,
          };
        }

        try {
          const probed = await probeMedia(result.outputPath);
          // The probe result carries technical metadata; the library asset
          // adds identity and audit fields.
          const assetId = nanoid();
          this.editor.addMedia({
            id: assetId,
            addedAt: new Date().toISOString(),
            ...probed,
            duration: Math.max(
              0,
              secondsToProjectFrames(probed.duration, this.editor.getProject().settings.fps),
            ),
            generatedBy: {
              provider: provider.id,
              model: modelId,
              ...(typeof result.costCredits === 'number' && Number.isFinite(result.costCredits)
                ? { costCredits: result.costCredits }
                : {}),
              ...(referenceImagePath ? { referenceImagePath } : {}),
            },
          });
          return {
            success: true,
            data: {
              assetId,
              path: probed.path,
              filename: probed.filename,
              provider: provider.id,
              model: modelId,
              durationSec: probed.duration,
              ...(referenceImagePath ? { referenceImagePath } : {}),
            },
          };
        } catch (err: unknown) {
          return {
            success: false,
            error: `Generated file could not be probed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }

      case 'describe_media': {
        const args = toolArgs('describe_media', rawArgs);
        const asset = this.editor.getMedia().find((m) => m.id === args.assetId);
        if (!asset) return { success: false, error: 'Asset not found.' };
        if (asset.type === 'audio') {
          return { success: false, error: 'Audio assets have no frames to describe.' };
        }
        // An injected null (tests, headless) means "no provider" and is
        // respected; the Electron store is only consulted when no injector
        // was provided at all.
        let runtime = this.deps.getVisionRuntime
          ? await this.deps.getVisionRuntime()
          : null;
        if (!runtime && !this.deps.getVisionRuntime) {
          try {
            const { getVisionRuntime } = await import('./ipc-vision');
            runtime = await getVisionRuntime();
          } catch { /* electron absent in tests */ }
        }
        if (!runtime) {
          return {
            success: false,
            error: 'No vision-capable provider with an API key is configured. Add one under AI Settings.',
          };
        }
        // Lightweight frame source: the tile thumbnail when it exists on
        // disk, the image file itself for stills, otherwise a single capped
        // decode (never the full video) — the same source the media tile
        // shows, so the model describes what the user sees.
        let imagePath: string | null = null;
        try {
          if (asset.thumbnailPath && fsSync.existsSync(asset.thumbnailPath)) {
            imagePath = asset.thumbnailPath;
          } else if (asset.type === 'image') {
            imagePath = asset.path;
          } else {
            const { getFrameDecoder } = await import('../media/frame-decoder');
            const width = 640;
            const height = Math.max(
              90,
              Math.round((width / (asset.width ?? 16)) * (asset.height ?? 9)),
            );
            const decoded = await getFrameDecoder().getFrame({
              assetPath: asset.path,
              width,
              height,
              sourceSeconds: 1,
            });
            if (!decoded?.data) {
              return { success: false, error: 'Could not decode a frame — check the source file is readable.' };
            }
            let baseDir: string;
            try {
              type ElectronAppHost = { app?: { getPath(name: string): string }; default?: { app?: { getPath(name: string): string } } };
              const electronModule = (await import('electron')) as unknown as ElectronAppHost;
              const app = electronModule.app ?? electronModule.default?.app;
              baseDir = app ? app.getPath('userData') : path.join(os.tmpdir(), 'palmier-inspect-frames');
            } catch {
              baseDir = path.join(os.tmpdir(), 'palmier-inspect-frames');
            }
            const hash = createHash('sha1')
              .update(`describe|${asset.path}|${width}`)
              .digest('hex')
              .slice(0, 12);
            const outPath = inspectFramePath(baseDir, hash);
            await rgbaToPng(decoded.data, width, height, outPath);
            imagePath = outPath;
          }
        } catch (err: unknown) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
        try {
          const runDescribe =
            this.deps.describeImage
            ?? (await import('./describe')).describeImage;
          const { truncateForReceipt } = await import('./describe');
          const out = await runDescribe(runtime, imagePath!);
          // One undoable media-field write, same path as the UI Describe
          // button (ReplaceMediaCommand via setAssetDescription).
          this.editor.setAssetDescription(asset.id, out.description);
          return {
            success: true,
            data: {
              assetId: asset.id,
              description: truncateForReceipt(out.description),
              fullLength: out.description.length,
              model: out.model,
              provider: out.provider,
              updated: true,
            },
          };
        } catch (err: unknown) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      default:
        return { success: false, error: `Unhandled tool: ${name}` };
    }
  }

  /**
   * Scoped removal (upstream PR #426's `clipIds` contract): the selected
   * audio clips are the detection sources, their silence maps to timeline
   * ranges, and one ripple transaction per anchor track cuts them — linked
   * partners and sync-locked tracks ride along. Detection runs before any
   * edit, so a missing source refuses the whole request instead of
   * half-editing it; one detector call per distinct source path.
   */
  /**
   * Transcription engine run shared by `transcribe_audio` and `remove_words`
   * (upstream PR #429): resolve the engine once — per-job `engine`, else the
   * persisted choice; `auto` prefers local when binary + model are present,
   * then the custom endpoint, then cloud BYOK; explicit engines never fall
   * back — then transcribe each DISTINCT asset once. The asset scope passes
   * its one asset with the resolved embedded-stream selection; timeline
   * scopes pass each clip's asset with the backend default stream, the
   * stream the clip plays. A resolution refusal throws with the resolver's
   * message, which `transcribe_audio` returned verbatim before this shared.
   */
  private async transcribeAssets(
    assets: readonly MediaAsset[],
    opts: {
      language?: unknown;
      engine?: unknown;
      model?: string;
      selectedTrack?: AudioTrackInfo | null;
    },
  ): Promise<{ byAssetId: Map<string, TranscriptionResult>; provider: string; model?: string }> {
    const selectedTrack = opts.selectedTrack ?? null;
    // Engine resolution (#39 local half / #287).
    let transcribeConfig: {
      baseUrl?: string; apiKey?: string; model?: string;
      engine?: unknown; localModel?: unknown; localBinaryPath?: string;
    } = {};
    try {
      const { getTranscribeConfig } = await import('../media/transcribe-config');
      transcribeConfig = getTranscribeConfig();
    } catch { /* electron absent in tests */ }
    const customRuntime = transcribeConfig.baseUrl && transcribeConfig.apiKey
      ? { baseUrl: transcribeConfig.baseUrl, apiKey: transcribeConfig.apiKey }
      : null;
    // An explicit local job never consults cloud credentials at all —
    // not just "no fallback request", no key lookup either.
    const localOnly = normalizeSttEngine(opts.engine ?? transcribeConfig.engine) === 'local';
    const cloudRuntime = localOnly
      ? customRuntime
      : (customRuntime
        ?? await (this.deps.getTranscriptionRuntime?.() ?? Promise.resolve(null)));

    const localModelId = isKnownLocalModel(opts.model)
      ? opts.model
      : (typeof transcribeConfig.localModel === 'string' ? transcribeConfig.localModel : DEFAULT_LOCAL_MODEL);
    let localDir: string | null = null;
    try {
      localDir = await (this.deps.getLocalSttDir?.() ?? defaultLocalSttDir());
    } catch { /* unavailable host */ }
    let localAvailability = {
      binaryPresent: false,
      binaryMissingOverride: false,
      modelId: localModelId,
      modelPresent: false,
    };
    if (localDir) {
      const probe = await probeLocalBinary({
        userDataDir: localDir,
        override: transcribeConfig.localBinaryPath,
      });
      const modelPath = resolveLocalSttPaths(localDir).modelPath(localModelId);
      localAvailability = {
        binaryPresent: probe.found,
        binaryMissingOverride: probe.missingOverride,
        modelId: localModelId,
        modelPresent: !!modelPath && fsSync.existsSync(modelPath),
      };
    }

    const resolution = resolveSttEngine(
      { requested: opts.engine, language: opts.language, cloudAvailable: !!cloudRuntime },
      transcribeConfig,
      localAvailability,
    );
    if (resolution.kind === 'refusal') {
      throw new Error(resolution.error);
    }
    // The model this run resolves to, remembered with a transcript session
    // so a later cache-miss transcription reuses it (the configured default
    // may be a different, possibly undownloaded, local model).
    const resolvedModel = resolution.kind === 'local'
      ? resolution.modelId
      : resolution.kind === 'custom'
        ? (opts.model ?? transcribeConfig.model)
        : opts.model;

    // One transcription per DISTINCT source asset (upstream caches per
    // source URL the same way). Failures throw with the messages the
    // transcribe_audio inline branches returned before.
    // File identity captured before the engine reads each source, so the
    // write-through store can refuse words from a file that was replaced
    // while the engine ran (the batch delay between assets permits it).
    const identityByAssetId = new Map<string, { size: number; mtimeMs: number } | null>();
    const transcribeTarget = async (targetAsset: MediaAsset): Promise<TranscriptionResult> => {
      if (!selectedTrack) identityByAssetId.set(targetAsset.id, await statAssetIdentity(targetAsset.path));
      if (resolution.kind === 'local') {
        const runLocal = this.deps.runLocalTranscription ?? ((input) => runWhisperLocal({
          userDataDir: localDir,
          binaryOverride: transcribeConfig.localBinaryPath,
          audioPath: input.audioPath,
          language: input.language,
          modelId: input.modelId,
          audioStreamIndex: input.audioStreamIndex,
        }));
        try {
          return await runLocal({
            audioPath: targetAsset.path,
            language: typeof opts.language === 'string' ? opts.language : undefined,
            modelId: resolution.modelId,
            ...(selectedTrack ? {
              audioStreamIndex: selectedTrack.streamIndex,
              audioTrackId: audioTrackStableId(selectedTrack),
            } : {}),
          });
        } catch (err: unknown) {
          throw err instanceof Error ? err : new Error(String(err));
        }
      } else {
        const runtime = resolution.kind === 'custom' ? customRuntime : cloudRuntime;
        if (!runtime) {
          throw new Error('The transcription runtime became unavailable — try again.');
        }
        const cloudModel = resolution.kind === 'custom' ? (opts.model ?? transcribeConfig.model) : opts.model;
        // Cloud/custom endpoints receive one file and pick its default
        // stream, so a selected track (#429) is extracted to a temp WAV
        // first; the extracted file is removed on every outcome.
        let extractedPath: string | null = null;
        if (selectedTrack) {
          try {
            extractedPath = await (this.deps.extractAudioTrack ?? extractAudioTrack)(targetAsset.path, selectedTrack);
          } catch (err: unknown) {
            throw new Error('Could not extract audio track ' + selectedTrack.trackIndex + ' (' + audioTrackStableId(selectedTrack) + ') from "' + targetAsset.filename + '": ' + (err instanceof Error ? err.message : String(err)));
          }
        }
        try {
          const { transcribeAudio } = await import('./transcribe');
          return await transcribeAudio(runtime, extractedPath ?? targetAsset.path, {
            model: cloudModel,
            language: typeof opts.language === 'string' ? opts.language : undefined,
            signal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
          });
        } catch (err: unknown) {
          throw err instanceof Error ? err : new Error(String(err));
        } finally {
          if (extractedPath) await fs.rm(extractedPath, { force: true }).catch(() => undefined);
        }
      }
    };

    const byAssetId = new Map<string, TranscriptionResult>();
    for (const targetAsset of assets) {
      if (byAssetId.has(targetAsset.id)) continue;
      byAssetId.set(targetAsset.id, await transcribeTarget(targetAsset));
    }
    // Write-through transcript cache (upstream TranscriptCache): persist
    // each asset's FULL source words under its file identity + this run's
    // provider/model/language, so a later Index read can serve the
    // document without re-transcribing. Never for a selected-stream
    // extraction: those words belong to that stream, not the asset file.
    // Best-effort: a cache failure must not fail a transcription that
    // already succeeded (upstream's store swallows errors too).
    if (!selectedTrack) {
      const cacheDir = resolveTranscriptCacheDir(this.deps.getTranscriptCacheDir);
      if (cacheDir) {
        const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
        const language = typeof opts.language === 'string' ? opts.language : undefined;
        await Promise.allSettled([...byAssetId].map(([assetId, result]) => {
          const asset = assetsById.get(assetId)!;
          return storeTranscriptCacheEntry(cacheDir, {
            assetPath: asset.path,
            provider: resolution.kind,
            model: resolvedModel,
            language,
            // Captured before the engine read this source; the store
            // skips when the file changed under the run.
            expectedIdentity: identityByAssetId.get(assetId) ?? null,
            words: result.words.map((w) => ({ word: w.word, startSec: w.startSec, endSec: w.endSec })),
          });
        }));
      }
    }
    return { byAssetId, provider: resolution.kind, model: resolvedModel };
  }

  /** The owning session's document epoch (0 when no session owns this controller). */
  private currentDocumentEpoch(): number {
    const session = sessionForController(this.editor);
    return session ? sessionDocumentEpochOf(session) : 0;
  }

  /**
   * Remember the transcript session for a timeline-scoped transcribe
   * (upstream `lastTranscriptSession = session` in `get_transcript`):
   * snapshot the scope's targets and store the word timings the receipt's
   * indices refer to. Returns the session words for that receipt.
   */
  private rememberTranscriptSession(args: {
    scopeTrackId: string;
    targets: readonly { clip: Clip; asset: MediaAsset }[];
    transcriptionsByAssetId: ReadonlyMap<string, TranscriptionResult>;
    provider: string;
    model?: string;
    language?: string;
    fps: number;
  }): SessionWord[] {
    const sourceWordsByAssetId = new Map<string, SourceWord[]>();
    for (const [assetId, result] of args.transcriptionsByAssetId) {
      sourceWordsByAssetId.set(assetId, result.words.map((w) => ({
        word: w.word, startSec: w.startSec, endSec: w.endSec,
      })));
    }
    const words = buildSessionWords(args.targets, sourceWordsByAssetId, args.fps);
    const sourcePathsByAssetId = new Map<string, string>();
    for (const target of args.targets) sourcePathsByAssetId.set(target.asset.id, target.asset.path);
    this.lastTranscriptSession = {
      documentEpoch: this.currentDocumentEpoch(),
      timelineId: this.editor.getActiveTimelineId(),
      fps: args.fps,
      provider: args.provider,
      model: args.model,
      language: args.language,
      scope: { kind: 'track', trackId: args.scopeTrackId },
      targets: args.targets.map((target) => snapshotTarget(target.clip, target.asset)),
      words,
      sourceWordsByAssetId,
      sourcePathsByAssetId,
    };
    return words;
  }

  /**
   * The Index browser's primary transcript document (upstream PR #504):
   * phrase rows grouped from the remembered session's words by the
   * shared transcript-document rules (upstream segmentRows adaptation).
   * Read-only and in-memory only. A missing session, a foreign document
   * epoch or timeline, or sources that drifted from the session
   * snapshot (a clip move/trim/delete, a remove_words cut, a relink)
   * return no rows with the reason named instead of serving phrases at
   * frames that no longer hold that speech.
   */
  async getTranscriptDocumentForIndex(): Promise<TranscriptDocumentResult> {
    const project = this.editor.getProject();
    const fps = project.settings.fps;
    const projectUpdatedAt = project.updatedAt;
    const session = this.lastTranscriptSession;
    if (!session) {
      // Cache-backed document (upstream cachedTimelineTranscript, #557):
      // with no live session in THIS executor, serve from the per-asset
      // transcript cache when it fully covers the automatic targets.
      // Keyed to asset files, not to a document or epoch, so it also
      // serves after a document switch; the live-session epoch rules
      // are unchanged. A live session (even a stale one) always wins
      // and keeps its named reason.
      const cached = await this.transcriptDocumentFromCache(fps, projectUpdatedAt);
      // A concurrent transcript-only run can install a live session while
      // the cache read waits on disk. That session is now authoritative,
      // so answer from it rather than serving the older cached document.
      if (this.lastTranscriptSession) return this.getTranscriptDocumentForIndex();
      if (cached) return cached;
      return { rows: [], fps, trackId: null, reason: 'no-session', timelineId: null, projectUpdatedAt };
    }
    const trackId = session.scope.kind === 'track' ? session.scope.trackId : null;
    const targets = (session.scope.kind === 'track'
      ? resolveTrackTranscriptionTargets(this.editor.getClips(), this.editor.getMedia(), session.scope.trackId)
      : resolveAutomaticTranscriptionTargets(this.editor.getClips(), this.editor.getMedia())
    ).map((target) => snapshotTarget(target.clip, target.asset));
    const stale = staleReasonForTranscriptSession(session, {
      documentEpoch: this.currentDocumentEpoch(),
      timelineId: this.editor.getActiveTimelineId(),
      fps,
      targets,
    });
    if (stale) {
      return { rows: [], fps, trackId, reason: stale, timelineId: session.timelineId, projectUpdatedAt };
    }
    if (this.transcriptDocumentCache?.session !== session) {
      this.transcriptDocumentCache = {
        session,
        rows: groupSessionWordsIntoPhrases(session.words, session.fps),
      };
    }
    const rows = this.transcriptDocumentCache.rows;
    return {
      rows,
      fps: session.fps,
      trackId,
      reason: rows.length === 0 ? 'empty' : null,
      timelineId: session.timelineId,
      projectUpdatedAt,
    };
  }

  /**
   * Cache-backed Index document (upstream `cachedTimelineTranscript`,
   * #504/#557): mirror upstream's provider-by-provider coverage scan
   * over the automatic targets — providers in upstream order (cloud
   * first), each requiring a cache entry matching the asset's CURRENT
   * file identity (path + size + mtime) for EVERY distinct target
   * asset; the first complete provider wins. Within a provider the
   * most recently stored variant (model/language) is the entry. The
   * dominant track is upstream's rule over the cached words mapped
   * through the CURRENT clips: most spoken words, strictly greater
   * than zero; ties go to the earliest track in timeline order
   * (upstream's dictionary max has no tie rule, so this port makes it
   * deterministic). Source words are re-mapped through current clip
   * geometry every read, so a remove_words cut or a clip move is
   * reflected here: upstream's cache is keyed to the source file and
   * cuts never mutate it. Returns null when no provider covers every
   * asset, so the caller answers the honest no-session.
   */
  private async transcriptDocumentFromCache(
    fps: number,
    projectUpdatedAt: string,
  ): Promise<TranscriptDocumentResult | null> {
    const dir = resolveTranscriptCacheDir(this.deps.getTranscriptCacheDir);
    if (!dir) return null;
    const targets = resolveAutomaticTranscriptionTargets(this.editor.getClips(), this.editor.getMedia());
    if (targets.length === 0) return null;
    const assetPathById = new Map<string, string>();
    for (const target of targets) assetPathById.set(target.asset.id, target.asset.path);
    const identityByAssetId = new Map<string, { size: number; mtimeMs: number }>();
    await Promise.all([...assetPathById].map(async ([assetId, assetPath]) => {
      const identity = await statAssetIdentity(assetPath);
      if (identity) identityByAssetId.set(assetId, identity);
    }));
    // Reads are limited to the current targets' shards, so a large
    // transcription history costs no more than a small one, and the
    // document load never blocks main on synchronous disk work.
    const entries = await readTranscriptCacheEntriesForAssets(dir, assetPathById.values());
    if (entries.length === 0) return null;
    const entriesByAssetPath = new Map<string, TranscriptCacheEntry[]>();
    for (const entry of entries) {
      const forAsset = entriesByAssetPath.get(entry.assetPath);
      if (forAsset) forAsset.push(entry);
      else entriesByAssetPath.set(entry.assetPath, [entry]);
    }
    const trackOrder = new Map(this.editor.getTracks().map((track, index) => [track.id, index]));
    const timelineId = this.editor.getActiveTimelineId();
    for (const provider of ['cloud', 'custom', 'local'] as const) {
      const sourceWordsByAssetId = new Map<string, SourceWord[]>();
      let complete = true;
      for (const [assetId, assetPath] of assetPathById) {
        const identity = identityByAssetId.get(assetId);
        if (!identity) { complete = false; break; }
        const candidates = (entriesByAssetPath.get(assetPath) ?? []).filter((entry: TranscriptCacheEntry) =>
          entry.provider === provider
          && entry.size === identity.size
          && entry.mtimeMs === identity.mtimeMs);
        if (candidates.length === 0) { complete = false; break; }
        candidates.sort((a, b) =>
          (b.storedAtMs - a.storedAtMs)
          || String(b.model ?? '').localeCompare(String(a.model ?? ''))
          || String(b.language ?? '').localeCompare(String(a.language ?? '')));
        sourceWordsByAssetId.set(assetId, candidates[0]!.words);
      }
      if (!complete) continue;
      const words = buildSessionWords(targets, sourceWordsByAssetId, fps);
      const wordsByTrack = new Map<string, number>();
      for (const word of words) {
        wordsByTrack.set(word.trackId, (wordsByTrack.get(word.trackId) ?? 0) + 1);
      }
      let winner: string | null = null;
      let winnerCount = 0;
      const ranked = [...wordsByTrack.entries()].sort((a, b) => {
        const orderA = trackOrder.get(a[0]) ?? Number.MAX_SAFE_INTEGER;
        const orderB = trackOrder.get(b[0]) ?? Number.MAX_SAFE_INTEGER;
        return (orderA - orderB) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
      });
      for (const [trackId, count] of ranked) {
        if (count > winnerCount) { winner = trackId; winnerCount = count; }
      }
      if (!winner) {
        return { rows: [], fps, trackId: null, reason: 'empty', timelineId, projectUpdatedAt };
      }
      const rows = groupSessionWordsIntoPhrases(words.filter((w) => w.trackId === winner), fps);
      return {
        rows,
        fps,
        trackId: winner,
        reason: rows.length === 0 ? 'empty' : null,
        timelineId,
        projectUpdatedAt,
      };
    }
    return null;
  }
  /**
   * The transcriptWords receipt rows for a remembered session. Upstream
   * caps a transcript response at 10000 words; the session keeps every
   * word, the receipt carries the first 10000 rows (matches removal still
   * reaches the rest).
   */
  private transcriptWordsReceipt(words: readonly SessionWord[]): Record<string, unknown> {
    return {
      transcriptWords: words.slice(0, 10000).map((w) => ({
        index: w.index, clipId: w.clipId, text: w.text, startFrame: w.startFrame, endFrame: w.endFrame,
      })),
      ...(words.length > 10000 ? {
        transcriptWordsNote: `First 10000 of ${words.length} words. Use matches removal for words beyond the cap.`,
      } : {}),
    };
  }

  /**
   * The fresh-transcript path upstream `remove_words` takes with no
   * remembered session (or, for matches, after a timeline switch): an
   * automatic-scope session is built against the CURRENT sources and
   * transcribed, used for this call only and not remembered.
   */
  private async freshAutomaticTranscriptWords(opts: { language?: string }): Promise<{ words: SessionWord[]; provider: string }> {
    const targets = resolveAutomaticTranscriptionTargets(this.editor.getClips(), this.editor.getMedia());
    if (targets.length === 0) {
      throw new Error('No transcribable speech on the timeline.');
    }
    const revisionAtStart = this.editor.getProject().updatedAt;
    const assets = [...new Map(targets.map((target) => [target.asset.id, target.asset])).values()];
    const run = await this.transcribeAssets(assets, { language: opts.language });
    if (this.editor.getProject().updatedAt !== revisionAtStart) {
      throw new Error('The timeline changed while transcribing for remove_words; nothing was removed. Try again.');
    }
    const sourceWordsByAssetId = new Map<string, SourceWord[]>();
    for (const [assetId, result] of run.byAssetId) {
      sourceWordsByAssetId.set(assetId, result.words.map((w) => ({
        word: w.word, startSec: w.startSec, endSec: w.endSec,
      })));
    }
    return {
      words: buildSessionWords(targets, sourceWordsByAssetId, this.editor.getProject().settings.fps),
      provider: run.provider,
    };
  }

  /**
   * Text-match recompute against current sources (upstream re-derives the
   * timeline transcript from the remembered scope every call): stored
   * per-asset words re-map through the current clips; an asset the session
   * never transcribed — a clip added or swapped onto the remembered track
   * since — is transcribed fresh with the remembered provider (upstream's
   * cache-miss case) and remembered.
   */
  private async recomputeSessionWords(
    session: TranscriptSession,
    opts: { language?: string },
  ): Promise<SessionWord[]> {
    const targets = session.scope.kind === 'track'
      ? resolveTrackTranscriptionTargets(this.editor.getClips(), this.editor.getMedia(), session.scope.trackId)
      : resolveAutomaticTranscriptionTargets(this.editor.getClips(), this.editor.getMedia());
    const sourceWordsByAssetId = new Map(session.sourceWordsByAssetId);
    // A cache hit requires the same source file: a relink can swap the file
    // behind an asset id without touching any clip, and the remembered
    // words belong to the old file.
    const missing = [...new Map(
      targets.filter((target) => {
        const storedPath = session.sourcePathsByAssetId.get(target.asset.id);
        return !sourceWordsByAssetId.has(target.asset.id)
          || (storedPath !== undefined && storedPath !== target.asset.path);
      }).map((target) => [target.asset.id, target.asset]),
    ).values()];
    if (missing.length > 0) {
      const revisionAtStart = this.editor.getProject().updatedAt;
      const effectiveLanguage = opts.language ?? session.language;
      const run = await this.transcribeAssets(missing, {
        language: effectiveLanguage,
        engine: session.provider,
        model: session.model,
      });
      if (this.editor.getProject().updatedAt !== revisionAtStart) {
        throw new Error('The timeline changed while transcribing for remove_words; nothing was removed. Try again.');
      }
      for (const [assetId, result] of run.byAssetId) {
        const sourceWords = result.words.map((w) => ({
          word: w.word, startSec: w.startSec, endSec: w.endSec,
        }));
        sourceWordsByAssetId.set(assetId, sourceWords);
        // Only session-language results become the session default; an
        // override-language transcription stays local to this call.
        if (effectiveLanguage === session.language) {
          session.sourceWordsByAssetId.set(assetId, sourceWords);
          const asset = missing.find((candidate) => candidate.id === assetId);
          if (asset) session.sourcePathsByAssetId.set(assetId, asset.path);
        }
      }
    }
    return buildSessionWords(targets, sourceWordsByAssetId, this.editor.getProject().settings.fps);
  }

  /**
   * `remove_words` (upstream PR #429 session semantics):
   *
   * - Index-based (`words`): with a remembered session on this timeline,
   *   the current sources must still match its snapshot (timeline, fps,
   *   per-clip start/duration/trim/speed) or the call refuses; a session
   *   from another timeline refuses likewise. With no session, a fresh
   *   automatic transcript is built for this call (upstream's path).
   * - Text-match (`matches`): never gated by the snapshot — words are
   *   recomputed against the current sources in the remembered scope (or
   *   automatic after a timeline switch / with no session).
   *
   * Selected words become `WordCutPlanner` ranges per clip; ranges on more
   * than one track refuse unless the involved clips are one linked unit.
   * Only the primary (lowest-index) track's ranges are rippled; the ripple
   * engine cuts linked partners across the same span. One undoable edit.
   */
  private async removeWords(args: {
    words?: Array<number | [number, number]>;
    matches?: string[];
    cutAggressiveness?: CutAggressiveness;
    language?: string;
  }): Promise<ToolResult> {
    const refuse = (error: string): ToolResult => ({ success: false, error });
    const hasWords = args.words !== undefined;
    const hasMatches = args.matches !== undefined;
    if (hasWords && hasMatches) {
      return refuse('remove_words: pass either words or matches, not both.');
    }
    if (!hasWords && !hasMatches) {
      return refuse('Missing \'words\' or \'matches\'. Pass word indices from a timeline transcribe_audio receipt (transcriptWords), e.g. [5, [12, 18]], or exact words like ["um", "uh"].');
    }
    if ((hasWords && args.words!.length === 0) || (hasMatches && args.matches!.length === 0)) {
      return refuse('remove_words: words or matches must not be empty.');
    }
    let matchesSet: Set<string> | null = null;
    if (hasMatches) {
      try {
        matchesSet = parseWordMatches(args.matches!);
      } catch (err: unknown) {
        return refuse(err instanceof Error ? err.message : String(err));
      }
    }
    const aggressiveness: CutAggressiveness = args.cutAggressiveness ?? 'balanced';
    const fps = this.editor.getProject().settings.fps;
    const timelineId = this.editor.getActiveTimelineId();
    const remembered = this.lastTranscriptSession;

    let words: SessionWord[];
    let provider: string;
    // A session remembered before a main-initiated document switch belongs
    // to the previous document — whichever executor performed the switch
    // (the editor-sync executor clears only its own copy; the cached HTTP
    // executor's copy is caught here by the epoch it recorded).
    const rememberedFromPreviousDocument = remembered !== null
      && remembered.documentEpoch !== this.currentDocumentEpoch();
    const epochAtStart = this.currentDocumentEpoch();
    try {
      if (hasWords) {
        if (remembered && !rememberedFromPreviousDocument && remembered.timelineId === timelineId) {
          const currentTargets = remembered.scope.kind === 'track'
            ? resolveTrackTranscriptionTargets(this.editor.getClips(), this.editor.getMedia(), remembered.scope.trackId)
            : resolveAutomaticTranscriptionTargets(this.editor.getClips(), this.editor.getMedia());
          const current = {
            timelineId,
            fps,
            targets: currentTargets.map((target) => snapshotTarget(target.clip, target.asset)),
          };
          if (!hasSameWordMapping(remembered, current)) {
            return refuse('The timeline sources from the previous transcribe have changed. Run transcribe_audio with timelineTrackIndex again (transcriptOnly: true) before remove_words.');
          }
          words = remembered.words;
          provider = remembered.provider;
        } else if (remembered) {
          return refuse(rememberedFromPreviousDocument
            ? 'The previous transcribe belongs to a different document. Run transcribe_audio with timelineTrackIndex again (transcriptOnly: true) before remove_words.'
            : 'The previous transcribe belongs to a different timeline. Run transcribe_audio with timelineTrackIndex again (transcriptOnly: true) before remove_words.');
        } else {
          const fresh = await this.freshAutomaticTranscriptWords({ language: args.language });
          words = fresh.words;
          provider = fresh.provider;
        }
      } else if (remembered && !rememberedFromPreviousDocument && remembered.timelineId === timelineId) {
        words = await this.recomputeSessionWords(remembered, { language: args.language });
        provider = remembered.provider;
      } else {
        const fresh = await this.freshAutomaticTranscriptWords({ language: args.language });
        words = fresh.words;
        provider = fresh.provider;
      }
    } catch (err: unknown) {
      return refuse(err instanceof Error ? err.message : String(err));
    }
    // A document switch DURING an awaited transcription (another executor
    // opening a project while this call waits) also stales the words:
    // updatedAt equality cannot be trusted across two files, the epoch can.
    if (this.currentDocumentEpoch() !== epochAtStart) {
      return refuse('The document changed while remove_words was transcribing; nothing was removed. Run transcribe_audio with timelineTrackIndex again (transcriptOnly: true) before remove_words.');
    }
    if (words.length === 0) {
      return refuse('No transcribable speech on the timeline.');
    }

    let selected: Set<number>;
    const ignored: number[] = [];
    const maxIndex = words.length - 1;
    if (hasWords) {
      selected = new Set<number>();
      let spans: Array<[number, number]>;
      try {
        spans = parseWordSpans(args.words!);
      } catch (err: unknown) {
        return refuse(err instanceof Error ? err.message : String(err));
      }
      // Clamp to the valid transcript range so an out-of-range span can't
      // iterate billions of times (upstream), then merge the clamped
      // intervals before expanding: 10000 copies of [0, 9999] must not do
      // 100M Set adds. Ignored reporting stays based on the original spans.
      const clamped: Array<[number, number]> = [];
      for (const [a, b] of spans) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        if (hi < 0 || lo > maxIndex) { ignored.push(lo); continue; }
        if (lo < 0) ignored.push(lo);
        if (hi > maxIndex) ignored.push(hi);
        clamped.push([Math.max(0, lo), Math.min(maxIndex, hi)]);
      }
      clamped.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      const mergedSpans: Array<[number, number]> = [];
      for (const [lo, hi] of clamped) {
        const last = mergedSpans.at(-1);
        if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
        else mergedSpans.push([lo, hi]);
      }
      for (const [lo, hi] of mergedSpans) {
        for (let idx = lo; idx <= hi; idx += 1) selected.add(idx);
      }
      if (selected.size === 0) {
        return refuse(`None of the requested word indices are in range 0...${maxIndex}. Re-run transcribe_audio with timelineTrackIndex.`);
      }
    } else {
      selected = new Set<number>();
      for (const word of words) {
        if (matchesSet!.has(normalizedWordMatch(word.text))) selected.add(word.index);
      }
      if (selected.size === 0) {
        return refuse(`No transcript words matched: ${[...matchesSet!].sort().join(', ')}. Re-run transcribe_audio with timelineTrackIndex or pass exact word indices.`);
      }
    }

    // Per-clip groups (consecutive runs, upstream's grouping), planned with
    // the WordCutPlanner gap rule on CURRENT clip windows.
    const clipsById = new Map(this.editor.getClips().map((clip) => [clip.id, clip]));
    const tracks = this.editor.getTracks();
    const keepGapFrames = msToFrames(CUT_AGGRESSIVENESS_KEPT_GAP_MS[aggressiveness], fps);
    const rangesByTrackIndex = new Map<number, RippleRange[]>();
    const involvedClipIds: string[] = [];
    const removedTexts: string[] = [];
    // Group explicitly by clip (first-appearance order), so the planner
    // never depends on one clip's words being contiguous in the list.
    const groupsByClip = new Map<string, SessionWord[]>();
    for (const word of words) {
      const list = groupsByClip.get(word.clipId);
      if (list) list.push(word);
      else groupsByClip.set(word.clipId, [word]);
    }
    for (const groupWords of groupsByClip.values()) {
      const clip = clipsById.get(groupWords[0]!.clipId);
      if (!clip) continue;
      const sorted = [...groupWords].sort((a, b) => (a.startFrame - b.startFrame) || (a.endFrame - b.endFrame));
      const ranges = wordCutRanges(
        sorted.map((w) => ({ startFrame: w.startFrame, endFrame: w.endFrame, selected: selected.has(w.index) })),
        clip.startFrame,
        clip.startFrame + clip.durationFrames,
        keepGapFrames,
      );
      if (ranges.length === 0) continue;
      involvedClipIds.push(clip.id);
      for (const w of sorted) {
        if (selected.has(w.index) && w.endFrame > w.startFrame) removedTexts.push(w.text);
      }
      const trackIndex = tracks.findIndex((track) => track.id === clip.trackId);
      if (trackIndex < 0) {
        return refuse('The selected words belong to a clip whose track no longer exists. Re-run transcribe_audio with timelineTrackIndex (transcriptOnly: true).');
      }
      rangesByTrackIndex.set(trackIndex, [...(rangesByTrackIndex.get(trackIndex) ?? []), ...ranges]);
    }
    if (rangesByTrackIndex.size === 0) {
      return refuse('The selected words resolved to no removable frames. Re-run transcribe_audio with timelineTrackIndex.');
    }

    if (rangesByTrackIndex.size > 1) {
      const groupIds = involvedClipIds.map((clipId) => clipsById.get(clipId)?.linkGroupId);
      const oneLinkedUnit = groupIds.every((g) => g !== undefined) && new Set(groupIds).size === 1;
      if (!oneLinkedUnit) {
        const trackList = [...rangesByTrackIndex.keys()].sort((a, b) => a - b).join(', ');
        return refuse(`Selected words span multiple unlinked tracks (${trackList}). Remove words one track at a time — linked video/audio is cut automatically. If these tracks are the same source (e.g. camera + mic), link them into one unit first.`);
      }
    }

    // Cut on the primary track only; the ripple engine cuts linked
    // partners (and shifts sync-locked tracks) across the same span. That
    // is only sound when every other involved track's ranges lie inside
    // the submitted primary ranges — a linked unit whose parts sit at
    // different timeline positions would keep its non-primary words while
    // the receipt counted them removed, so refuse that plan up front.
    const primaryTrackIndex = Math.min(...rangesByTrackIndex.keys());
    const primaryTrack = tracks[primaryTrackIndex]!;
    const primaryRanges = mergeRippleRanges(rangesByTrackIndex.get(primaryTrackIndex)!);
    if (rangesByTrackIndex.size > 1) {
      let uncovered = false;
      for (const [trackIndex, ranges] of rangesByTrackIndex) {
        if (trackIndex === primaryTrackIndex) continue;
        for (const range of ranges) {
          if (!primaryRanges.some((p) => range.start >= p.start && range.end <= p.end)) uncovered = true;
        }
      }
      if (uncovered) {
        return refuse('Selected words span a linked unit whose clips do not share the same timeline span. Remove words on each track in its own call instead.');
      }
    }
    const report = this.editor.rippleDeleteRanges(primaryTrack.id, primaryRanges);
    if (!report) {
      const reason = this.editor.getLastRippleRefusal()?.message;
      return refuse(reason ? `Ripple delete refused: ${reason}` : 'Ripple delete refused.');
    }
    const preview = removedTexts.slice(0, 24).join(' ');
    return {
      success: true,
      data: {
        removedWords: removedTexts.length,
        removedFrames: report.removedFrames,
        cutAggressiveness: aggressiveness,
        transcriptionSource: provider,
        trackId: primaryTrack.id,
        involvedClipIds,
        ...(removedTexts.length > 0 ? { removedText: removedTexts.length > 24 ? preview + '…' : preview } : {}),
        ...(ignored.length > 0 ? { indicesIgnored: [...new Set(ignored)].sort((a, b) => a - b) } : {}),
        shiftedMarkers: report.shiftedMarkers,
        removedMarkerIds: report.removedMarkerIds,
        notes: ['Word indices shifted — re-run transcribe_audio with timelineTrackIndex (transcriptOnly: true) for a fresh transcript before another remove_words.'],
      },
    };
  }

  private async removeSilenceScoped(clipIds: string[], config: SilenceConfig): Promise<ToolResult> {
    let resolution: SilenceScopeResolution;
    try {
      resolution = resolveSilenceScope(this.editor.getClips(), clipIds);
    } catch (err: unknown) {
      return { success: false, error: `remove_silence: ${err instanceof Error ? err.message : String(err)}` };
    }
    return this.removeSilenceViaRipple(resolution.scopes, config, 'in the selected clips', clipIds);
  }

  /** Whole-timeline removal: every audio track swept in track order (upstream's no-argument form). */
  private async removeSilenceTimeline(config: SilenceConfig): Promise<ToolResult> {
    const resolution = resolveSilenceScope(this.editor.getClips());
    return this.removeSilenceViaRipple(resolution.scopes, config, 'on the timeline');
  }

  private async removeSilenceViaRipple(
    scopes: SilenceTrackScope[],
    config: SilenceConfig,
    scopeLabel: string,
    clipIds?: string[],
  ): Promise<ToolResult> {
    const fps = this.editor.getProject().settings.fps;
    const initialClipsById = new Map(this.editor.getClips().map((clip) => [clip.id, clip]));
    const mediaById = new Map(this.editor.getMedia().map((asset) => [asset.id, asset]));

    // Analyze every source before the first ripple. A missing asset or detector
    // failure must not leave earlier tracks edited while the call reports
    // failure. Keep the cache outside the scope loop so a source shared by
    // multiple tracks is read once for the whole operation.
    const detectedByPath = new Map<string, SilentRange[]>();
    const sourceRangesByClip = new Map<string, SilentRange[]>();
    for (const scope of scopes) {
      for (const clipId of scope.clipIds) {
        const clip = initialClipsById.get(clipId);
        if (!clip) {
          return { success: false, error: `Source media for clip ${clipId} not found.` };
        }
        const asset = mediaById.get(clip.assetId);
        if (!asset) {
          return { success: false, error: `Source media for clip ${clipId} not found.` };
        }
        if (!detectedByPath.has(asset.path)) {
          try {
            detectedByPath.set(asset.path, await detectSilenceForFile(asset.path, config));
          } catch (err: unknown) {
            return { success: false, error: `Silence detection failed: ${err instanceof Error ? err.message : String(err)}` };
          }
        }
        sourceRangesByClip.set(clipId, detectedByPath.get(asset.path)!);
      }
    }

    let sections = 0;
    let removedFrames = 0;
    let editedAnyTrack = false;
    const notes: string[] = [];
    const omitted: OmittedSilenceRange[] = [];

    for (const scope of scopes) {
      // A preceding ripple may have shifted this track (or a sync-locked
      // follower) left. Re-read the clip positions for every pass and map the
      // cached source ranges onto the current clip window; never reuse the
      // pre-ripple timeline snapshot.
      const currentClipsById = new Map(this.editor.getClips().map((clip) => [clip.id, clip]));
      const detection: RippleRange[] = [];
      for (const clipId of scope.clipIds) {
        const clip = currentClipsById.get(clipId);
        if (!clip) continue;
        // Spans that meet no part of the clip are kept for the receipt rather
        // than dropped: the detector reports the whole asset, the clip shows a
        // trimmed part of it, and "no dead air" over found silence is false.
        const mapping = mapSilenceRangesToTimeline(
          clip,
          fps,
          sourceRangesByClip.get(clipId) ?? [],
        );
        detection.push(...mapping.ranges);
        omitted.push(...mapping.omitted);
      }

      const merged = mergeRippleRanges(detection);
      if (merged.length === 0) continue;

      const tracksById = new Map(
        this.editor.getProject().timeline.tracks.map((track) => [track.id, track]),
      );
      const track = tracksById.get(scope.trackId);
      if (!track || track.locked) {
        if (editedAnyTrack) {
          notes.push('A later track refused: its anchor is locked. Earlier tracks were already edited.');
          break;
        }
        return { success: false, error: 'remove_silence refused: the anchor track is locked.' };
      }

      const report = this.editor.rippleDeleteRanges(scope.trackId, merged);
      if (!report) {
        // The anchor was pre-checked; null here means the engine refused or
        // nothing changed. A locked sync-locked track elsewhere blocks the
        // shift for every pass, which must surface rather than skip quietly.
        // The recorded refusal is read first: a locked LINKED track that
        // opted out of sync lock still blocks the ripple (the engine expands
        // linked partners into the cut), but the sync-lock inference below
        // cannot see it — without the recorded code this refusal used to be
        // skipped and the sweep reported "No dead air" over found silence.
        const refusal = this.editor.getLastRippleRefusal();
        const shiftsLockedTrack = refusal?.code === 'track-locked'
          || [...tracksById.values()].some(
            (candidate) => candidate.locked && candidate.syncLocked !== false && candidate.id !== scope.trackId,
          );
        if (!shiftsLockedTrack) continue;
        const reason = refusal?.message.replace(/\.$/, '')
          ?? 'the ripple shifts a locked track';
        if (editedAnyTrack) {
          notes.push(`A later track refused: ${reason}. Earlier tracks were already edited.`);
          break;
        }
        return { success: false, error: `remove_silence refused: ${reason}.` };
      }
      sections += merged.length;
      removedFrames += report.removedFrames;
      editedAnyTrack = true;
    }

    // Named before the "no dead air" branch, because silence that was found and
    // then left in place is not the same fact as audio with no quiet sections.
    const omittedCounts = omissionCounts(omitted);
    if (omittedCounts) notes.push(omissionNote(sections > 0, omittedCounts));

    if (sections === 0 && notes.length === 0) {
      return {
        success: true,
        data: {
          removed: 0,
          ranges: 0,
          sectionsRemoved: 0,
          removedFrames: 0,
          minimumPauseSeconds: config.minSilenceSec,
          speechPaddingSeconds: config.edgePaddingSec,
          ...(clipIds ? { clipIds } : {}),
          message: `No dead air ${scopeLabel}. Speech analysis may still be running, or the audio has no quiet non-speech sections.`,
        },
      };
    }

    return {
      success: true,
      data: {
        removed: sections,
        ranges: sections,
        sectionsRemoved: sections,
        removedFrames,
        minimumPauseSeconds: config.minSilenceSec,
        speechPaddingSeconds: config.edgePaddingSec,
        ...(clipIds ? { clipIds } : {}),
        ...(notes.length > 0 ? { notes } : {}),
      },
    };
  }
}



