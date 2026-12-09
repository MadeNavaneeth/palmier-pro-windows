/**
 * Apply a parsed FCPXML plan (#154) onto an editor controller.
 *
 * Shared by future UI flows; the agent executor currently inlines its own
 * variant because it also owns offline reporting semantics. This module is
 * the canonical mapping and is unit-tested against exporter output.
 *
 * Contract: ADDITIVE only — fresh tracks are synthesized per lane so an
 * import never collides with existing content, mirroring the agent tool.
 * Compound imports reconstruct every reachable nested timeline and commit the
 * materialization/adjustment commands as one undo step. Flat documents keep
 * the legacy path unchanged.
 */

import { nanoid } from 'nanoid';
import type { Project, Clip, Timeline, Track } from '../types/project';
import type { EditorController } from '../editor/controller';
import type {
  ImportedAudioClip,
  ImportedClip,
  ImportedSequence,
  ImportedVideoClip,
  ParsedFcpxml,
} from './importer';
import { isImportedCompoundClip } from './importer';
import { sanitizeCrop } from '../media/source-crop';
import { effectiveSpeed } from '../media/source-time';
import { sanitizeMotion, type MotionTrack } from '../media/motion';
import { clampFrame } from '../utils/safe-number';
import {
  COMPOUND_ASSET_ID,
  COMPOUND_NAME_MAX_LENGTH,
  MAX_COMPOUND_DEPTH,
  sanitizeCompoundTimelineId,
} from '../editor/compound';
import { hasEmbeddedAudio } from '../editor/placement';
import { DEFAULT_TITLE_STYLE, sanitizeTitleText } from '../editor/title';
import {
  cropFromTrim,
  motionFromTransformKeyframes,
  placementFromTransform,
  type FcpxmlTransform,
  type FcpxmlTransformKeyframes,
  type PlacementContext,
} from './geometry';

export type { PlacementContext };

export interface ApplyFcpxmlResult {
  placedClips: number;
  titles: number;
  tracksCreated: number;
  skippedOffline: number;
}

export interface ImportedClipFields {
  opacity?: number;
  /** Constant visual speed recovered from a linear FCPXML timeMap. */
  speed?: number;
  /**
   * The clip's TIMELINE length in project frames, when the surface placing it
   * knows it. Read only alongside `speed`, to re-assert the length next to the
   * source window it belongs to (see `importedSpeedPatch`); a title has no
   * timeline placement of its own, so it omits this.
   */
  durationFrames?: number;
  opacityTrack?: MotionTrack;
  volume?: number;
  muted?: boolean;
  cropTrim?: { left: number; top: number; right: number; bottom: number };
  transform?: FcpxmlTransform;
  transformKeyframes?: FcpxmlTransformKeyframes;
}

/**
 * What a title element carries: the clip-side adjustments plus the title's own
 * style, which `importedClipPatch` does not own. `ImportedTitle` is structurally
 * assignable to this, so a parsed title can be handed straight over.
 */
export interface ImportedTitleFields extends ImportedClipFields {
  colorHex?: string;
  fontSizePx?: number;
  fontFamily?: string;
  /** The same narrowing `ImportedTitle.alignment` and `Clip.titleAlign` use. */
  alignment?: 'left' | 'center' | 'right';
}

/**
 * The speed half of an imported adjustment, or null when the plan clip carries
 * none. Split out of `importedClipPatch` because both halves of a linked A/V
 * group hold ONE source window: `setClipSpeed` writes `speed` and the scaled
 * `outPoint` onto every linked partner, so the audio twin needs this same rule
 * and there must be exactly one definition of it.
 *
 * Deliberately module-private: both import surfaces reach the rule through
 * `applyImportedAdjustments`, so there is one definition of the speed AND one
 * place that decides a linked twin shares it.
 */
function importedSpeedPatch(
  clip: ImportedClipFields,
  placedDurationFrames?: number,
): ((draft: Clip) => void) | null {
  if (clip.speed === undefined) return null;
  const speed = effectiveSpeed(clip.speed);
  // The TIMELINE length the surface actually PLACED, which is the rescaled one
  // and not `clip.durationFrames` (that is in the document's own frame rate).
  // `trimClip` derives `durationFrames` from the span it is given divided by the
  // clip's speed AT THAT MOMENT, so a source span handed before the speed is on
  // the clip makes it read a source length as a timeline one. Re-asserting the
  // placed length here is what makes the pair order-INDEPENDENT: whichever of
  // the two runs first, this writes the same window and the same length.
  const planned = placedDurationFrames;
  return (draft) => {
    draft.speed = speed;
    if (planned !== undefined) draft.durationFrames = planned;
    // The trim pass has already established draft.inPoint; the model encodes the
    // consumed source span in outPoint just like EditorController.setClipSpeed,
    // and `outPoint - inPoint === round(durationFrames * speed)` is the invariant
    // both of them maintain.
    draft.outPoint = draft.inPoint + Math.round(draft.durationFrames * speed);
  };
}

/**
 * The constant speed a plan clip carries, or undefined.
 *
 * Only a VISUAL element can be retimed: FCPXML's `<timeMap>` is a visual
 * construct, and `ImportedAudioClip` has no such field to read. Narrowing here
 * keeps that fact in one place instead of at each call site.
 */
function recoveredSpeed(clip: ImportedVideoClip | ImportedAudioClip): number | undefined {
  return clip.kind === 'video' ? clip.speed : undefined;
}

/**
 * The SOURCE window an imported clip occupies, in source frames.
 *
 * One definition, shared by both materializers, and it is the SAME derivation
 * three other places already use:
 *
 *   - `EditorController.sourceWindowForSlice` — `outPoint = inPoint +
 *     round((end - start) * effectiveSpeed(clip.speed))`, with the start boundary
 *     rounded once and the span rounded once.
 *   - `EditorController.setClipSpeed`, which `importedSpeedPatch` mirrors.
 *   - `trimWindowDurationFrames`, read BACKWARDS here: it is
 *     `round((out - in) / speed)`, so a caller asking for a TIMELINE length `D`
 *     over speed `S` must hand it a source span of `round(D * S)`.
 *
 * The defect this replaces: both materializers handed `trimClip` an out-point of
 * `sourceIn + durationFrames`, which adds a TIMELINE length to a SOURCE position.
 * That arithmetic is only correct when the speed is 1. At any other speed it is
 * wrong by exactly the speed factor — measured at `speed: 2` it handed 105 where
 * the derivation says 195, and at `speed: 0.5` it handed 105 where the
 * derivation says 60 — and it was rescued only because `importedSpeedPatch` ran
 * afterwards and overwrote `outPoint` from `durationFrames`. The end state came
 * out right; the value in between was a lie, and correctness rested on statement
 * order rather than on an invariant.
 *
 * `speed` absent means 1, so a document with no recovered timeMap takes the same
 * path and gets the same unscaled span it always got.
 */
function importedSourceWindow(
  sourceIn: number,
  durationFrames: number,
  speed: number | undefined,
): { inPoint: number; outPoint: number } {
  return {
    inPoint: sourceIn,
    outPoint: sourceIn + Math.round(durationFrames * effectiveSpeed(speed)),
  };
}

