/**
 * Pure timecode alignment planner (public GPL upstream #269/#354).
 *
 * Like upstream, align the first visible source instant of each unit via
 * source clock + project-frame trim, scale by the reference's constant
 * speed, preserve linked offsets, and shift the whole group if any member
 * would land before frame zero.
 *
 * This first mode is intentionally stricter than upstream's partial-success
 * batch: any ambiguous source, invalid position, lock or collision refuses
 * the entire request. It does not read files, change a controller, or add
 * history. A caller must use independently verified clocks and durations, revalidate
 * its async snapshot, and commit a changed plan as ONE scoped undo step.
 */
import type { Clip, MediaAsset, Project, Timeline, Track } from '../types/project';
import { MAX_FRAME } from '../utils/safe-number';
import { sourceClockAlignedStart, sourceClockSeconds, type SourceClock, type SourceClockRate } from '../media/source-clock';

/** Exact seconds are ticks * timeBase.numerator / timeBase.denominator. */
export interface TimecodeSyncSourceDuration {
  ticks: number;
  timeBase: SourceClockRate;
}

/**
 * Internal probe evidence, not persisted display metadata. A separate linked
 * media partner may supply verified duration without its own clock: only the
 * unambiguous clock carrier determines the unit's alignment.
 */
export interface TimecodeSyncSource {
  clock?: SourceClock;
  duration: TimecodeSyncSourceDuration;
  /** Required for a carrier; declared single timecode sample covers all editable A/V. */
  timecodeDuration?: TimecodeSyncSourceDuration;
  videoDuration?: TimecodeSyncSourceDuration;
  audioDuration?: TimecodeSyncSourceDuration;
}

export interface TimecodeSyncRequest {
  /** Explicit: null = main timeline, otherwise the named nested scope. */
  scopeTimelineId: string | null;
  referenceClipId: string;
  targetClipIds: readonly string[];
}

export interface TimecodeSyncMove {
  clipId: string;
  fromFrame: number;
  toFrame: number;
}

export interface TimecodeSyncTarget {
  /** First requested member of this deduplicated linked unit. */
  requestedClipId: string;
  carrierClipId: string;
  rawStartFrame: number;
  finalStartFrame: number;
  offsetFrames: number;
}

export interface TimecodeSyncPlan {
  ok: true;
  scopeTimelineId: string | null;
  referenceCarrierId: string;
  /** Group shift includes the reference and every linked partner. */
  shiftedFrames: number;
  targets: TimecodeSyncTarget[];
  moves: TimecodeSyncMove[];
  /** Exact original clips array for no-op plans; changed plans copy only moved clips. */
  clips: Clip[];
  changed: boolean;
}

export type TimecodeSyncRefusalCode =
  'invalid-scope' | 'invalid-project' | 'no-targets' | 'clip-not-found' |
  'linked-reference' | 'ambiguous-clock' | 'missing-clock' | 'unverified-source' | 'invalid-source' |
  'speed-mismatch' | 'invalid-placement' | 'track-locked' | 'collision';

export interface TimecodeSyncRefusal {
  ok: false;
  code: TimecodeSyncRefusalCode;
  message: string;
  clipIds: string[];
}

function refuse(code: TimecodeSyncRefusalCode, message: string, clipIds: string[] = []): TimecodeSyncRefusal {
  return { ok: false, code, message, clipIds };
}

function frame(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_FRAME;
}

function validSpan(clip: Clip): boolean {
  return frame(clip.startFrame) && frame(clip.durationFrames) && clip.durationFrames > 0
    && clip.startFrame + clip.durationFrames <= MAX_FRAME;
}

/** Distinct namespaces: a group id may equal an unrelated clip id. */
function unitKey(clip: Clip): string {
  return clip.linkGroupId ? 'group:' + clip.linkGroupId : 'clip:' + clip.id;
}