/**
 * The level half of an imported adjustment, or null when the plan clip carries
 * neither field. Split out of `importedClipPatch` for the same reason as
 * `importedSpeedPatch`, with one extra caller: the audio twin of a linked A/V
 * group owns its own `volume`/`muted`, and the element that rebuilds the pair is
 * its VISUAL sibling, which cannot supply them — so the level has to be read off
 * the exporter's own audio element (see `linkedAudioHalfFor`) rather than
 * inherited. Null when that element carries no `adjust-volume`, which is the
 * common case, so an unleveled group registers nothing.
 */
function importedLevelPatch(
  clip: ImportedClipFields,
): ((draft: Clip) => void) | null {
  if (clip.volume === undefined && clip.muted === undefined) return null;
  const volume = clip.volume === undefined ? 1 : Math.min(1, Math.max(0, clip.volume));
  const muted = clip.muted ?? false;
  return (draft) => { draft.volume = volume; draft.muted = muted; };
}

/**
 * One applyClipProperties callback carrying every imported adjustment, or
 * null when the plan clip carries none — so an untouched clip adds no undo
 * history. Shared by both materializers (this module and the agent
 * executor's inline variant) so the mapping cannot drift between them.
 */
export function importedClipPatch(
  clip: ImportedClipFields,
  ctx: PlacementContext,
  placedDurationFrames?: number,
): ((draft: Clip) => boolean) | null {
  const sets: Array<(draft: Clip) => void> = [];
  if (clip.opacity !== undefined) {
    const opacity = Math.min(1, Math.max(0, clip.opacity));
    sets.push((draft) => { draft.opacity = opacity; });
  }
  // Speed and the source window it implies stay in the same undoable batch as
  // the rest of the adjustment.
  const speedPatch = importedSpeedPatch(clip, placedDurationFrames);
  if (speedPatch) sets.push(speedPatch);
  if (clip.opacityTrack) {
    // The importer already narrows the track through the shared sanitizer;
    // assign it in this callback so all imported adjustments stay one
    // applyClipProperties command.
    const track = sanitizeMotion(clip.opacityTrack);
    const bounded = track?.filter((point) => point.value >= 0 && point.value <= 1) ?? [];
    if (bounded.length >= 2) {
      sets.push((draft) => { draft.opacityTrack = bounded; });
    } else {
      // Rescaling a faster document DOWN can collapse every key onto one
      // target frame (60 fps keys at frames 0/1 land together at 24 fps);
      // sanitizeMotion then rejects the singleton and the clip would keep
      // the unrelated static base opacity — an outgoing fade to opaque
      // would import as permanently invisible. The collapsed track's
      // whole animation fits inside one target frame, so its final value
      // is the defined outcome: land it as the static opacity instead.
      const usable = clip.opacityTrack.filter(
        (point) => Number.isFinite(point.frame) && Number.isFinite(point.value)
          && point.value >= 0 && point.value <= 1,
      );
      const final = usable[usable.length - 1];
      if (final) {
        const value = final.value;
        sets.push((draft) => { draft.opacity = value; });
      }
    }
  }
  // Level and speed stay in the same undoable batch as the rest of the
  // adjustment, and each registers nothing when the element carries no such field.
  const levelPatch = importedLevelPatch(clip);
  if (levelPatch) sets.push(levelPatch);
  if (clip.cropTrim) {
    const crop = cropFromTrim(clip.cropTrim, ctx, sanitizeCrop);
    if (crop) sets.push((draft) => { draft.crop = crop; });
  }
  if (clip.transform || clip.transformKeyframes) {
    // Canonical form: the fitted box carries the size, scale carries the
    // sign, the anchor resets — rendering matches by construction. Identity
    // attributes still need the canonical placement when only keyframes were
    // written (upstream emits scale="1 1" position="0 0" plus params).
    const base: FcpxmlTransform = clip.transform
      ?? { positionX: 0, positionY: 0, scaleX: 1, scaleY: 1, rotation: 0 };
    const placement = placementFromTransform(base, ctx);
    sets.push((draft) => {
      draft.x = placement.x;
      draft.y = placement.y;
      draft.width = placement.width;
      draft.height = placement.height;
      draft.rotation = placement.rotation;
      draft.scaleX = placement.scaleX;
      draft.scaleY = placement.scaleY;
      draft.anchorX = 0;
      draft.anchorY = 0;
    });
    if (clip.transformKeyframes) {
      const motion = motionFromTransformKeyframes(clip.transformKeyframes, base, ctx);
      sets.push((draft) => {
        if (motion.motionX) draft.motionX = motion.motionX;
        if (motion.motionY) draft.motionY = motion.motionY;
        if (motion.motionScaleX) draft.motionScaleX = motion.motionScaleX;
        if (motion.motionScaleY) draft.motionScaleY = motion.motionScaleY;
        if (motion.motionRot) draft.motionRot = motion.motionRot;
      });
    }
  }
  if (sets.length === 0) return null;
  return (draft) => {
    for (const set of sets) set(draft);
    return true;
  };
}

/**
 * The NAME a linked group's twin carries: its OWN half's, always. `label` is
 * declared on both plan types and the exporter writes each half's own `name`
 * into its own element, and the model holds two clips with two names — so there
 * is nothing to arbitrate here, the same way there is nothing to arbitrate the
 * level. The rule makes NO judgement about whether that name needs applying;
 * that is the caller's, and it is a different question.
 *
 * Null only when there is no half to read or it carries no name.
 *
 * Inertness is therefore NOT decided here. Deciding it against the OTHER half's
 * name conflated two different questions — "is the twin already right?" with "is
 * the name already correct on the element I can see?" — and the pair where both
 * halves were renamed to the SAME custom string failed the first while passing
 * the second: the halves agreed, so this returned null, while the twin `addClip`
 * had actually built still carried the asset filename. The two callers that can
 * see the twin settle it against the twin itself. The three that patch an
 * `addClip`-created twin pass the draft to `linkedTwinPatch`, which COMPARES
 * rather than assigns — `addClip` names every placed clip after its asset
 * (EditorController.createPlacedClip), and an unrenamed group's half carries that
 * same asset filename, so the comparison finds nothing to record and
 * `applyClipProperties` pushes no command. The nested surface builds its twin
 * and hands the literal over, so this contributor stands down there instead.
 */
function linkedTwinLabel(element: ImportedClip, half: ImportedVideoClip | null): string | null {
  // A title has no asset, so it belongs to no group and has no twin.
  if (element.kind === 'title') return null;
  if (half === null || half.label === '') return null;
  return half.label;
}

/**
 * What the embedded-audio twin of a linked A/V group inherits from the element
 * that rebuilt it. TWO sources, because a linked group is two elements in the
 * file: the group's ONE source window (speed and the `outPoint` it implies, which
 * `setClipSpeed` writes onto every linked partner) from the VISUAL element, and
 * the twin's OWN `volume`/`muted` and `name` from the element the exporter wrote
 * for it. Substituting the sibling's would be no more correct for any of the
 * three — the twin owns its own — and would overwrite a differing value with the
 * sibling's every round trip.
 *
 * Speed, level and name ALONE: the twin is an audio clip and must not inherit this
 * element's transform, opacity or crop.
 *
 * @param twinName What a caller that BUILDS its own twin has already written into
 *                 it. Passing it is how the nested materializer declares its
 *                 construction literal to be the mechanism for the name there,
 *                 rather than riding this patch as well: the two then cannot mask
 *                 each other, and a test on either one is a real test. The three
 *                 surfaces that patch a twin `addClip` created do not know the name
 *                 it gave it and pass nothing, which is correct — that is a name
 *                 this patch may have to correct.
 *
 * Non-null whenever any of the three contributes, and NOT a claim that the twin
 * needs changing: the name is compared against the draft below, so a twin
 * `addClip` already named correctly leaves `applyClipProperties` with nothing to
 * record and no command is pushed. A group carrying no speed, no `adjust-volume`
 * and no name on its audio element still returns null, so it registers nothing
 * and adds no history.
 */
function linkedTwinPatch(
  element: ImportedClip,
  half: ImportedVideoClip | null,
  twinName?: string,
  placedDurationFrames?: number,
): ((draft: Clip) => void) | null {
  const speed = importedSpeedPatch(element, placedDurationFrames);
  const level = half === null ? null : importedLevelPatch(half);
  const name = linkedTwinLabel(element, half);
  const label = name === null || name === twinName ? null : name;
  if (!speed && !level && label === null) return null;
  return (draft) => {
    speed?.(draft);
    level?.(draft);
    // Compared, not assigned: the rebuilt twin already carries a name, and when it
    // is already this one `applyClipProperties` must find nothing to record. This
    // comparison — against what the twin HOLDS, not against the other half's name
    // — is what makes an unrenamed group inert, and what lets a group whose halves
    // were renamed to the same string be corrected rather than mistaken for one.
    if (label !== null && draft.label !== label) draft.label = label;
  };
}

/**
 * Land one imported element's adjustments — the clip's own, plus what its linked
 * partner shares — as a SINGLE `applyClipProperties` command, or as nothing at
 * all when the element contributes neither, so an untouched element adds no undo
 * history.
 *
 * Both halves of a linked A/V group hold one source window, and
 * `setClipSpeed` writes `speed` and the scaled `outPoint` onto every linked
 * partner, so the embedded-audio twin `addClip` just created gets the speed too.
 * Its LEVEL and NAME are the two things it does not share: both come from the
 * linked audio element itself, located here through the one shared helper so this
 * surface and the compound materializer cannot disagree on which element that is.
 * All three ride the same batch, so a flat import still costs one undo step per
 * imported element — the agent tool's own receipt promises exactly that — and an
 * element that contributes none of them adds no twin entry at all.
 *
 * @param siblings The element list `clip` came from (`plan.clips` for a root
 *                 document, `sequence.clips` for a nested one): the linked
 *                 audio element is a sibling of its visual element, and there is
 *                 no other place to find it.
 *
 * Shared by both import surfaces (this module's flat materializer and the agent
 * executor's inline variant) so a twin cannot come out on a different window
 * from one surface than from the other.
 */
export function applyImportedAdjustments(
  editor: EditorController,
  clipId: string,
  clip: ImportedClip,
  ctx: PlacementContext,
  siblings: readonly ImportedClip[],
  placedDurationFrames?: number,
): void {
  const adjustments = new Map<string, (draft: Clip) => boolean>();
  const patch = importedClipPatch(clip, ctx, placedDurationFrames);
  if (patch) adjustments.set(clipId, patch);
  const twinPatch = linkedTwinPatch(clip, linkedAudioHalfFor(clip, siblings), undefined, placedDurationFrames);
  if (twinPatch) {
    for (const linkedId of editor.expandLinkedClipIds([clipId])) {
      if (linkedId === clipId || adjustments.has(linkedId)) continue;
      adjustments.set(linkedId, (draft) => {
        twinPatch(draft);
        return true;
      });
    }
  }
  if (adjustments.size > 0) {
    editor.applyClipProperties(
      [...adjustments.keys()],
      'Import clip adjustments',
      (draft) => adjustments.get(draft.id)?.(draft) ?? false,
    );
  }
}

/**
 * A title's style and adjustments, as ONE `applyClipProperties` command.
 *
 * A title has no media source, so its placement context is the canvas on both
 * axes — that is what the geometry helpers scale against, and there is nothing
 * else. Building the context here instead of taking it is deliberate: a caller
 * cannot hand a title the probed dimensions of a media asset by mistake, which
 * is the one context difference between the title and media paths.
 *
 * Composition order is the reference one: the explicit style fields first, then
 * the shared patch, so the patch wins wherever the two could collide. They are
 * disjoint today — `importedClipPatch` writes opacity, geometry, crop, volume,
 * muted and motion, never the title's own colour/size/font/alignment — so the
 * order guards a future collision rather than a present one. It is fixed here
 * anyway, in one place, so the two import surfaces cannot come to disagree.
 *
 * Titles are not linked and have no twin, so unlike `applyImportedAdjustments`
 * this is a single-clip command by nature rather than by batching.
 */
export function applyImportedTitleStyle(
  editor: EditorController,
  titleId: string,
  clip: ImportedTitleFields,
): void {
  const { width: canvasWidth, height: canvasHeight } = editor.getProject().settings;
  const patch = importedClipPatch(clip, {
    canvasWidth,
    canvasHeight,
    sourceWidth: canvasWidth,
    sourceHeight: canvasHeight,
  });
  editor.applyClipProperties([titleId], 'Import title style', (draft) => {
    if (clip.colorHex) draft.titleColor = clip.colorHex;
    if (clip.fontSizePx) draft.titleSizeRatio = clip.fontSizePx / canvasHeight;
    if (clip.fontFamily) draft.titleFontFamily = clip.fontFamily;
    if (clip.alignment) draft.titleAlign = clip.alignment;
    if (patch) patch(draft);
    return true;
  });
}