/** Only use an actual, supported saved constant speed; no invalid-value fallback. */
function clipSpeed(clip: Clip): number | null {
  const speed = clip.speed === undefined ? 1 : clip.speed;
  return Number.isFinite(speed) && speed >= 0.25 && speed <= 4 ? speed : null;
}

interface Carrier {
  clip: Clip;
  clock: SourceClock;
  speed: number;
}

function resolveCarrier(
  members: Clip[],
  assets: ReadonlyMap<string, MediaAsset>,
  sources: ReadonlyMap<string, TimecodeSyncSource>,
): Carrier | TimecodeSyncRefusal {
  // Like upstream, prefer the visual clock bearer of a linked A/V unit. A
  // manually linked unit with multiple visuals is ambiguous in this first mode.
  const visuals = members.filter(clip => clip.type === 'video');
  if (visuals.length > 1) {
    return refuse('ambiguous-clock', 'A linked unit has multiple video clock carriers.', visuals.map(clip => clip.id));
  }
  const audio = members.filter(clip => clip.type === 'audio' && sources.get(clip.assetId)?.clock !== undefined);
  const candidates = visuals.length === 1 ? visuals : audio;
  if (candidates.length > 1) {
    return refuse('ambiguous-clock', 'A linked unit has multiple possible audio clock carriers.', candidates.map(clip => clip.id));
  }
  const clip = candidates[0];
  if (!clip) return refuse('missing-clock', 'A linked unit has no verified source clock.', members.map(member => member.id));
  const asset = assets.get(clip.assetId);
  const evidence = sources.get(clip.assetId);
  const clock = evidence?.clock;
  const speed = clipSpeed(clip);
  if (!asset || speed === null) return refuse('invalid-source', 'The clock carrier has invalid source settings.', [clip.id]);
  if (!clock || sourceClockSeconds(clock) === null) {
    return refuse('missing-clock', 'The clock carrier has no verified source clock.', [clip.id]);
  }
  if (!validDuration(evidence?.timecodeDuration) || !validDuration(evidence?.duration)) {
    return refuse('unverified-source', 'The clock carrier has no verified continuous timecode span.', [clip.id]);
  }
  if (!coversDuration(evidence.timecodeDuration, evidence.duration)) {
    return refuse('invalid-source', 'The verified timecode span does not cover the editable media.', [clip.id]);
  }
  return { clip, clock, speed };
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validDuration(value: TimecodeSyncSourceDuration | undefined): value is TimecodeSyncSourceDuration {
  return !!value && positiveInteger(value.ticks) && !!value.timeBase
    && positiveInteger(value.timeBase.numerator) && positiveInteger(value.timeBase.denominator);
}

/** Compare exact durations without floating-point or frame-rate rounding. */
function coversDuration(outer: TimecodeSyncSourceDuration, inner: TimecodeSyncSourceDuration): boolean {
  return BigInt(outer.ticks) * BigInt(outer.timeBase.numerator) * BigInt(inner.timeBase.denominator)
    >= BigInt(inner.ticks) * BigInt(inner.timeBase.numerator) * BigInt(outer.timeBase.denominator);
}

/** Match source-clock arithmetic's exact interpretation of project decimals. */
function decimalRatio(value: number): [bigint, bigint] {
  const [mantissa, exponent = '0'] = value.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const scale = fraction.length - Number(exponent);
  return scale >= 0 ? [digits, 10n ** BigInt(scale)] : [digits * 10n ** BigInt(-scale), 1n];
}

function sourceWindowFits(
  clip: Clip,
  speed: number,
  asset: MediaAsset,
  evidence: TimecodeSyncSource,
  fpsNum: bigint,
  fpsDen: bigint,
): boolean {
  const span = clip.type === 'video' ? evidence.videoDuration : evidence.audioDuration;
  if (!validDuration(span) || !validDuration(evidence.duration)) return false;
  const spanNum = BigInt(span.ticks) * BigInt(span.timeBase.numerator);
  const spanDen = BigInt(span.timeBase.denominator);
  if (!coversDuration(evidence.duration, span)) return false;

  // Project frames of actual verified media, not rounded import metadata.
  const availableNum = spanNum * fpsNum;
  const availableDen = spanDen * fpsDen;
  const [speedNum, speedDen] = decimalRatio(speed);
  const lastVisibleNum = BigInt(clip.inPoint) * speedDen + BigInt(clip.durationFrames - 1) * speedNum;

  // Both the final visible seek and the quantized exclusive source trim must
  // fit the actual per-kind duration. A fractional final project frame is
  // permitted (the importer's rounded end can be up to one frame past it).
  return lastVisibleNum < BigInt(asset.duration) * speedDen
    && lastVisibleNum * availableDen < availableNum * speedDen
    && BigInt(clip.outPoint - 1) * availableDen < availableNum;
}

function validateMembers(
  members: Clip[],
  tracks: ReadonlyMap<string, Track>,
  assets: ReadonlyMap<string, MediaAsset>,
  sources: ReadonlyMap<string, TimecodeSyncSource>,
  fpsNum: bigint,
  fpsDen: bigint,
): TimecodeSyncRefusal | null {
  for (const clip of members) {
    const track = tracks.get(clip.trackId);
    if (!validSpan(clip) || !track
        || (clip.type === 'audio' ? track.type !== 'audio' : track.type !== 'video')) {
      return refuse('invalid-project', 'A linked member has invalid timeline timing or track.', [clip.id]);
    }
    if (clip.type !== 'video' && clip.type !== 'audio') continue;
    const asset = assets.get(clip.assetId);
    const speed = clipSpeed(clip);
    if (!asset || (clip.type === 'video' ? asset.type !== 'video' : asset.type !== 'video' && asset.type !== 'audio')
        || speed === null || !frame(asset.duration) || asset.duration === 0
        || !frame(clip.inPoint) || !frame(clip.outPoint) || clip.inPoint >= clip.outPoint
        || clip.outPoint > asset.duration) {
      return refuse('invalid-source', 'A linked media member has an unusable source window or speed.', [clip.id]);
    }
    const evidence = sources.get(clip.assetId);
    if (!evidence) return refuse('unverified-source', 'A linked media member has no verified source duration.', [clip.id]);
    if (!sourceWindowFits(clip, speed, asset, evidence, fpsNum, fpsDen)) {
      return refuse('invalid-source', 'A linked media member exceeds its verified source duration.', [clip.id]);
    }
  }
  return null;
}

interface Span {
  clipId: string;
  start: number;
  end: number;
  delta: number;
}

/**
 * Find a new same-track overlap. Existing overlaps remain unchanged when
 * both clips have the same delta (including stationary clips). In a sorted
 * sweep only the two farthest ends with DISTINCT deltas are needed to find
 * a conflicting earlier interval; touching half-open edges are allowed.
 */
function newOverlap(spans: Span[]): [Span, Span] | null {
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  let farthest: Span | undefined;
  let second: Span | undefined;
  for (const current of spans) {
    const other = farthest?.delta === current.delta ? second : farthest;
    if (other && other.end > current.start) return [other, current];
    if (!farthest || current.end > farthest.end) {
      if (farthest && farthest.delta !== current.delta) second = farthest;
      farthest = current;
    } else if (current.delta !== farthest.delta && (!second || current.end > second.end)) {
      second = current;
    }
  }
  return null;
}

/**
 * Scope-explicit, immutable planner. Evidence is keyed by resolved media
 * asset id, never a display/FCPXML tag or arbitrary path supplied by a caller.
 */
export function planTimecodeSync(
  project: Project,
  request: TimecodeSyncRequest,
  sourceEvidence: ReadonlyMap<string, TimecodeSyncSource>,
): TimecodeSyncPlan | TimecodeSyncRefusal {
  const scope = request.scopeTimelineId;
  let timeline: Timeline | undefined;
  if (scope === null) timeline = project.timeline;
  else if (typeof scope === 'string' && scope.length > 0 && Object.hasOwn(project.timelines ?? {}, scope)) {
    timeline = project.timelines?.[scope];
  }
  if (!timeline) return refuse('invalid-scope', 'The requested timeline no longer exists.');
  const fps = project.settings.fps;
  if (!Number.isFinite(fps) || fps <= 0) return refuse('invalid-project', 'Project frame rate is unusable.');
  const [fpsNum, fpsDen] = decimalRatio(fps);

  const tracks = new Map<string, Track>();
  for (const track of timeline.tracks) {
    if (typeof track.id !== 'string' || !track.id || tracks.has(track.id)) return refuse('invalid-project', 'Timeline track ids are ambiguous.');
    tracks.set(track.id, track);
  }
  const assets = new Map<string, MediaAsset>();
  for (const asset of project.media) {
    if (typeof asset.id !== 'string' || !asset.id || assets.has(asset.id)) return refuse('invalid-project', 'Media asset ids are ambiguous.');
    assets.set(asset.id, asset);
  }
  const byId = new Map<string, Clip>();
  const units = new Map<string, Clip[]>();
  for (const clip of timeline.clips) {
    if (typeof clip.id !== 'string' || !clip.id || byId.has(clip.id) || (clip.linkGroupId !== undefined && typeof clip.linkGroupId !== 'string')) {
      return refuse('invalid-project', 'Timeline clip ids or links are ambiguous.', [clip.id]);
    }
    byId.set(clip.id, clip);
    const key = unitKey(clip);
    const unit = units.get(key);
    if (unit) unit.push(clip); else units.set(key, [clip]);
  }

  if (typeof request.referenceClipId !== 'string' || !request.referenceClipId) {
    return refuse('clip-not-found', 'Provide a reference clip id.');
  }
  const ref = byId.get(request.referenceClipId);
  if (!ref) return refuse('clip-not-found', 'The reference clip no longer exists in this timeline.', [request.referenceClipId]);
  if (!Array.isArray(request.targetClipIds) || request.targetClipIds.length === 0) {
    return refuse('no-targets', 'Provide at least one target clip.');
  }
  const refKey = unitKey(ref);
  const refMembers = units.get(refKey)!;
  const reference = resolveCarrier(refMembers, assets, sourceEvidence);
  if ('ok' in reference) return reference;
  const invalidRef = validateMembers(refMembers, tracks, assets, sourceEvidence, fpsNum, fpsDen);
  if (invalidRef) return invalidRef;

  // Use signed integer positions throughout the raw plan, including linked
  // deltas: a raw clock offset can lie outside the editor's frame range.
  const rawPositions = new Map<string, bigint>();
  for (const member of refMembers) rawPositions.set(member.id, BigInt(member.startFrame));
  const seenUnits = new Set<string>([refKey]);
  const targets: TimecodeSyncTarget[] = [];

  for (const requestedId of request.targetClipIds) {
    if (typeof requestedId !== 'string' || !requestedId) {
      return refuse('clip-not-found', 'Provide valid target clip ids.');
    }
    const clip = byId.get(requestedId);
    if (!clip) return refuse('clip-not-found', 'A target clip no longer exists in this timeline.', [requestedId]);
    const key = unitKey(clip);
    if (key === refKey) {
      return refuse('linked-reference', 'A target is linked to the reference; they already move together.', [requestedId, ref.id]);
    }
    if (seenUnits.has(key)) continue;
    seenUnits.add(key);
    const members = units.get(key)!;
    const target = resolveCarrier(members, assets, sourceEvidence);
    if ('ok' in target) return target;
    const invalid = validateMembers(members, tracks, assets, sourceEvidence, fpsNum, fpsDen);
    if (invalid) return invalid;
    // This first mode aligns constant-speed source clocks for the overlap,
    // not just the first frame of clips that immediately drift apart.
    if (target.speed !== reference.speed) {
      return refuse('speed-mismatch', 'Clock carriers must have the same constant playback speed.',
        [reference.clip.id, target.clip.id]);
    }
    const raw = sourceClockAlignedStart({
      referenceClock: reference.clock, targetClock: target.clock,
      referenceStartFrame: reference.clip.startFrame, referenceInPoint: reference.clip.inPoint,
      targetInPoint: target.clip.inPoint, referenceSpeed: reference.speed, projectFps: fps,
    });
    if (raw === null) return refuse('invalid-placement', 'The clock offset cannot be represented.', [target.clip.id]);
    const delta = BigInt(raw) - BigInt(target.clip.startFrame);
    for (const member of members) rawPositions.set(member.id, BigInt(member.startFrame) + delta);
    targets.push({
      requestedClipId: requestedId, carrierClipId: target.clip.id, rawStartFrame: raw,
      finalStartFrame: 0, offsetFrames: 0,
    });
  }

  let minimum = 0n;
  for (const raw of rawPositions.values()) if (raw < minimum) minimum = raw;
  const shift = -minimum;
  const max = BigInt(MAX_FRAME);
  const moves: TimecodeSyncMove[] = [];
  const finalPositions = new Map<string, number>();
  const changedTracks = new Set<string>();
  for (const [id, raw] of rawPositions) {
    const clip = byId.get(id)!;
    const start = raw + shift;
    if (start < 0n || start + BigInt(clip.durationFrames) > max) {
      return refuse('invalid-placement', 'The synchronized group would exceed the timeline frame range.', [id]);
    }
    const toFrame = Number(start);
    finalPositions.set(id, toFrame);
    if (toFrame === clip.startFrame) continue;
    if (tracks.get(clip.trackId)!.locked) {
      return refuse('track-locked', 'A clip that must move is on a locked track.', [id]);
    }
    changedTracks.add(clip.trackId);
    moves.push({ clipId: id, fromFrame: clip.startFrame, toFrame });
  }
  for (const placement of targets) {
    placement.finalStartFrame = finalPositions.get(placement.carrierClipId)!;
    placement.offsetFrames = placement.finalStartFrame - byId.get(placement.carrierClipId)!.startFrame;
  }

  // Validate the entire final placement against stationary and moving clips.
  // No overwrite/ripple, no partial commit, no per-clip negative clamping.
  const spansByTrack = new Map<string, Span[]>();
  for (const clip of timeline.clips) {
    if (!changedTracks.has(clip.trackId)) continue;
    if (!validSpan(clip)) return refuse('invalid-project', 'An affected track has invalid clip timing.', [clip.id]);
    const start = finalPositions.get(clip.id) ?? clip.startFrame;
    const span = { clipId: clip.id, start, end: start + clip.durationFrames, delta: start - clip.startFrame };
    const spans = spansByTrack.get(clip.trackId);
    if (spans) spans.push(span); else spansByTrack.set(clip.trackId, [span]);
  }
  for (const spans of spansByTrack.values()) {
    const collision = newOverlap(spans);
    if (collision) return refuse('collision', 'The synchronized placement would overlap another clip on the same track.',
      [collision[0].clipId, collision[1].clipId]);
  }

  const changed = moves.length > 0;
  return {
    ok: true, scopeTimelineId: scope, referenceCarrierId: reference.clip.id,
    shiftedFrames: Number(shift), targets, moves, changed,
    // Existing move semantics: automation remains anchored to absolute
    // timeline frames, and every field other than startFrame is preserved.
    clips: changed ? timeline.clips.map(clip => {
      const startFrame = finalPositions.get(clip.id);
      return startFrame === undefined || startFrame === clip.startFrame ? clip : { ...clip, startFrame };
    }) : timeline.clips,
  };
}