/**
 * A document rate below one frame per second is not a frame rate: every
 * `offset`/`duration` the importer read has already been rounded to whole
 * multi-second units by the time the plan reaches the applier, so the plan's
 * frame numbers cannot be rescaled back into anything the source said. Measured
 * on a 30 fps project, a `frameDuration` of 2s (0.5 fps) placed a 10/60/15/135
 * clip at 0/60/0/120 and one of 100s (0.01 fps) inflated a 60-frame clip to
 * 3000 frames, both with an empty `unsupported` list. One frame per second is
 * the floor below which a frame mapping carries no information; every rate a
 * real document can carry, and every rate the exporter can write (the project
 * rate is a positive integer, `controller.applyProjectSettings`), clears it.
 *
 * There is deliberately NO upper bound, and that is a measured decision rather
 * than an omission. The rescale is scale-invariant: the importer rounds each
 * offset to `round(seconds * rate)` document frames and the applier multiplies
 * back by `projectFps / rate`, so the two cancel in the seconds domain. A
 * 0.5 s offset into a 30 fps project measured `15/60/15/75` from documents
 * declaring 24, 25, 30, 60, 120, 150, 151, 200, 239, 240 (as 239.981), 241, 250,
 * 300, 500, 1000, 10 000, 100 000, 10^6, 10^9, 10^15, 10^29, 10^50, 10^100,
 * 10^200 and 10^297 fps — every one exact, because a small `fpsScale` is what
 * makes the cancellation work, not a sign of collapse. So a ceiling mirroring
 * `MAX_PROJECT_FPS` (240) would REFUSE documents that currently import exactly
 * right — 241.022, 250, 300.03 and 1000 fps all place correctly — which is a
 * regression traded for nothing. The only large value that genuinely fails is a
 * non-finite one (`frameDuration` of 1e-320 s recovers `Infinity`), and the
 * `Number.isFinite` clause in `degenerateRateRefusal` already refuses that.
 *
 * For the record, the 6-decimal `frameDuration` this module's own exporter
 * writes is a precision limit of OUR writer, not of FCPXML: upstream writes the
 * exact rational form (`FCPXMLExporter.swift:863-870` at `b4b1333` emits
 * `1/<int>s` or `1001/<int*1000>s`), which this importer recovers with no
 * error at all — `1/240s` gives exactly 240, `1001/24000s` exactly 23.976. Our
 * decimal form is what loses precision above 151 fps, and that is a reason to
 * fix the writer, not to bound the reader.
 */
const MIN_IMPORT_SOURCE_FPS = 1;

/**
 * The refusal for a document rate that cannot carry a frame mapping, or null
 * when the rate is usable. The single decision both import surfaces ask: the
 * applier below, and the agent's own `import_fcpxml` tool, which inlines
 * placement rather than delegating here and so would otherwise re-derive — and
 * drift from — this rule. The note is pushed onto `plan.unsupported` and also
 * returned, so a caller whose result envelope has no `unsupported` channel (the
 * agent reports a refusal as `success: false`) reports the same wording.
 *
 * The contract is bounded on ONE side only, and the two directions fail
 * differently, which is why they are not symmetric. Too slow destroys the
 * window at parse time (the importer's own rounding to multi-second units) and
 * nothing downstream can recover it. Too fast destroys nothing: the rescale
 * stays exact at every rate measured up to 10^297 fps, so there is no upper
 * bound to enforce. What remains is a finiteness requirement, not a range.
 *
 * An absent rate means "use the project rate" — the identity rescale, which
 * stays allowed, so a document with no usable `<format frameDuration>` keeps its
 * existing (importer-reported) behavior.
 */
export function degenerateRateRefusal(plan: ParsedFcpxml, projectFps: number): string | null {
  const sourceFps = plan.fps ?? projectFps;
  if (Number.isFinite(sourceFps) && sourceFps >= MIN_IMPORT_SOURCE_FPS) return null;
  const note = Number.isFinite(sourceFps)
    ? `<format frameDuration> declares ${sourceFps} fps, too slow to map frames; nothing is imported.`
    : '<format frameDuration> declares an unusable frame rate; nothing is imported.';
  // Nothing left to place means the importer already refused the whole spine
  // and said so; a second note would only repeat it.
  if (plan.clips.length > 0) plan.unsupported.push(note);
  return note;
}

function importSourceFps(plan: ParsedFcpxml, projectFps: number): number | null {
  if (degenerateRateRefusal(plan, projectFps) !== null) return null;
  return plan.fps ?? projectFps;
}

/**
 * Document frames -> project frames. `clampFrame` keeps a non-finite
 * intermediate from becoming an `Infinity`/`NaN` frame value on any clip:
 * `plan.fps` reaches this module across IPC, and `??` does not catch a `0`
 * rate, so a degenerate document can still carry one.
 */
export function frameRescaler(projectFps: number, sourceFps: number): (frames: number) => number {
  const fpsScale = sourceFps > 0 ? projectFps / sourceFps : 1;
  return (frames: number): number => clampFrame(Math.round(frames * fpsScale));
}

/**
 * A plan clip with every keyframe track's frames converted from document
 * frames to project frames. Placements already rescale via frameRescaler
 * at every surface; keyframe tracks (transform position/scale/rotation
 * and opacity automation) carry absolute timeline frames in the plan, so
 * without this a cross-rate import lands the animation at the wrong
 * wall-clock time while the clip itself lands correctly. The parsed plan
 * stays in document units: this copies the clip fields that carry frames
 * and leaves the plan untouched. Identity rescale (matched rates) maps
 * each frame to itself.
 */
/**
 * Last key in document order wins a frame collision, matching
 * sanitizeMotion's duplicate rule. Rescaling a faster document down can
 * map neighbouring keys onto one project frame; keeping both would let
 * the exporter emit the first value for that frame while the editor
 * renders the last.
 */
function dedupeLastByFrame<T extends { frame: number }>(points: T[]): T[] {
  const deduped: T[] = [];
  for (const point of points) {
    const last = deduped[deduped.length - 1];
    if (last && last.frame === point.frame) deduped[deduped.length - 1] = point;
    else deduped.push(point);
  }
  return deduped;
}

export function withProjectKeyframeFrames<T extends ImportedClipFields>(
  clip: T,
  toFrames: (frames: number) => number,
): T {
  const trackframes = clip.transformKeyframes;
  const hasTransform = Boolean(
    trackframes?.position?.length || trackframes?.scale?.length || trackframes?.rotation?.length,
  );
  if (!hasTransform && !clip.opacityTrack?.length) return clip;
  return {
    ...clip,
    ...(clip.opacityTrack?.length
      ? { opacityTrack: clip.opacityTrack.map((point) => ({ ...point, frame: toFrames(point.frame) })) }
      : {}),
    ...(hasTransform && trackframes
      ? {
          transformKeyframes: {
            ...(trackframes.position?.length
              ? { position: dedupeLastByFrame(trackframes.position.map((point) => ({ ...point, frame: toFrames(point.frame) }))) }
              : {}),
            ...(trackframes.scale?.length
              ? { scale: dedupeLastByFrame(trackframes.scale.map((point) => ({ ...point, frame: toFrames(point.frame) }))) }
              : {}),
            ...(trackframes.rotation?.length
              ? { rotation: dedupeLastByFrame(trackframes.rotation.map((point) => ({ ...point, frame: toFrames(point.frame) }))) }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * @param plan          Parsed plan (see importer).
 * @param assetIdByPath Library asset id per absolute asset path; entries the
 *                      caller could not add are treated as offline/skipped.
 * @param sourceDimsByPath Optional probed source dimensions per asset path,
 *                      for placing geometry and crop. Absent entries fall back
 *                      to the canvas (see geometry).
 */
export function applyFcpxmlPlan(
  editor: EditorController,
  plan: ParsedFcpxml,
  assetIdByPath: ReadonlyMap<string, string>,
  sourceDimsByPath: ReadonlyMap<string, { width?: number; height?: number }> = new Map(),
): ApplyFcpxmlResult {
  // Keep the flat path byte-for-byte compatible. Only a reachable, validated
  // sequence graph enters the compound materializer.
  if (plan.sequences && plan.sequences.length > 0) {
    return applyCompoundFcpxmlPlan(editor, plan, assetIdByPath, sourceDimsByPath);
  }

  const projectFps = editor.getProject().settings.fps;
  const sourceFps = importSourceFps(plan, projectFps);
  if (sourceFps === null) {
    return { placedClips: 0, titles: 0, tracksCreated: 0, skippedOffline: 0 };
  }
  const toFrames = frameRescaler(projectFps, sourceFps);
  const canvasWidth = editor.getProject().settings.width;
  const canvasHeight = editor.getProject().settings.height;

  // Lanes materialize as fresh video/audio tracks.
  const videoLaneTrack = new Map<number, string>();
  const audioLaneTrack = new Map<number, string>();
  const maxVLane = Math.max(0, ...plan.clips.filter((c) => c.kind !== 'audio').map((c) => c.lane));
  for (let lane = 0; lane <= maxVLane; lane++) {
    videoLaneTrack.set(lane, editor.addTrack('video'));
  }
  const audioLanes = [...new Set(plan.clips.filter((c) => c.kind === 'audio').map((c) => c.lane))].sort((a, b) => a - b);
  for (const lane of audioLanes) {
    audioLaneTrack.set(lane, editor.addTrack('audio'));
  }

  let placedClips = 0;
  let titles = 0;
  let skippedOffline = 0;

  for (const clip of plan.clips) {
    const startFrame = toFrames(clip.startFrame);
    const durationFrames = Math.max(1, toFrames(clip.durationFrames));
    const placedClip = withProjectKeyframeFrames(clip, toFrames);

    if (clip.kind === 'title') {
      const trackId = videoLaneTrack.get(clip.lane);
      if (!trackId) continue;
      const titleId = editor.addTitleClip({
        trackId,
        text: clip.text,
        startFrame,
        durationFrames,
      });
      applyImportedTitleStyle(editor, titleId, placedClip);
      titles += 1;
      continue;
    }

    const assetId = assetIdByPath.get(clip.assetPath);
    if (!assetId) {
      skippedOffline += 1;
      continue;
    }
    const trackId = clip.kind === 'audio'
      ? audioLaneTrack.get(clip.lane)
      : videoLaneTrack.get(clip.lane);
    if (!trackId) continue;

    const sourceIn = toFrames(clip.sourceInFrame);
    const clipId = editor.addClip({
      assetId,
      trackId,
      startFrame,
      durationFrames,
    });
    // Source trim is a follow-up edit: addClip has no In/Out params.
    // The span is a SOURCE window derived from the plan's own speed term
    // (`importedSourceWindow`), never a timeline length added to a source
    // position. `trimClip` reads its span back through
    // `trimWindowDurationFrames = round((out - in) / effectiveSpeed(clip.speed))`,
    // and `importedSpeedPatch` re-asserts the planned length beside the window, so
    // the two agree whichever order they run in.
    if (clip.sourceInFrame > 0) {
      const window = importedSourceWindow(sourceIn, durationFrames, recoveredSpeed(clip));
      editor.trimClip(clipId, window.inPoint, window.outPoint);
    }
    // Imported adjustments (opacity, opacity animation, speed, volume, crop,
    // geometry) ride one undoable batch; a clip carrying none adds no history.
    // The batch carries the linked twin's share of the speed and the level off
    // the dropped audio element too.
    const dims = sourceDimsByPath.get(clip.assetPath);
    applyImportedAdjustments(editor, clipId, placedClip, {
      canvasWidth,
      canvasHeight,
      sourceWidth: dims?.width,
      sourceHeight: dims?.height,
    }, plan.clips, durationFrames);
    placedClips += 1;
  }

  return {
    placedClips,
    titles,
    tracksCreated: videoLaneTrack.size + audioLaneTrack.size,
    skippedOffline,
  };
}

/**
 * The element the exporter wrote for the AUDIO half of a linked A/V group: a
 * negative lane (`-(audioTrackIndex + 1)`, the FCPXML marker for an audio lane
 * below the spine) carrying a video-bearing asset. `kind` narrows the ASSET, not
 * the lane, so the importer hands this back as `kind: 'video'` on a negative
 * lane — see `parseAssetClipTag`'s `isAudioOnly`. It is the twin, never a
 * second visual clip, and the visual element of the same group rebuilds the
 * whole pair.
 */
function isLinkedAudioHalf(clip: ImportedClip): clip is ImportedVideoClip {
  return clip.kind === 'video' && clip.lane < 0;
}

function isAudioLaneClip(clip: ImportedClip): boolean {
  // Same three cases as before — an audio element, a media element on a negative
  // lane, or a compound carrier on one — with the compound carrier tested first
  // so `isLinkedAudioHalf`'s predicate narrows the rest.
  if (isImportedCompoundClip(clip)) return clip.lane < 0;
  return clip.kind === 'audio' || isLinkedAudioHalf(clip);
}

/**
 * The exporter's redundant element for the AUDIO half of the linked group this
 * visual element belongs to, or null when the document carries none.
 *
 * FCPXML has no link id (`linkedClipID` is not round-tripped — the exporter
 * reports that on every export), so the only identity the file preserves is what
 * the two elements genuinely share: one asset and one timeline span. Both halves
 * of a group hold the same `startFrame`/`durationFrames`, so the offset and
 * duration are the key. Deliberately NOT part of it:
 *
 * - the source window, which DISAGREES between the halves on a retimed group:
 *   the visual element's `start` sits on the timeMap's output axis
 *   (`retimedSourceStart`) while the audio half's sits on the source axis, so a
 *   2x pair parses as two different `sourceInFrame`s. The span is what pairs them.
 * - `label`, because each half writes its OWN name and renaming one of the two
 *   must not break the pairing.
 *
 * Two linked groups over the same asset at the same span are therefore
 * indistinguishable in the file, and the first match wins. That is a real limit
 * of the format, not a guess, and it is strictly better than reading nothing.
 *
 * Read ONLY to take the twin's own level and name off the element that is about to
 * be dropped: the element is still never routed, materialized or re-added (see
 * `isLinkedAudioHalf`'s callers), so this cannot reintroduce the duplication the
 * drop exists to prevent.
 */
function linkedAudioHalfFor(
  element: ImportedClip,
  siblings: readonly ImportedClip[],
): ImportedVideoClip | null {
  // A title has no asset, so it belongs to no group.
  if (element.kind === 'title') return null;
  for (const candidate of siblings) {
    if (!isLinkedAudioHalf(candidate) || isImportedCompoundClip(candidate)) continue;
    if (candidate.assetPath !== element.assetPath) continue;
    if (candidate.startFrame !== element.startFrame) continue;
    if (candidate.durationFrames !== element.durationFrames) continue;
    return candidate;
  }
  return null;
}

function importedLane(clip: ImportedClip): number {
  return Number.isSafeInteger(clip.lane) ? clip.lane : 0;
}

function cleanImportedTimelineName(value: string | undefined): string {
  return (value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, COMPOUND_NAME_MAX_LENGTH) || 'Nested sequence';
}

/**
 * Materialize a compound document as one undoable action. Tracks, clips, clip
 * adjustments and the nested timelines themselves all land through separate
 * domain operations, and they must undo together: a transaction groups them by
 * construction instead of counting how many entries the run happened to push.
 */
function applyCompoundFcpxmlPlan(
  editor: EditorController,
  plan: ParsedFcpxml,
  assetIdByPath: ReadonlyMap<string, string>,
  sourceDimsByPath: ReadonlyMap<string, { width?: number; height?: number }>,
): ApplyFcpxmlResult {
  return editor.transaction('Import FCPXML', () =>
    materializeCompoundFcpxmlPlan(editor, plan, assetIdByPath, sourceDimsByPath),
  );
}

function materializeCompoundFcpxmlPlan(
  editor: EditorController,
  plan: ParsedFcpxml,
  assetIdByPath: ReadonlyMap<string, string>,
  sourceDimsByPath: ReadonlyMap<string, { width?: number; height?: number }>,
): ApplyFcpxmlResult {
  const initialProject = editor.getProject();
  const projectFps = initialProject.settings.fps;
  const sourceFps = importSourceFps(plan, projectFps);
  if (sourceFps === null) {
    return { placedClips: 0, titles: 0, tracksCreated: 0, skippedOffline: 0 };
  }
  const toFrames = frameRescaler(projectFps, sourceFps);
  const canvasWidth = initialProject.settings.width;
  const canvasHeight = initialProject.settings.height;

  const sequenceByRef = new Map<string, ImportedSequence>();
  for (const sequence of plan.sequences ?? []) {
    const ref = sanitizeCompoundTimelineId(sequence.ref);
    if (ref !== undefined && !sequenceByRef.has(ref)) sequenceByRef.set(ref, sequence);
  }

  // Validate again at the materialization boundary: ParsedFcpxml also crosses
  // IPC, and a caller must not be able to reintroduce a cycle or bypass depth.
  const validityMemo = new Map<string, boolean>();
  const sequenceIsValidAtDepth = (
    rawRef: string,
    depth: number,
    path: readonly string[],
  ): boolean => {
    const ref = sanitizeCompoundTimelineId(rawRef);
    if (ref === undefined || depth > MAX_COMPOUND_DEPTH || path.includes(ref)) return false;
    const key = JSON.stringify([depth, ref]);
    const memoized = validityMemo.get(key);
    if (memoized !== undefined) return memoized;
    const sequence = sequenceByRef.get(ref);
    if (!sequence) {
      validityMemo.set(key, false);
      return false;
    }
    const nextPath = [...path, ref];
    const valid = sequence.clips.every((clip) =>
      !isImportedCompoundClip(clip)
        || sequenceIsValidAtDepth(clip.compoundSequenceRef, depth + 1, nextPath),
    );
    validityMemo.set(key, valid);
    return valid;
  };

  const reachableRefs = new Set<string>();
  const depthByRef = new Map<string, number>();
  const collectReachable = (rawRef: string, depth: number, path: readonly string[]): void => {
    const ref = sanitizeCompoundTimelineId(rawRef);
    if (
      ref === undefined
      || !sequenceIsValidAtDepth(ref, depth, path)
      || !sequenceByRef.has(ref)
    ) return;
    const previousDepth = depthByRef.get(ref);
    if (previousDepth !== undefined && previousDepth <= depth) return;
    depthByRef.set(ref, depth);
    reachableRefs.add(ref);
    for (const clip of sequenceByRef.get(ref)!.clips) {
      if (isImportedCompoundClip(clip)) {
        collectReachable(clip.compoundSequenceRef, depth + 1, [...path, ref]);
      }
    }
  };
  for (const clip of plan.clips) {
    if (isImportedCompoundClip(clip)) collectReachable(clip.compoundSequenceRef, 1, []);
  }

  // Never reuse the FCPXML resource id as a local id. Allocate deterministic
  // candidates in plan preorder and skip every existing Project.timelines key.
  const existingTimelineIds = new Set(Object.keys(initialProject.timelines ?? {}));
  const localTimelineIdByRef = new Map<string, string>();
  let nextTimelineId = 1;
  for (const sequence of plan.sequences ?? []) {
    const ref = sanitizeCompoundTimelineId(sequence.ref);
    if (ref === undefined || !reachableRefs.has(ref) || localTimelineIdByRef.has(ref)) continue;
    let localId: string;
    do {
      localId = `fcpxml-nested-${nextTimelineId++}`;
    } while (existingTimelineIds.has(localId));
    existingTimelineIds.add(localId);
    localTimelineIdByRef.set(ref, localId);
  }

  // A compound-only document is the new path, so synthesize exactly the lanes
  // actually present. This avoids both empty filler tracks and unbounded loops
  // over a hostile lane number.
  const visualLanes = [...new Set(
    plan.clips.filter((clip) => !isAudioLaneClip(clip)).map(importedLane),
  )].sort((left, right) => left - right);
  const audioLanes = [...new Set(
    plan.clips.filter(isAudioLaneClip).map(importedLane),
  )].sort((left, right) => left - right);
  const videoLaneTrack = new Map<number, string>();
  const audioLaneTrack = new Map<number, string>();
  for (const lane of visualLanes) videoLaneTrack.set(lane, editor.addTrack('video'));
  for (const lane of audioLanes) audioLaneTrack.set(lane, editor.addTrack('audio'));

  let placedClips = 0;
  let titles = 0;
  let skippedOffline = 0;
  const rootPatches = new Map<string, (draft: Clip) => void>();
  const addAdjustmentPatch = (clipId: string, clip: ImportedClip, placedDurationFrames: number): void => {
    const ctx: PlacementContext = clip.kind === 'title' || isImportedCompoundClip(clip)
      ? {
        canvasWidth,
        canvasHeight,
        sourceWidth: canvasWidth,
        sourceHeight: canvasHeight,
      }
      : {
        canvasWidth,
        canvasHeight,
        sourceWidth: sourceDimsByPath.get(clip.assetPath)?.width,
        sourceHeight: sourceDimsByPath.get(clip.assetPath)?.height,
      };
    const adjustment = importedClipPatch(withProjectKeyframeFrames(clip, toFrames), ctx, placedDurationFrames);
    if (!adjustment) return;
    rootPatches.set(clipId, (draft) => {
      adjustment(draft);
    });
  };
  // addClip creates the embedded-audio twin itself, and that twin shares the
  // pair's ONE source window — so it needs the same speed the visual clip gets,
  // exactly as EditorController.setClipSpeed writes it onto a linked group — plus
  // the level the dropped audio element carried, which is the twin's own.
  const addLinkedTwinPatch = (clipId: string, clip: ImportedClip, placedDurationFrames: number): void => {
    const twinPatch = linkedTwinPatch(
      clip, linkedAudioHalfFor(clip, plan.clips), undefined, placedDurationFrames,
    );
    if (!twinPatch) return;
    for (const linkedId of editor.expandLinkedClipIds([clipId])) {
      if (linkedId === clipId) continue;
      rootPatches.set(linkedId, (draft) => {
        twinPatch(draft);
      });
    }
  };

  for (const clip of plan.clips) {
    const lane = importedLane(clip);
    const startFrame = toFrames(clip.startFrame);
    const durationFrames = Math.max(1, toFrames(clip.durationFrames));

    if (clip.kind === 'title') {
      const trackId = videoLaneTrack.get(lane);
      if (!trackId) continue;
      const titleId = editor.addTitleClip({
        trackId,
        text: clip.text,
        startFrame,
        durationFrames,
      });
      if (titleId) {
        const adjustment = importedClipPatch(withProjectKeyframeFrames(clip, toFrames), {
          canvasWidth,
          canvasHeight,
          sourceWidth: canvasWidth,
          sourceHeight: canvasHeight,
        });
        rootPatches.set(titleId, (draft) => {
          if (clip.colorHex) draft.titleColor = clip.colorHex;
          if (clip.fontSizePx) draft.titleSizeRatio = clip.fontSizePx / settingsHeight(editor);
          if (clip.fontFamily) draft.titleFontFamily = clip.fontFamily;
          if (clip.alignment) draft.titleAlign = clip.alignment;
          adjustment?.(draft);
        });
      }
      titles += 1;
      continue;
    }

    if (isImportedCompoundClip(clip)) {
      const ref = sanitizeCompoundTimelineId(clip.compoundSequenceRef);
      const timelineId = ref === undefined ? undefined : localTimelineIdByRef.get(ref);
      const trackId = isAudioLaneClip(clip)
        ? audioLaneTrack.get(lane)
        : videoLaneTrack.get(lane);
      if (!timelineId || !trackId) continue;
      const clipId = editor.addClip({
        assetId: COMPOUND_ASSET_ID,
        type: 'compound',
        trackId,
        startFrame,
        durationFrames,
      });
      if (!clipId) continue;
      const adjustment = importedClipPatch(withProjectKeyframeFrames(clip, toFrames), {
        canvasWidth,
        canvasHeight,
        sourceWidth: canvasWidth,
        sourceHeight: canvasHeight,
      });
      rootPatches.set(clipId, (draft) => {
        draft.inPoint = toFrames(clip.sourceInFrame);
        draft.outPoint = draft.inPoint + durationFrames;
        draft.compoundTimelineId = timelineId;
        draft.label = clip.label;
        adjustment?.(draft);
      });
      continue;
    }

    const assetId = assetIdByPath.get(clip.assetPath);
    if (!assetId) {
      skippedOffline += 1;
      continue;
    }
    // The visual element of a linked A/V group rebuilds the whole pair — the
    // flat path drops this element for the same reason — so materializing it
    // here would place the group twice. Its level is still read, by
    // `addLinkedTwinPatch` below, and discarded with it; never turned into a clip.
    if (isLinkedAudioHalf(clip)) continue;
    const trackId = isAudioLaneClip(clip)
      ? audioLaneTrack.get(lane)
      : videoLaneTrack.get(lane);
    if (!trackId) continue;

    const sourceIn = toFrames(clip.sourceInFrame);
    const clipId = editor.addClip({
      assetId,
      trackId,
      startFrame,
      durationFrames,
    });
    if (clip.sourceInFrame > 0) {
      // Same source-window derivation as the flat path, so the two cannot drift.
      const window = importedSourceWindow(sourceIn, durationFrames, recoveredSpeed(clip));
      editor.trimClip(clipId, window.inPoint, window.outPoint);
    }
    addAdjustmentPatch(clipId, clip, durationFrames);
    addLinkedTwinPatch(clipId, clip, durationFrames);
    placedClips += 1;
  }

  if (rootPatches.size > 0) {
    editor.applyClipProperties(
      [...rootPatches.keys()],
      'Import FCPXML clip properties',
      (draft) => {
        const patch = rootPatches.get(draft.id);
        if (!patch) return false;
        patch(draft);
        return true;
      },
    );
  }

  interface MaterializedSequence {
    timeline: Timeline;
    placedClips: number;
    titles: number;
    skippedOffline: number;
  }

  const materializeSequence = (sequence: ImportedSequence): MaterializedSequence | null => {
    const ref = sanitizeCompoundTimelineId(sequence.ref);
    if (ref === undefined) return null;
    const localId = localTimelineIdByRef.get(ref);
    if (!localId || !sequenceIsValidAtDepth(ref, depthByRef.get(ref) ?? 1, [])) return null;

    const tracks: Track[] = [];
    const visual = [...new Set(
      sequence.clips.filter((clip) => !isAudioLaneClip(clip)).map(importedLane),
    )].sort((left, right) => left - right);
    const audio = [...new Set(
      sequence.clips.filter(isAudioLaneClip).map(importedLane),
    )].sort((left, right) => left - right);
    const videoTracks = new Map<number, string>();
    const audioTracks = new Map<number, string>();
    for (const [index, lane] of visual.entries()) {
      const id = nanoid();
      videoTracks.set(lane, id);
      tracks.push({
        id,
        name: `Video ${index + 1}`,
        type: 'video',
        locked: false,
        visible: true,
        syncLocked: true,
        order: tracks.length,
      });
    }
    for (const [index, lane] of audio.entries()) {
      const id = nanoid();
      audioTracks.set(lane, id);
      tracks.push({
        id,
        name: `Audio ${index + 1}`,
        type: 'audio',
        locked: false,
        visible: true,
        syncLocked: true,
        order: tracks.length,
      });
    }

    const project = editor.getProject();
    const mediaById = new Map(project.media.map((asset) => [asset.id, asset] as const));
    const clips: Clip[] = [];
    let placed = 0;
    let titleCount = 0;
    let offline = 0;

    const resolveAudioTrack = (clip: Clip): Track => {
      const endFrame = clip.startFrame + clip.durationFrames;
      const available = tracks
        .filter((track) => track.type === 'audio')
        .sort((left, right) => left.order - right.order)
        .find((track) => clips
          .filter((candidate) => candidate.trackId === track.id)
          .every((candidate) => (
            candidate.startFrame + candidate.durationFrames <= clip.startFrame
            || candidate.startFrame >= endFrame
          )));
      if (available) return available;
      const created: Track = {
        id: nanoid(),
        name: `Audio ${tracks.filter((track) => track.type === 'audio').length + 1}`,
        type: 'audio',
        locked: false,
        visible: true,
        syncLocked: true,
        order: tracks.length,
      };
      tracks.push(created);
      return created;
    };

    for (const sourceImported of sequence.clips) {
      const imported = withProjectKeyframeFrames(sourceImported, toFrames);
      const lane = importedLane(imported);
      const startFrame = toFrames(imported.startFrame);
      const durationFrames = Math.max(1, toFrames(imported.durationFrames));
      if (imported.kind === 'title') {
        const trackId = videoTracks.get(lane);
        const text = sanitizeTitleText(imported.text);
        if (!trackId || !text) continue;
        const clip: Clip = {
          id: nanoid(),
          assetId: '__title__',
          type: 'title',
          trackId,
          startFrame,
          durationFrames,
          inPoint: 0,
          outPoint: durationFrames,
          x: 0,
          y: 0,
          width: canvasWidth,
          height: canvasHeight,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          anchorX: 0,
          anchorY: 0,
          volume: 1,
          muted: false,
          label: text,
          text,
          titleSizeRatio: DEFAULT_TITLE_STYLE.sizeRatio,
          titleColor: DEFAULT_TITLE_STYLE.colorHex,
        };
        const adjustment = importedClipPatch(imported, {
          canvasWidth,
          canvasHeight,
          sourceWidth: canvasWidth,
          sourceHeight: canvasHeight,
        });
        if (adjustment) adjustment(clip);
        if (imported.colorHex) clip.titleColor = imported.colorHex;
        if (imported.fontSizePx) clip.titleSizeRatio = imported.fontSizePx / canvasHeight;
        if (imported.fontFamily) clip.titleFontFamily = imported.fontFamily;
        if (imported.alignment) clip.titleAlign = imported.alignment;
        clips.push(clip);
        titleCount += 1;
        continue;
      }

      if (isImportedCompoundClip(imported)) {
        const childRef = sanitizeCompoundTimelineId(imported.compoundSequenceRef);
        const childTimelineId = childRef === undefined
          ? undefined
          : localTimelineIdByRef.get(childRef);
        const trackId = isAudioLaneClip(imported)
          ? audioTracks.get(lane)
          : videoTracks.get(lane);
        if (!childTimelineId || !trackId) continue;
        const clip: Clip = {
          id: nanoid(),
          assetId: COMPOUND_ASSET_ID,
          type: 'compound',
          trackId,
          startFrame,
          durationFrames,
          inPoint: toFrames(imported.sourceInFrame),
          outPoint: toFrames(imported.sourceInFrame) + durationFrames,
          x: 0,
          y: 0,
          width: canvasWidth,
          height: canvasHeight,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          anchorX: 0,
          anchorY: 0,
          volume: 1,
          muted: false,
          label: imported.label,
          compoundTimelineId: childTimelineId,
        };
        const adjustment = importedClipPatch(imported, {
          canvasWidth,
          canvasHeight,
          sourceWidth: canvasWidth,
          sourceHeight: canvasHeight,
        });
        if (adjustment) adjustment(clip);
        clips.push(clip);
        continue;
      }

      const assetId = assetIdByPath.get(imported.assetPath);
      if (!assetId) {
        offline += 1;
        continue;
      }
      // The visual element of a linked A/V group rebuilds the whole pair, so
      // the audio element the exporter wrote for it is redundant here — the
      // flat path drops it for the same reason. Materializing it would give
      // every linked group a second video track and a second pair. Its level is
      // still read, onto the twin `addClip`-equivalent below, and discarded with
      // the element; it is never turned into a clip.
      if (isLinkedAudioHalf(imported)) continue;
      const trackId = isAudioLaneClip(imported)
        ? audioTracks.get(lane)
        : videoTracks.get(lane);
      if (!trackId) continue;
      const asset = mediaById.get(assetId);
      const type: Clip['type'] = asset?.type
        ?? (imported.kind === 'audio' ? 'audio' : 'video');
      const sourceIn = toFrames(imported.sourceInFrame);
      const clip: Clip = {
        id: nanoid(),
        assetId,
        type,
        trackId,
        startFrame,
        durationFrames,
        inPoint: sourceIn,
        outPoint: sourceIn + durationFrames,
        x: 0,
        y: 0,
        width: canvasWidth,
        height: canvasHeight,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        opacity: 1,
        anchorX: 0,
        anchorY: 0,
        volume: 1,
        muted: false,
        label: imported.label,
      };

      if (
        type === 'video'
        && tracks.find((track) => track.id === trackId)?.type === 'video'
        && asset
        && hasEmbeddedAudio(asset)
      ) {
        const audioTrack = resolveAudioTrack(clip);
        const linkGroupId = nanoid();
        const half = linkedAudioHalfFor(imported, sequence.clips);
        // Its OWN half's name, the same rule `linkedTwinLabel` gives the two
        // patched surfaces, and the ONLY mechanism here: this twin is built here
        // and not by `addClip`, so it cannot be left to `linkedTwinPatch` alone.
        // `twinName` is handed to that patch below so its own name contributor
        // stands down and cannot quietly cover for a wrong literal.
        const twinName = linkedTwinLabel(imported, half) ?? imported.label;
        clip.linkGroupId = linkGroupId;
        clips.push(clip);
        const twin: Clip = {
          id: nanoid(),
          assetId,
          type: 'audio',
          trackId: audioTrack.id,
          linkGroupId,
          startFrame,
          durationFrames,
          inPoint: sourceIn,
          outPoint: sourceIn + durationFrames,
          x: 0,
          y: 0,
          width: canvasWidth,
          height: canvasHeight,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          anchorX: 0,
          anchorY: 0,
          volume: 1,
          muted: false,
          label: twinName,
        };
        // The twin is built apart from its visual sibling, so it does not ride
        // the sibling's adjustment pass. Both halves of a link group hold one
        // source window, and a recovered speed scales it on BOTH — leaving the
        // twin unscaled is a state EditorController.setClipSpeed never writes.
        // Its level is its OWN, read off the dropped audio element; the sibling's
        // is not a substitute, because the twin owns its own.
        linkedTwinPatch(imported, half, twinName, durationFrames)?.(twin);
        clips.push(twin);
      } else {
        clips.push(clip);
      }

      const dims = sourceDimsByPath.get(imported.assetPath);
      const adjustment = importedClipPatch(imported, {
        canvasWidth,
        canvasHeight,
        sourceWidth: dims?.width,
        sourceHeight: dims?.height,
      }, durationFrames);
      if (adjustment) adjustment(clip);
      placed += 1;
    }

    return {
      timeline: {
        tracks,
        clips,
        playheadFrame: 0,
        name: cleanImportedTimelineName(sequence.name),
      },
      placedClips: placed,
      titles: titleCount,
      skippedOffline: offline,
    };
  };

  if (localTimelineIdByRef.size > 0) {
    const timelines = { ...(editor.getProject().timelines ?? {}) };
    for (const sequence of plan.sequences ?? []) {
      const ref = sanitizeCompoundTimelineId(sequence.ref);
      const localId = ref === undefined ? undefined : localTimelineIdByRef.get(ref);
      if (!localId) continue;
      const materialized = materializeSequence(sequence);
      if (!materialized) continue;
      timelines[localId] = materialized.timeline;
      placedClips += materialized.placedClips;
      titles += materialized.titles;
      skippedOffline += materialized.skippedOffline;
    }
    editor.adoptProject(
      { ...editor.getProject(), timelines },
      'Import FCPXML nested timelines',
    );
  }

  return {
    placedClips,
    titles,
    tracksCreated: videoLaneTrack.size + audioLaneTrack.size,
    skippedOffline,
  };
}

function settingsHeight(editor: EditorController): number {
  return (editor.getProject() as Project).settings.height;
}
