/**
 * Inspector — properties for the current clip selection.
 *
 * Exposes blend mode (upstream #203), opacity, fades, transitions and the
 * silence-removal controls (upstream PR #426). A single clip is edited directly;
 * a multi-clip selection edits every selected clip in one batched, single-undo
 * operation (upstream PR #419).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/shallow';
import { Clapperboard, Film, Image as ImageIcon, Music2, Pipette } from 'lucide-react';
import { useTimelineStore, type SilenceRemovalOutcome } from '../store/timeline';
import { deferredSelectionIds, primarySelectedClip, selectedRegion } from '../lib/selection';
import { timelineExtent } from '../../shared/editor/edit-points';
import { useProjectStore } from '../store/project';
import { BLEND_MODES, BLEND_MODE_LABELS, type BlendMode } from '../../shared/types/blend-mode';
import { DEFAULT_SILENCE_CONFIG, SILENCE_LIMITS } from '../../shared/audio/silence-detector';
import { useSilenceSettings } from '../hooks/useSilenceSettings';
import { useMediaPanelStore } from '../store/media-panel';
import { evaluateMotion, type MotionEasing } from '../../shared/media/motion';
import {
  SHAPE_KINDS,
  SHAPE_STROKE_WIDTH_MAX,
  sanitizeShapeKind,
} from '../../shared/editor/shape';
import { mergeChromaKey, DEFAULT_CHROMA_KEY_COLOR } from '../../shared/editor/chroma-key';
import {
  TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT,
  TITLE_VARIATION_ITAL_DEFAULT,
  TITLE_VARIATION_SLNT_DEFAULT,
  TITLE_VARIATION_WDTH_DEFAULT,
  TITLE_VARIATION_WDTH_MAX,
  TITLE_VARIATION_WDTH_MIN,
  TITLE_VARIATION_WGHT_DEFAULT,
  TITLE_VARIATION_WGHT_MAX,
  TITLE_VARIATION_WGHT_MIN,
  sanitizeTitleVariationItal,
  sanitizeTitleVariationSlnt,
  sanitizeTitleVariationWdth,
  sanitizeTitleVariationWght,
  titleFootageMatteColor,
  titleShadowOf,
  titleTextAnimationOf,
  titleTextAnimationUsesHighlight,
} from '../../shared/editor/title';
import {
  COLOR_GRADE_LIMITS,
  DEFAULT_COLOR_GRADE,
  sanitizeColorGrade,
  type GradeCurve,
  type GradeWheels,
  type HueCurves,
} from '../../shared/editor/color-grade';
import {
  GRADE_PRESETS,
  GRADE_PRESET_NAME_MAX,
  type GradePreset,
} from '../../shared/editor/grade-preset-store';
import { LUT_INTENSITY_LIMITS, lutRefsEqual, sanitizeLutRef } from '../../shared/editor/lut';
import {
  DEFAULT_CLARITY,
  DEFAULT_GLOW,
  DEFAULT_GRAIN,
  DEFAULT_VIGNETTE,
  EFFECT_LIMITS,
  claritiesEqual,
  effectsOf,
  grainsEqual,
  glowsEqual,
  sanitizeClarity,
  sanitizeGlow,
  sanitizeGrain,
  sanitizeVignette,
  vignettesEqual,
  type Clarity,
  type Glow,
  type Grain,
  type Vignette,
} from '../../shared/editor/effects';
import {
  applyGradePresetTo,
  gradeFromClip,
  resolveGradePresetPropagation,
  shotFromClip,
  type GradePresetPropagateMode,
} from '../lib/grade-preset';
import { clipPresetLink, presetOptionLabel } from '../lib/grade-preset-label';
import { supportsMediaAdjustmentControls } from '../lib/inspector-eligibility';
import {
  hasOpacityTrack,
  nextOpacityTrack,
  opacityPercent,
  removeOpacityKeyframe,
  withOpacityEasing,
} from '../lib/opacity-track';
import {
  titleSizeAt,
  titleSizeEasing,
  titleSizeFrames,
  titleSizeTracksOf,
  withTitleSizeEasing,
  withTitleSizeKeyframe,
  withoutTitleSizeKeyframe,
  writeTitleSizeEdit,
} from '../lib/title-size-track';
import {
  TITLE_BLUR_RADIUS_MAX,
  TITLE_BLUR_RADIUS_MIN,
  TITLE_LINE_SPACING_MAX,
  TITLE_LINE_SPACING_MIN,
  TITLE_SHADOW_BLUR_MAX,
  TITLE_SHADOW_BLUR_MIN,
  TITLE_SHADOW_OFFSET_MAX,
  TITLE_SHADOW_OFFSET_MIN,
  TITLE_SHADOW_OPACITY_MAX,
  TITLE_SHADOW_OPACITY_MIN,
  TITLE_TILT_MAX_DEG,
  TITLE_TILT_MIN_DEG,
  TITLE_TRACKING_MAX,
  TITLE_TRACKING_MIN,
  titleAlignOf,
  titleFillChoiceOf,
  titleFontCaseOf,
  writeTitleAlign,
  writeTitleBlurRadius,
  writeTitleFillMode,
  writeTitleFontCase,
  writeTitleLineSpacing,
  writeTitleShadowBlur,
  writeTitleShadowColor,
  writeTitleShadowEnabled,
  writeTitleShadowOffset,
  writeTitleShadowOpacity,
  writeTitleTextAnimation,
  writeTitleTextAnimationHighlightColor,
  writeTitleTilt,
  writeTitleTracking,
  type TitleFillChoice,
} from '../lib/title-text-controls';
import { curveForEditing } from '../lib/curve-editor';
import { CurveEditor } from './CurveEditor';
import { KeyframeLanes } from './KeyframeLanes';
import { wheelsForEditing } from '../lib/color-wheels';
import { ColorWheels } from './ColorWheels';
import { hueCurvesForEditing } from '../lib/hue-curves';
import { HueCurveEditor } from './HueCurveEditor';
import { TitleAnimationGallery } from './TitleAnimationGallery';
import { useGradePresetsStore } from '../store/grade-presets';
import { useActiveLocale, useTranslation } from '../lib/localization';
import { resolveMessageLocale } from '../../shared/localization/localization';
import { MESSAGES, type MessageKey } from '../../shared/localization/messages';
import {
  COMPRESSOR_LIMITS,
  DEFAULT_COMPRESSOR,
  hasCompressor,
  mergeCompressor,
  normalizeCompressor,
  type CompressorConfig,
} from '../../shared/audio/compressor';
import {
  DEFAULT_NOISE_REDUCTION,
  NOISE_REDUCTION_LIMITS,
  noiseReductionOf,
} from '../../shared/audio/denoise';
import { linearToDb } from '../../shared/audio/normalize';
import type { Clip, MediaAsset } from '../../shared/types/project';
import { mediaAssetInfoRows, mediaAssetProvenance } from '../lib/media-asset-info';
import type { EditorController } from '../../shared/editor/controller';
import {
  ASPECT_PRESETS,
  QUALITY_PRESETS,
  aspectPresetMatches,
  aspectRatioLabel,
  customRatioInput,
  customRatioResolution,
  findAspectPreset,
  findQualityPreset,
  qualityPresetMatches,
  resolutionForQuality,
} from '../../shared/project/aspect-ratio';

export function Inspector() {
  const t = useTranslation();
  // Region-limited: re-render when the selected clips change, not on every
  // project edit. The region is compared shallowly, so a change to an
  // unrelated clip leaves its clip objects untouched and this panel alone.
  // While a marquee drag is live it follows the pre-drag selection, so the
  // panel syncs once at drag end instead of on every mousemove.
  const selectedClips = useTimelineStore(useShallow(selectedRegion));
  const selectedClipIds = useTimelineStore(deferredSelectionIds);
  const setClipBlendMode = useTimelineStore((s) => s.setClipBlendMode);
  const setClipOpacity = useTimelineStore((s) => s.setClipOpacity);
  const setClipFade = useTimelineStore((s) => s.setClipFade);
  const setClipTransition = useTimelineStore((s) => s.setClipTransition);
  const removeSilenceForClip = useTimelineStore((s) => s.removeSilenceForClip);
  const controller = useTimelineStore((s) => s.controller);
  const fps = useTimelineStore((s) => s.project.settings.fps);
  // The empty-selection branch's duration; -1 (never displayed) with a
  // selection, so unrelated edits do not re-render that case either.
  const projectDurationFrames = useTimelineStore((s) =>
    selectedRegion(s).length === 0 ? timelineExtent(s.project.timeline.clips) : -1,
  );
  const projectName = useProjectStore((s) => s.name);
  // Media-library selection (upstream PR #491): with no clip selected, a
  // single selected asset takes the panel over from the project view,
  // matching upstream's clip -> asset -> project precedence.
  const mediaSelectedIds = useMediaPanelStore((s) => s.selection.selectedIds);

  const [silenceStatus, setSilenceStatus] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const clip = primarySelectedClip(selectedClips);

  const handleBlendChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      if (clip) setClipBlendMode(clip.id, e.target.value as BlendMode);
    },
    [clip, setClipBlendMode],
  );

  const handleOpacityChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (clip) setClipOpacity(clip.id, parseInt(e.target.value, 10) / 100);
    },
    [clip, setClipOpacity],
  );

  const handleFadeInChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (clip) setClipFade(clip.id, Math.round(parseFloat(e.target.value || '0') * fps), undefined);
    },
    [clip, setClipFade, fps],
  );

  const handleFadeOutChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (clip) setClipFade(clip.id, undefined, Math.round(parseFloat(e.target.value || '0') * fps));
    },
    [clip, setClipFade, fps],
  );

  const handleTransitionChange = useCallback(
    (type: 'none' | 'wipe' | 'slide', direction: 'left' | 'right' | 'up' | 'down') => {
      if (!clip) return;
      if (type === 'none') {
        setClipTransition(clip.id, null);
      } else {
        const frames = clip.transitionIn?.frames || Math.round(fps); // default 1s
        setClipTransition(clip.id, { type, direction, frames, softness: clip.transitionIn?.softness });
      }
    },
    [clip, setClipTransition, fps],
  );

  const handleRemoveSilence = useCallback(async () => {
    if (!clip) return;
    setWorking(true);
    setSilenceStatus(t('Analyzing audio…'));
    const result = await removeSilenceForClip(clip.id);
    setWorking(false);
    setSilenceStatus(silenceRemovalStatus(result));
  }, [clip, removeSilenceForClip, t]);


  if (!clip) {
    // More than one clip (and not a single linked A/V pair): edit them together.
    if (selectedClipIds.size > 1) {
      return <MultiClipInspector />;
    }

    return (
      <MediaAssetInspector
        assetId={
          selectedClipIds.size === 0 && mediaSelectedIds.length === 1
            ? mediaSelectedIds[0]
            : null
        }
      >
        <div className="flex flex-1 flex-col overflow-y-auto">
          {/* Upstream PR #526: the clapperboard Project Settings header carries
              the duration at the right over one Canvas group, replacing the
              separate Project and Settings blocks. The project Name row stays
              inside Canvas: upstream dropped its Name/Path rows, but Windows
              shows the project name nowhere else. */}
          <ProjectSettingsHeader
            durationLabel={`${(projectDurationFrames / fps).toFixed(1)} s`}
          />
          <ProjectSettingsSection>
            <InspectorValue label={t('Name')} value={projectName} />
          </ProjectSettingsSection>
        </div>
      </MediaAssetInspector>
    );
  }

  const isAudio = clip.type === 'audio';
  const opacityPct = Math.round(clip.opacity * 100);

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      {/* Header */}
      <div className="panel-header flex items-center justify-between px-3">
        <h2 className="text-[11px] font-medium text-text-secondary">
          {t('Inspector')}
        </h2>
        <span className="text-[10px] text-text-muted capitalize">{clip.type}</span>
      </div>

      <div className="space-y-3 px-3 py-3">
        {/* Clip label */}
        <div className="truncate text-xs text-text-primary" title={clip.label || clip.id}>
          {clip.label || clip.id}
        </div>

        <ColorLabelPicker clipId={clip.id} currentColor={clip.color} />

        <GenerationInfo clipId={clip.id} />

        <AssetDescription clipId={clip.id} />

        {!isAudio && (
          <>
            {/* Blend mode */}
            <div className="flex flex-col gap-1">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Blend Mode')}</label>
              <select
                value={clip.blendMode || 'normal'}
                onChange={handleBlendChange}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
              >
                {BLEND_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {BLEND_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </div>

            {/* Opacity */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Opacity')}</label>
                <span className="text-2xs text-text-secondary tabular-nums">{opacityPct}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={opacityPct}
                onChange={handleOpacityChange}
                className="w-full accent-accent"
              />
            </div>

            {/* Transition fades */}
            <div className="flex flex-col gap-1">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Fades (seconds)')}</label>
              <div className="flex gap-2">
                <div className="flex flex-1 flex-col gap-0.5">
                  <span className="text-2xs text-text-muted">{t('In')}</span>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    value={((clip.fadeInFrames ?? 0) / fps).toFixed(1)}
                    onChange={handleFadeInChange}
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                </div>
                <div className="flex flex-1 flex-col gap-0.5">
                  <span className="text-2xs text-text-muted">{t('Out')}</span>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    value={((clip.fadeOutFrames ?? 0) / fps).toFixed(1)}
                    onChange={handleFadeOutChange}
                    className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                </div>
              </div>
            </div>

            {/* Opacity animation track. Sits with the opacity/fades concern but
                is a separate control from the static slider and the fades;
                gated to the decoded-media clips the track can animate. */}
            {supportsMediaAdjustmentControls(clip.type) && (
              <OpacityKeyframeControls clipId={clip.id} />
            )}

            {/* Geometric transition (wipe / slide) */}
            <div className="flex flex-col gap-1">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Transition In')}</label>
              <div className="flex gap-2">
                <select
                  value={clip.transitionIn?.type ?? 'none'}
                  onChange={(e) =>
                    handleTransitionChange(
                      e.target.value as 'none' | 'wipe' | 'slide',
                      clip.transitionIn?.direction ?? 'left',
                    )
                  }
                  className="flex-1 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                >
                  <option value="none">{t('None')}</option>
                  <option value="wipe">{t('Wipe')}</option>
                  <option value="slide">{t('Slide')}</option>
                </select>
                <select
                  value={clip.transitionIn?.direction ?? 'left'}
                  disabled={!clip.transitionIn}
                  onChange={(e) =>
                    handleTransitionChange(
                      clip.transitionIn?.type ?? 'wipe',
                      e.target.value as 'left' | 'right' | 'up' | 'down',
                    )
                  }
                  className="flex-1 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none disabled:opacity-40"
                >
                  <option value="left">{t('From left')}</option>
                  <option value="right">{t('From right')}</option>
                  <option value="up">{t('From top')}</option>
                  <option value="down">{t('From bottom')}</option>
                </select>
              </div>
            </div>

             {/* Shape style (tutorial overlays): kind + stroke/fill only. Media
                 stages below (grade, effects, chroma, edges) operate on
                 decoded frames and do not apply to vector shapes. */}
            {clip.type === 'shape' && (
              <ShapeControls clipId={clip.id} clip={clip} controller={controller} />
            )}

             {/* Title text style (upstream #525/#529/#519/#330/#509): fill
                 mode, blur, tilt, line spacing, tracking, font case,
                 alignment, and the drop shadow group. Each row is one
                 undoable write through lib/title-text-controls.ts. */}
            {clip.type === 'title' && (
              <TitleTextStyleControls clipId={clip.id} clip={clip} controller={controller} />
            )}

            {/* Title color (upstream #530): the color control stays
                available in footage mode, where it sets the stencil matte;
                inverted hides it (upstream showsColorControl). */}
            {clip.type === 'title' && clip.titleFillMode !== 'inverted' && (
              <TitleColorControls clipId={clip.id} clip={clip} controller={controller} />
            )}

             {/* Variable-font axes (upstream issue #50): mechanical sliders
                 only — one undo step per change, default clears the field so
                 presence always means non-default (the bake-routing rule). */}
            {clip.type === 'title' && (
              <TitleVariationControls clipId={clip.id} clip={clip} controller={controller} />
            )}

             {/* Paired Size keyframes (upstream #535-541's Inspector Size row):
                 one scalar size written to both scale axes as one undo step. */}
            {clip.type === 'title' && <TitleSizeKeyframeControls clipId={clip.id} />}

            {/* Title text animation (upstream #524's TextAnimateTab surface):
                the CaptionPresetGallery cells plus the per-word highlight
                color row, each selection one undoable shared-patch write. */}
            {clip.type === 'title' && (
              <TitleAnimationControls clipId={clip.id} clip={clip} controller={controller} />
            )}

             {/* Media stages below (grade, effects, chroma, edges) operate on
                 decoded frames. Title, shape, and compound clips use separate
                 render paths and bypass them; generated clips stay eligible. */}
            {supportsMediaAdjustmentControls(clip.type) && (
              <>
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={clip.invertColors ?? false}
                  onChange={(e) => {
                    if (clip) {
                      controller.applyClipProperties([clip.id], 'Invert colors', (draft) => {
                        if (e.target.checked) draft.invertColors = true;
                        else delete draft.invertColors;
                        return true;
                      });
                    }
                  }}
                  className="accent-[var(--color-accent)]"
                />
                <span className="text-2xs text-text-muted uppercase tracking-wide">{t('Invert Colors')}</span>
              </label>
            </div>

            {/* Color grade + named presets (upstream #157, stack from R4) */}
            <ColorGradeControls clipId={clip.id} clip={clip} controller={controller} />

            {/* Effects subgroups (upstream #157: blur, vignette, grain, glow) */}
            <EffectsControls clipId={clip.id} clip={clip} controller={controller} />

            {/* Chroma key (upstream issue #97) */}
            <ChromaKeyControls clipId={clip.id} chromaKey={clip.chromaKey} controller={controller} />

            {/* Edge rounding & softness (upstream PR #369) */}
            {(() => {
              const roundingPct = Math.round((clip.edgeRounding ?? 0) * 100);
              const softnessPct = Math.round((clip.edgeSoftness ?? 0) * 100);
              return (
                <div className="flex flex-col gap-2 pt-1">
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Edge Rounding')}</label>
                      <span className="text-2xs text-text-secondary tabular-nums">{roundingPct}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={roundingPct}
                      onChange={(e) => {
                        if (clip) {
                          const v = Number(e.target.value) / 100;
                          controller.applyClipProperties([clip.id], 'Edge rounding', (draft) => {
                            if (v > 0) draft.edgeRounding = v;
                            else delete draft.edgeRounding;
                            return true;
                          });
                        }
                      }}
                      className="w-full accent-accent"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Edge Softness')}</label>
                      <span className="text-2xs text-text-secondary tabular-nums">{softnessPct}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={softnessPct}
                      onChange={(e) => {
                        if (clip) {
                          const v = Number(e.target.value) / 100;
                          controller.applyClipProperties([clip.id], 'Edge softness', (draft) => {
                            if (v > 0) draft.edgeSoftness = v;
                            else delete draft.edgeSoftness;
                            return true;
                          });
                        }
                      }}
                      className="w-full accent-accent"
                    />
                  </div>
                </div>
              );
            })()}
              </>
            )}
          </>
        )}

        {isAudio && (
          <>
            <p className="text-2xs text-text-muted">
              {t("Audio clip — compositing properties don't apply.")}
            </p>
            <EqControls clipId={clip.id} clip={clip} />
            <CompressorControls clipId={clip.id} clip={clip} />
            <NoiseReductionControls clipId={clip.id} clip={clip} />
            <VolumeKeyframeControls clipId={clip.id} />
          </>
        )}

        {(clip.type === 'video' || clip.type === 'image' || clip.type === 'shape') && (
          <MotionControls clipId={clip.id} />
        )}

        {/* Keyframe lanes: the compact visual summary of every active track on
            the clip (motion axes, opacity, volume). Select-only in this slice;
            edits stay in the controls above. Renders nothing without tracks. */}
        <KeyframeLanes key={clip.id} clipId={clip.id} />

        {/* Audio tools — available for audio and video clips (both can carry sound). */}
        {clip.type !== 'image' && clip.type !== 'title' && clip.type !== 'shape' && (
          <SilenceRemovalControls
            onRemove={handleRemoveSilence}
            working={working}
            status={silenceStatus}
          />
        )}
      </div>
    </div>
  );
}

/**
 * The one status line under "Remove Silence".
 *
 * The detector reads the whole asset while the clip shows a trimmed part of it,
 * so a detected span with no overlap in the clip is omitted rather than clamped
 * to the nearest edge (upstream PR #426). Reporting that as "No silence found."
 * would be a false statement about the user's own audio, so a span that was
 * found and left in place is named as such: how many were found, how many were
 * removed, and why the rest produced no cut. Nothing found is still the plain
 * "no silence" line.
 */
export function silenceRemovalStatus(result: SilenceRemovalOutcome): string {
  if (result.error) return result.error;
  const outsideClip = result.omitted?.['outside-clip'] ?? 0;
  const invalid = result.omitted?.['invalid-range'] ?? 0;
  const omitted = outsideClip + invalid;
  if (omitted === 0) {
    return result.removed === 0
      ? 'No silence found.'
      : `Removed ${result.removed} silent gap${result.removed === 1 ? '' : 's'}.`;
  }
  const found = result.removed + omitted;
  const gaps = `silent gap${found === 1 ? '' : 's'}`;
  const why = [
    ...(outsideClip > 0 ? [`${outsideClip} outside this clip's trimmed window`] : []),
    ...(invalid > 0 ? [`${invalid} with invalid timings`] : []),
  ].join(', ');
  return result.removed === 0
    ? `Found ${found} ${gaps} in this audio, but removed none: ${why}.`
    : `Removed ${result.removed} of ${found} ${gaps}: ${why}.`;
}

/**
 * Color grade + named presets (upstream #157).
 *
 * The grade fields (exposure/temperature/tint/vibrance/highlights/shadows/
 * blacks/whites/brightness/contrast/saturation/hue) were rendered by both preview and export since R4 but had no way to be set
 * from the UI —
 * only the model knew them. Each slider writes one field through `applyClipProperties`
 * as one undo step and removes the field at its default, so a neutral clip
 * still reads as ungraded everywhere (`hasColorGrade`). Presets apply the
 * whole grade at once; the built-in list and the user's own saved looks share
 * one picker, and a saved look can be deleted from the same row. A saved look
 * also carries the clip's curves, while a built-in look leaves the clip's own
 * curves untouched (see `lib/grade-preset`).
 *
 * "Save current as preset…" stores the whole look, not just the grade: the
 * clip's effects ride along with the grade, and its current static framing
 * (position, scale, rotation, opacity, crop) is captured as a normalized shot
 * sibling so the saved name is portable across project sizes. Such a row is
 * marked "· grade + framing" in the picker, because applying it reframes the
 * clip as well as recoloring it. Motion tracks are deliberately not captured
 * and keep winning over the static values. Both halves land in one
 * `applyClipProperties` call, so applying a preset is a single undo step.
 *
 * Applying a saved preset also records `Clip.gradePresetId` in that same step,
 * and the row then shows which preset the clip uses. That link is metadata
 * only: a later manual grade edit makes it stale, and drift is deliberately
 * not detected or repaired, so the note never claims the clip still matches.
 * A link whose preset was deleted degrades to a quiet "Preset no longer
 * exists" with the same "Clear link" action — the clip's look is untouched
 * either way. Clearing the link is one undo step that leaves the grade and
 * framing exactly as they are.
 *
 * The tone-curve editor at the bottom writes the clip's `curves` field through
 * the same sanitize-then-apply path, so a curve drag is one undo step and an
 * all-identity curve clears the field like a neutral slider does. The color
 * wheels below it work the same way over the clip's `wheels` field: pad drags
 * and master changes commit once per gesture. The hue-curves editor below the
 * wheels works the same way over `hueCurves`, with the cyclic eval wrapping
 * the drawn stroke across the 0/1 seam.
 */
/**
 * The grade block's apply step: resolve the opt-in propagation, then write the
 * snapshot to the whole covered set in one undo step.
 *
 * Split out of the component so the wiring can be exercised without a DOM
 * event. With no modes the cover is exactly the one clip the user is looking
 * at, so an unticked apply is byte-for-byte the previous single-clip apply. A
 * covered clip that cannot be written refuses the whole call and leaves the
 * project untouched rather than leaving the look half applied.
 */
export function applyPresetWithPropagation(
  controller: EditorController,
  clipId: string,
  preset: GradePreset,
  linkPreset: boolean,
  modes: readonly GradePresetPropagateMode[],
): { ok: true; clipIds: string[] } | { ok: false; error: string } {
  const cover = resolveGradePresetPropagation(
    controller,
    [clipId],
    modes,
    (clip) => supportsMediaAdjustmentControls(clip.type),
  );
  if (!cover.ok) return { ok: false, error: cover.error };
  applyGradePresetTo(controller, cover.cover.clipIds, preset, linkPreset);
  return { ok: true, clipIds: cover.cover.clipIds };
}

export function ColorGradeControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  const userPresets = useGradePresetsStore((state) => state.presets);
  const saveUserPreset = useGradePresetsStore((state) => state.save);
  const removeUserPreset = useGradePresetsStore((state) => state.remove);
  const [lastPresetId, setLastPresetId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [saveError, setSaveError] = useState('');
  // Propagation is a per-apply choice, never a remembered default: both boxes
  // start unchecked so a preset never leaves the clip the user is looking at.
  const [propagateLinked, setPropagateLinked] = useState(false);
  const [propagateSyncLock, setPropagateSyncLock] = useState(false);
  const [applyError, setApplyError] = useState('');

  // Normalized shot capture needs the project canvas (position is a fraction of
  // it), so the saved look travels with the project size.
  const canvas = useTimelineStore((s) => s.project.settings);

  // Slider values plus the clip's curves, which is also what "Save current as
  // preset…" stores (`lib/grade-preset`: identity curves are omitted).
  const current = gradeFromClip(clip);
  const graded =
    clip.brightness !== undefined
    || clip.contrast !== undefined
    || clip.saturation !== undefined
    || clip.hueRotation !== undefined
    || clip.exposure !== undefined
    || clip.temperature !== undefined
    || clip.tint !== undefined
    || clip.vibrance !== undefined
    || clip.highlights !== undefined
    || clip.shadows !== undefined
    || clip.blacks !== undefined
    || clip.whites !== undefined
    || clip.curves !== undefined
    || clip.wheels !== undefined
    || clip.hueCurves !== undefined
    || clip.lut !== undefined;

  const setField = (field: keyof typeof COLOR_GRADE_LIMITS, value: number) => {
    const sanitized = sanitizeColorGrade({ [field]: value });
    if (sanitized[field] === undefined) return;
    controller.applyClipProperties([clipId], 'Color grade', (draft) => {
      if (sanitized[field] === DEFAULT_COLOR_GRADE[field]) delete draft[field];
      else draft[field] = sanitized[field];
      return true;
    });
  };

  // The curve editor commits one whole curve per gesture. `sanitizeColorGrade`
  // canonicalizes it back to no field at all once every channel is identity,
  // which is what keeps a cleared curve out of `hasColorGrade`.
  const setCurves = (next: GradeCurve, label: string) => {
    const sanitized = sanitizeColorGrade({ curves: next });
    controller.applyClipProperties([clipId], label, (draft) => {
      if (sanitized.curves) draft.curves = sanitized.curves;
      else delete draft.curves;
      return true;
    });
  };

  // The wheels editor commits one whole wheels per gesture, same shape: an
  // all-identity wheels deletes the field so a cleared wheels leaves no
  // grading behind.
  const setWheels = (next: GradeWheels, label: string) => {
    const sanitized = sanitizeColorGrade({ wheels: next });
    controller.applyClipProperties([clipId], label, (draft) => {
      if (sanitized.wheels) draft.wheels = sanitized.wheels;
      else delete draft.wheels;
      return true;
    });
  };

  // The hue-curves editor commits one whole channel set per gesture, same
  // shape: all-neutral channels delete the field so cleared hue curves leave
  // no grading behind.
  const setHueCurves = (next: HueCurves, label: string) => {
    const sanitized = sanitizeColorGrade({ hueCurves: next });
    controller.applyClipProperties([clipId], label, (draft) => {
      if (sanitized.hueCurves) draft.hueCurves = sanitized.hueCurves;
      else delete draft.hueCurves;
      return true;
    });
  };

  // Applying a saved preset records the link on the clip in the same single
  // undo step as the grade/shot. A built-in is not a saved named preset, so it
  // clears the link rather than recording one (same contract as the agent's
  // apply_grade_preset linkPreset flag). Propagation adds the ticked relations
  // to the same batch, so a pushed apply is still one undo step.
  const applyPreset = (preset: GradePreset) => {
    const isUserPreset = userPresets.some((candidate) => candidate.id === preset.id);
    const modes: GradePresetPropagateMode[] = [
      ...(propagateLinked ? ['linked' as const] : []),
      ...(propagateSyncLock ? ['syncLock' as const] : []),
    ];
    const result = applyPresetWithPropagation(controller, clipId, preset, isUserPreset, modes);
    if (!result.ok) {
      setApplyError(result.error);
      return;
    }
    setApplyError('');
    setLastPresetId(preset.id);
  };

  // Which saved look this clip is linked to. Drift after a hand edit is not
  // detected (deliberate), so this only says the link exists, not that the clip
  // still matches the preset.
  const linked = clipPresetLink(clip, userPresets);

  const clearPresetLink = () => {
    // One undo step: drop the link and leave the grade/shot exactly as they
    // are, matching every other single-field edit in this block.
    controller.applyClipProperties([clipId], 'Clear grade preset link', (draft) => {
      delete draft.gradePresetId;
      return true;
    });
  };

  const lastUserPreset = lastPresetId
    ? userPresets.find((preset) => preset.id === lastPresetId) ?? null
    : null;

  const commitSave = async () => {
    // Save the whole look, not just the grade (upstream #157): the clip's
    // current static framing travels with it as a normalized shot sibling, so
    // applying the preset reframes the target as well as recoloring it. Motion
    // tracks stay out of the payload and keep winning over the static values.
    const shot = shotFromClip(clip, canvas);
    const stored = await saveUserPreset(presetName, { ...current }, shot);
    if (!stored) {
      // The async store returns null for a refused or failed save; the
      // repository owns the reason, so name the class of refusals here.
      setSaveError(
        t('Could not save — enter a name (max {max} characters) that is not already used.', { max: GRADE_PRESET_NAME_MAX }),
      );
      return;
    }
    setLastPresetId(stored.id);
    setSaving(false);
    setPresetName('');
    setSaveError('');
  };

  const removeLastPreset = async () => {
    if (!lastUserPreset) return;
    if (await removeUserPreset(lastUserPreset.id)) {
      setLastPresetId(null);
      setSaveError('');
      return;
    }
    setSaveError(t('Could not delete “{label}”.', { label: lastUserPreset.label }));
  };

  const reset = () => {
    controller.applyClipProperties([clipId], 'Reset color grade', (draft) => {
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
      delete draft.curves;
      delete draft.wheels;
      delete draft.hueCurves;
      delete draft.lut;
      return true;
    });
  };

  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1" data-color-grade>
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">{t('Color Grade')}</label>
        {graded && (
          <button
            onClick={reset}
            className="text-2xs text-text-muted underline decoration-dotted transition hover:text-text-secondary"
          >
            {t('Reset')}
          </button>
        )}
      </div>

      <select
        value=""
        onChange={(event) => {
          const preset = [...GRADE_PRESETS, ...userPresets]
            .find((candidate) => candidate.id === event.target.value);
          if (preset) applyPreset(preset);
        }}
        aria-label={t('Apply grade preset')}
        data-grade-preset
        className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
      >
        <option value="" disabled>
          {t('Apply a preset…')}
        </option>
        <optgroup label={t('Built-in')}>
          {GRADE_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </optgroup>
        {userPresets.length > 0 && (
          <optgroup label={t('My presets')}>
            {userPresets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {presetOptionLabel(preset)}
              </option>
            ))}
          </optgroup>
        )}
      </select>

      {/* Opt-in push, never a default: the boxes read "also" so the extra
          clips are the user's explicit choice for this apply. */}
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={propagateLinked}
            onChange={(event) => setPropagateLinked(event.target.checked)}
            data-grade-preset-propagate="linked"
            aria-label={t('Also apply to linked clips')}
            className="accent-[var(--color-accent)]"
          />
          <span className="text-2xs uppercase tracking-wide text-text-muted">{t('Also linked clips')}</span>
        </label>
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={propagateSyncLock}
            onChange={(event) => setPropagateSyncLock(event.target.checked)}
            data-grade-preset-propagate="syncLock"
            aria-label={t('Also apply to sync-locked tracks')}
            className="accent-[var(--color-accent)]"
          />
          <span className="text-2xs uppercase tracking-wide text-text-muted">{t('Also sync-locked tracks')}</span>
        </label>
      </div>
      {applyError && (
        <p className="text-[9px] text-red-400" data-grade-preset-propagate-error>{applyError}</p>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            setSaving((value) => !value);
            setSaveError('');
          }}
          data-grade-preset-save
          title={t("Saves the clip's color grade, effects, and current framing (position, scale, rotation, opacity, crop) under one name")}
          className="rounded border border-surface-4 px-1.5 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 hover:text-text-primary"
        >
          {t('Save current as preset…')}
        </button>
        {lastUserPreset && (
          <button
            type="button"
            onClick={() => void removeLastPreset()}
            data-grade-preset-delete
            className="rounded px-1.5 py-0.5 text-[9px] text-red-400 hover:bg-red-500/10"
          >
            {t('Delete “{label}”', { label: lastUserPreset.label })}
          </button>
        )}
        {/* Which saved look this clip is linked to (#157). Plain, factual, and
            truncating so a long name cannot push the row wider. */}
        {linked.kind !== 'none' && (
          <span
            className="flex min-w-0 items-baseline gap-1 text-[9px] text-text-muted"
            data-grade-preset-link
            title={
              linked.kind === 'linked'
                ? t('Linked to “{label}” — manual grade edits since then are not tracked', { label: linked.label })
                : t('This clip points at a saved preset that no longer exists')
            }
          >
            <span className="min-w-0 truncate">
              {linked.kind === 'linked' ? t('Using “{label}”', { label: linked.label }) : t('Preset no longer exists')}
            </span>
            <button
              type="button"
              onClick={clearPresetLink}
              data-grade-preset-unlink
              className="shrink-0 rounded px-1 py-0.5 text-[9px] text-text-secondary underline decoration-dotted hover:text-text-primary"
            >
              {t('Clear link')}
            </button>
          </span>
        )}
      </div>
      {saving && (
        <div className="flex items-center gap-1.5">
          <input
            value={presetName}
            onChange={(event) => setPresetName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void commitSave();
              if (event.key === 'Escape') setSaving(false);
            }}
            placeholder={t('Preset name')}
            maxLength={GRADE_PRESET_NAME_MAX}
            autoFocus
            aria-label={t('New grade preset name')}
            className="min-w-0 flex-1 rounded border border-surface-3 bg-surface-2 px-1.5 py-0.5 text-[10px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
          />
          <button
            type="button"
            onClick={commitSave}
            className="rounded bg-accent px-1.5 py-0.5 text-[9px] font-medium text-surface-0 hover:bg-accent-hover"
          >
            {t('Save')}
          </button>
        </div>
      )}
      {saveError && <p className="text-[9px] text-red-400">{saveError}</p>}

      <GradeSlider
        label="Exposure"
        value={current.exposure}
        min={COLOR_GRADE_LIMITS.exposure.min}
        max={COLOR_GRADE_LIMITS.exposure.max}
        step={0.1}
        format={(value) => `${value > 0 ? '+' : ''}${value.toFixed(1)} EV`}
        onChange={(value) => setField('exposure', value)}
      />
      <GradeSlider
        label="Temperature"
        value={current.temperature}
        min={COLOR_GRADE_LIMITS.temperature.min}
        max={COLOR_GRADE_LIMITS.temperature.max}
        step={50}
        format={(value) => `${Math.round(value)} K`}
        onChange={(value) => setField('temperature', value)}
      />
      <GradeSlider
        label="Tint"
        value={current.tint}
        min={COLOR_GRADE_LIMITS.tint.min}
        max={COLOR_GRADE_LIMITS.tint.max}
        step={1}
        format={(value) => `${value > 0 ? '+' : ''}${value}`}
        onChange={(value) => setField('tint', value)}
      />
      <GradeSlider
        label="Vibrance"
        value={current.vibrance}
        min={COLOR_GRADE_LIMITS.vibrance.min}
        max={COLOR_GRADE_LIMITS.vibrance.max}
        step={0.05}
        format={(value) => (value === 0 ? '0' : `${value > 0 ? '+' : ''}${value.toFixed(2)}`)}
        onChange={(value) => setField('vibrance', value)}
      />
      <GradeSlider
        label="Highlights"
        value={current.highlights}
        min={COLOR_GRADE_LIMITS.highlights.min}
        max={COLOR_GRADE_LIMITS.highlights.max}
        step={0.05}
        format={(value) => (value === 0 ? '0' : `${value > 0 ? '+' : ''}${value.toFixed(2)}`)}
        onChange={(value) => setField('highlights', value)}
      />
      <GradeSlider
        label="Shadows"
        value={current.shadows}
        min={COLOR_GRADE_LIMITS.shadows.min}
        max={COLOR_GRADE_LIMITS.shadows.max}
        step={0.05}
        format={(value) => (value === 0 ? '0' : `${value > 0 ? '+' : ''}${value.toFixed(2)}`)}
        onChange={(value) => setField('shadows', value)}
      />
      <GradeSlider
        label="Blacks"
        value={current.blacks}
        min={COLOR_GRADE_LIMITS.blacks.min}
        max={COLOR_GRADE_LIMITS.blacks.max}
        step={0.05}
        format={(value) => (value === 0 ? '0' : `${value > 0 ? '+' : ''}${value.toFixed(2)}`)}
        onChange={(value) => setField('blacks', value)}
      />
      <GradeSlider
        label="Whites"
        value={current.whites}
        min={COLOR_GRADE_LIMITS.whites.min}
        max={COLOR_GRADE_LIMITS.whites.max}
        step={0.05}
        format={(value) => (value === 0 ? '0' : `${value > 0 ? '+' : ''}${value.toFixed(2)}`)}
        onChange={(value) => setField('whites', value)}
      />
      <GradeSlider
        label="Brightness"
        value={current.brightness}
        min={COLOR_GRADE_LIMITS.brightness.min}
        max={COLOR_GRADE_LIMITS.brightness.max}
        step={0.01}
        format={(value) => `${Math.round(value * 100)}%`}
        onChange={(value) => setField('brightness', value)}
      />
      <GradeSlider
        label="Contrast"
        value={current.contrast}
        min={COLOR_GRADE_LIMITS.contrast.min}
        max={COLOR_GRADE_LIMITS.contrast.max}
        step={0.01}
        format={(value) => `${value.toFixed(2)}×`}
        onChange={(value) => setField('contrast', value)}
      />
      <GradeSlider
        label="Saturation"
        value={current.saturation}
        min={COLOR_GRADE_LIMITS.saturation.min}
        max={COLOR_GRADE_LIMITS.saturation.max}
        step={0.01}
        format={(value) => `${value.toFixed(2)}×`}
        onChange={(value) => setField('saturation', value)}
      />
      <GradeSlider
        label="Hue"
        value={current.hueRotation}
        min={COLOR_GRADE_LIMITS.hueRotation.min}
        max={COLOR_GRADE_LIMITS.hueRotation.max}
        step={1}
        format={(value) => `${Math.round(value)}°`}
        onChange={(value) => setField('hueRotation', value)}
      />

      <CurveEditor curve={curveForEditing(clip.curves)} onCommit={setCurves} />

      <ColorWheels wheels={wheelsForEditing(clip.wheels)} onCommit={setWheels} />

      <HueCurveEditor curves={hueCurvesForEditing(clip.hueCurves)} onCommit={setHueCurves} />

      <LutControls clipId={clipId} clip={clip} controller={controller} />
    </div>
  );
}

/**
 * .cube LUT row (upstream #157 LUTs).
 *
 * Mechanical only, from existing patterns: the file button copies the preset
 * picker's bordered style and shows the chosen file's name (upstream's file
 * row shows the last path component the same way), the intensity control is
 * the shared GradeSlider below, and Remove copies the preset delete button's
 * red style. Every write goes through `applyClipProperties` as one undo
 * step; choosing a file keeps the current intensity (upstream's picker only
 * writes the path), and an intensity identical to the stored one writes
 * nothing, so scrubbing back to the start adds no history.
 *
 * A stored path whose file went missing diagnoses here (the main-process
 * validate IPC names the reason) while preview and export skip that stage.
 */
function LutControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  const lut = sanitizeLutRef(clip.lut);
  const [notice, setNotice] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);

  useEffect(() => {
    if (!clip.lut?.path) {
      setNotice(null);
      return;
    }
    let cancelled = false;
    const api = (window as unknown as { palmier?: { media?: {
      validateLut?: (path: string) => Promise<unknown>;
    } } }).palmier?.media;
    if (!api?.validateLut) {
      setNotice(null);
      return;
    }
    api.validateLut(clip.lut.path)
      .then((result) => {
        if (cancelled) return;
        const res = result as { valid?: boolean; error?: unknown };
        setNotice(res.valid ? null : (typeof res.error === 'string' ? res.error : t('LUT file is missing or invalid.')));
      })
      .catch(() => {
        if (!cancelled) setNotice(t('LUT file could not be checked.'));
      });
    return () => {
      cancelled = true;
    };
  }, [clip.lut?.path]);

  const fileName = lut?.path.split(/[\\/]/).pop() ?? null;

  const choose = async () => {
    const api = (window as unknown as { palmier?: { media?: {
      chooseLut?: () => Promise<unknown>;
    } } }).palmier?.media;
    if (!api?.chooseLut || choosing) return;
    setChoosing(true);
    try {
      const result = await api.chooseLut() as {
        success?: boolean; canceled?: boolean; lut?: unknown; error?: unknown;
      };
      if (!result?.success || !result.lut) {
        if (result && !result.canceled && typeof result.error === 'string') setNotice(result.error);
        return;
      }
      const sanitized = sanitizeLutRef(result.lut);
      if (!sanitized) {
        setNotice(t('That file is not a usable .cube LUT.'));
        return;
      }
      const existingIntensity = sanitizeLutRef(clip.lut)?.intensity;
      const next = existingIntensity !== undefined
        ? { ...sanitized, intensity: existingIntensity }
        : sanitized;
      if (lutRefsEqual(next, clip.lut)) return;
      setNotice(null);
      controller.applyClipProperties([clipId], 'Apply LUT', (draft) => {
        draft.lut = next;
        return true;
      });
    } finally {
      setChoosing(false);
    }
  };

  const setIntensity = (value: number) => {
    const clamped = Math.min(LUT_INTENSITY_LIMITS.max, Math.max(LUT_INTENSITY_LIMITS.min, value));
    controller.applyClipProperties([clipId], 'Change LUT intensity', (draft) => {
      const existing = sanitizeLutRef(draft.lut);
      if (!existing) return true;
      const next = { ...existing, intensity: clamped };
      if (lutRefsEqual(next, draft.lut)) return true;
      draft.lut = next;
      return true;
    });
  };

  const remove = () => {
    controller.applyClipProperties([clipId], 'Remove LUT', (draft) => {
      delete draft.lut;
      return true;
    });
  };

  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1" data-lut>
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">{t('LUT')}</label>
        {lut && (
          <button
            type="button"
            onClick={remove}
            data-lut-remove
            className="rounded px-1.5 py-0.5 text-[9px] text-red-400 hover:bg-red-500/10"
          >
            {t('Remove')}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={choose}
        disabled={choosing}
        aria-label={t('Choose LUT file')}
        data-lut-choose
        title={lut?.path ?? t('Choose a .cube LUT file')}
        className="w-full truncate rounded border border-surface-3 bg-surface-2 px-2 py-1 text-left text-xs text-text-primary focus:border-accent focus:outline-none disabled:opacity-60"
      >
        {fileName ?? t('Choose .cube…')}
      </button>
      {lut && (
        <GradeSlider
          label="Intensity"
          value={lut.intensity}
          min={LUT_INTENSITY_LIMITS.min}
          max={LUT_INTENSITY_LIMITS.max}
          step={0.01}
          format={(value) => `${Math.round(value * 100)}%`}
          onChange={setIntensity}
        />
      )}
      {notice && <p className="text-[9px] text-red-400">{notice}</p>}
    </div>
  );
}

/**
 * Effects subgroups (upstream #157: Detail, Blur, Vignette, Film Grain,
 * Glow — only the shippable stages, see `shared/editor/effects.ts`).
 *
 * Mechanical only: every row is the shared GradeSlider below, writing one
 * field through `applyClipProperties` as one undo step. A slider moved off
 * identity creates the stage filled with registry defaults (upstream's
 * upsert rule); steering every component back to default prunes the field,
 * so a cleared effect leaves no grading behind. An identical write assigns
 * nothing, so scrubbing back to the start adds no history.
 */
function EffectsControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  const effected = effectsOf(clip) !== null;

  const setBlur = (value: number) => {
    controller.applyClipProperties([clipId], 'Blur', (draft) => {
      if (value === EFFECT_LIMITS.blurRadius.min) delete draft.blurRadius;
      else draft.blurRadius = value;
      return true;
    });
  };

  const setClarity = (patch: Partial<Clarity>) => {
    controller.applyClipProperties([clipId], 'Clarity', (draft) => {
      const merged = { ...(sanitizeClarity(draft.clarity) ?? { ...DEFAULT_CLARITY }), ...patch };
      const next = sanitizeClarity(merged);
      if (claritiesEqual(next, draft.clarity)) return true;
      if (next) draft.clarity = next;
      else delete draft.clarity;
      return true;
    });
  };

  const setVignette = (patch: Partial<Vignette>) => {
    controller.applyClipProperties([clipId], 'Vignette', (draft) => {
      const merged = { ...(sanitizeVignette(draft.vignette) ?? { ...DEFAULT_VIGNETTE }), ...patch };
      const next = sanitizeVignette(merged);
      if (vignettesEqual(next, draft.vignette)) return true;
      if (next) draft.vignette = next;
      else delete draft.vignette;
      return true;
    });
  };

  const setGrain = (patch: Partial<Grain>) => {
    controller.applyClipProperties([clipId], 'Film grain', (draft) => {
      const merged = { ...(sanitizeGrain(draft.grain) ?? { ...DEFAULT_GRAIN }), ...patch };
      const next = sanitizeGrain(merged);
      if (grainsEqual(next, draft.grain)) return true;
      if (next) draft.grain = next;
      else delete draft.grain;
      return true;
    });
  };

  const setGlow = (patch: Partial<Glow>) => {
    controller.applyClipProperties([clipId], 'Glow', (draft) => {
      const merged = { ...(sanitizeGlow(draft.glow) ?? { ...DEFAULT_GLOW }), ...patch };
      const next = sanitizeGlow(merged);
      if (glowsEqual(next, draft.glow)) return true;
      if (next) draft.glow = next;
      else delete draft.glow;
      return true;
    });
  };

  const reset = () => {
    controller.applyClipProperties([clipId], 'Reset effects', (draft) => {
      delete draft.blurRadius;
      delete draft.clarity;
      delete draft.vignette;
      delete draft.grain;
      delete draft.glow;
      return true;
    });
  };

  const clarity = sanitizeClarity(clip.clarity) ?? { ...DEFAULT_CLARITY };
  const vignette = sanitizeVignette(clip.vignette) ?? { ...DEFAULT_VIGNETTE };
  const grain = sanitizeGrain(clip.grain) ?? { ...DEFAULT_GRAIN };
  const glow = sanitizeGlow(clip.glow) ?? { ...DEFAULT_GLOW };
  const percent = (value: number): string => `${Math.round(value * 100)}%`;
  const signedPercent = (value: number): string => (value === 0 ? '0' : `${value > 0 ? '+' : ''}${Math.round(value * 100)}%`);
  const px = (value: number): string => `${Math.round(value)}px`;

  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1" data-effects>
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">{t('Effects')}</label>
        {effected && (
          <button
            onClick={reset}
            className="text-2xs text-text-muted underline decoration-dotted transition hover:text-text-secondary"
          >
            {t('Reset')}
          </button>
        )}
      </div>
      <GradeSlider
        label="Blur"
        value={clip.blurRadius ?? EFFECT_LIMITS.blurRadius.min}
        min={EFFECT_LIMITS.blurRadius.min}
        max={EFFECT_LIMITS.blurRadius.max}
        step={1}
        format={px}
        onChange={setBlur}
      />
      <GradeSlider
        label="Clarity"
        value={clarity.clarity}
        min={EFFECT_LIMITS.clarity.clarity.min}
        max={EFFECT_LIMITS.clarity.clarity.max}
        step={0.05}
        format={signedPercent}
        onChange={(value) => setClarity({ clarity: value })}
      />
      <GradeSlider
        label="Dehaze"
        value={clarity.dehaze}
        min={EFFECT_LIMITS.clarity.dehaze.min}
        max={EFFECT_LIMITS.clarity.dehaze.max}
        step={0.05}
        format={signedPercent}
        onChange={(value) => setClarity({ dehaze: value })}
      />
      <GradeSlider
        label="Vignette amount"
        value={vignette.amount}
        min={EFFECT_LIMITS.vignette.amount.min}
        max={EFFECT_LIMITS.vignette.amount.max}
        step={0.05}
        format={signedPercent}
        onChange={(value) => setVignette({ amount: value })}
      />
      <GradeSlider
        label="Vignette midpoint"
        value={vignette.midpoint}
        min={EFFECT_LIMITS.vignette.midpoint.min}
        max={EFFECT_LIMITS.vignette.midpoint.max}
        step={0.05}
        format={percent}
        onChange={(value) => setVignette({ midpoint: value })}
      />
      <GradeSlider
        label="Vignette roundness"
        value={vignette.roundness}
        min={EFFECT_LIMITS.vignette.roundness.min}
        max={EFFECT_LIMITS.vignette.roundness.max}
        step={0.05}
        format={signedPercent}
        onChange={(value) => setVignette({ roundness: value })}
      />
      <GradeSlider
        label="Vignette feather"
        value={vignette.feather}
        min={EFFECT_LIMITS.vignette.feather.min}
        max={EFFECT_LIMITS.vignette.feather.max}
        step={0.05}
        format={percent}
        onChange={(value) => setVignette({ feather: value })}
      />
      <GradeSlider
        label="Grain amount"
        value={grain.amount}
        min={EFFECT_LIMITS.grain.amount.min}
        max={EFFECT_LIMITS.grain.amount.max}
        step={0.05}
        format={percent}
        onChange={(value) => setGrain({ amount: value })}
      />
      <GradeSlider
        label="Grain size"
        value={grain.size}
        min={EFFECT_LIMITS.grain.size.min}
        max={EFFECT_LIMITS.grain.size.max}
        step={0.1}
        format={(value) => `${value.toFixed(1)}px`}
        onChange={(value) => setGrain({ size: value })}
      />
      <GradeSlider
        label="Glow intensity"
        value={glow.intensity}
        min={EFFECT_LIMITS.glow.intensity.min}
        max={EFFECT_LIMITS.glow.intensity.max}
        step={0.05}
        format={percent}
        onChange={(value) => setGlow({ intensity: value })}
      />
      <GradeSlider
        label="Glow radius"
        value={glow.radius}
        min={EFFECT_LIMITS.glow.radius.min}
        max={EFFECT_LIMITS.glow.radius.max}
        step={1}
        format={px}
        onChange={(value) => setGlow({ radius: value })}
      />
      <GradeSlider
        label="Glow threshold"
        value={glow.threshold}
        min={EFFECT_LIMITS.glow.threshold.min}
        max={EFFECT_LIMITS.glow.threshold.max}
        step={0.05}
        format={percent}
        onChange={(value) => setGlow({ threshold: value })}
      />
      <GradeSlider
        label="Glow warmth"
        value={glow.warmth}
        min={EFFECT_LIMITS.glow.warmth.min}
        max={EFFECT_LIMITS.glow.warmth.max}
        step={0.05}
        format={percent}
        onChange={(value) => setGlow({ warmth: value })}
      />
    </div>
  );
}

function GradeSlider({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
  ariaLabel,
}: {
  label: MessageKey;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
  /** Accessible name override; defaults to the color-grade wording. */
  ariaLabel?: MessageKey;
}) {
  const t = useTranslation();
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center justify-between">
        <span className="text-2xs text-text-muted uppercase tracking-wide">{t(label)}</span>
        <span className="text-2xs tabular-nums text-text-secondary">{format(value)}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={ariaLabel ? t(ariaLabel) : t('Color grade {label}', { label: t(label).toLowerCase() })}
        aria-valuetext={format(value)}
        className="w-full accent-accent"
      />
    </div>
  );
}

/**
 * Chroma key / green-blue screen removal (upstream issue #97).
 *
 * A checkbox arms the key at a default green with sensible tolerance/
 * softness/spill; the three sliders and color swatch only render once
 * armed. Clearing the checkbox drops the field entirely (tolerance 0 is
 * the single deactivation switch shared with the executor and export/
 * preview readers), matching the Edge Rounding block's pattern below.
 */
/**
 * Shape style (tutorial overlays): kind select, stroke color/width, and an
 * optional fill with its own alpha. Mechanical controls only — each writes
 * one field through `applyClipProperties` as one undo step, mirroring the
 * edge/chroma rows above. No canvas manipulation lives here; direct
 * manipulation is a designer-lane follow-up.
 */
function ShapeControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  const kind = clip.shapeKind ?? 'rect';
  const strokeWidth = clip.shapeStrokeWidth ?? 0;
  const fill = clip.shapeFillColor ?? null;
  const fillRgb = fill ? fill.slice(0, 7) : '#ffffff';
  const fillAlphaPct = fill
    ? Math.round((parseInt(fill.slice(7, 9), 16) / 255) * 100)
    : 50;

  const setFill = (rgb: string, alphaPct: number): void => {
    const alpha = Math.round((Math.max(0, Math.min(100, alphaPct)) / 100) * 255)
      .toString(16)
      .padStart(2, '0');
    const value = `${rgb}${alpha}`;
    controller.applyClipProperties([clipId], 'Shape fill', (draft) => {
      if (draft.type !== 'shape') return false;
      draft.shapeFillColor = value;
      return true;
    });
  };

  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1">
      <div className="flex flex-col gap-1">
        <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Shape Kind')}</label>
        <select
          value={kind}
          onChange={(e) => {
            const next = sanitizeShapeKind(e.target.value) ?? 'rect';
            controller.applyClipProperties([clipId], 'Shape kind', (draft) => {
              if (draft.type !== 'shape') return false;
              draft.shapeKind = next;
              draft.label = next.charAt(0).toUpperCase() + next.slice(1);
              return true;
            });
          }}
          className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
        >
          {SHAPE_KINDS.map((mode) => (
            <option key={mode} value={mode}>
              {mode.charAt(0).toUpperCase() + mode.slice(1)}
            </option>
          ))}
        </select>
      </div>
      <div className="flex items-center justify-between gap-2">
        <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Stroke Color')}</label>
        <input
          type="color"
          value={clip.shapeStrokeColor ?? '#ffffff'}
          onChange={(e) => {
            const value = e.target.value;
            controller.applyClipProperties([clipId], 'Shape stroke', (draft) => {
              if (draft.type !== 'shape') return false;
              draft.shapeStrokeColor = value;
              return true;
            });
          }}
          aria-label={t('Shape stroke color')}
          className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
        />
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Stroke Width')}</label>
          <span className="text-2xs text-text-secondary tabular-nums">{strokeWidth}px</span>
        </div>
        <input
          type="range"
          min={0}
          max={SHAPE_STROKE_WIDTH_MAX}
          value={strokeWidth}
          onChange={(e) => {
            const v = Number(e.target.value);
            controller.applyClipProperties([clipId], 'Shape stroke width', (draft) => {
              if (draft.type !== 'shape') return false;
              if (v > 0) draft.shapeStrokeWidth = v;
              else delete draft.shapeStrokeWidth;
              return true;
            });
          }}
          aria-label={t('Shape stroke width')}
          className="w-full accent-accent"
        />
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={fill !== null}
            onChange={(e) => {
              if (e.target.checked) {
                setFill(clip.shapeStrokeColor ?? '#ffffff', 50);
              } else {
                controller.applyClipProperties([clipId], 'Shape fill', (draft) => {
                  if (draft.type !== 'shape') return false;
                  delete draft.shapeFillColor;
                  return true;
                });
              }
            }}
            className="accent-[var(--color-accent)]"
          />
          <span className="text-2xs text-text-muted uppercase tracking-wide">{t('Fill')}</span>
        </label>
        {fill !== null && (
          <input
            type="color"
            value={fillRgb}
            onChange={(e) => setFill(e.target.value, fillAlphaPct)}
            aria-label={t('Shape fill color')}
            className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
          />
        )}
      </div>
      {fill !== null && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Fill Opacity')}</label>
            <span className="text-2xs text-text-secondary tabular-nums">{fillAlphaPct}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={fillAlphaPct}
            onChange={(e) => setFill(fillRgb, Number(e.target.value))}
            aria-label={t('Shape fill opacity')}
            className="w-full accent-accent"
          />
        </div>
      )}
    </div>
  );
}

/**
 * Title text color (upstream #530). Mechanical only: one native color
 * input following the Shape stroke pattern, writing titleColor through
 * applyClipProperties as one undo step. In footage mode that field IS
 * the stencil matte (titleFootageMatteColor — black when none stored),
 * so the row is labelled Matte color there; solid titles read Title
 * color. The caller hides the row for inverted, whose glyphs are a
 * white difference silhouette that ignores color (upstream
 * showsColorControl = fillMode != inverted).
 */
export function TitleColorControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  // Inverted glyphs are a white difference silhouette that ignores color,
  // so the row hides itself as well as at the callsite (upstream
  // showsColorControl = fillMode != inverted).
  if (clip.titleFillMode === 'inverted') return null;
  const footage = clip.titleFillMode === 'footage';
  const value = footage
    ? titleFootageMatteColor(clip)
    : clip.titleColor ?? '#ffffff';
  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1">
      <div className="flex items-center justify-between gap-2">
        <label className="text-2xs text-text-muted uppercase tracking-wide">
          {footage ? t('Matte color') : t('Title color')}
        </label>
        <input
          type="color"
          value={value}
          onChange={(e) => {
            const color = e.target.value;
            controller.applyClipProperties([clipId], footage ? 'Matte color' : 'Title color', (draft) => {
              if (draft.type !== 'title') return false;
              draft.titleColor = color;
              return true;
            });
          }}
          aria-label={footage ? t('Title matte color') : t('Title color')}
          className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
        />
      </div>
    </div>
  );
}

/**
 * One segmented row for a title text enum (fill mode, font case,
 * alignment), following the CurveEditor channel picker's pattern: a
 * labelled group of toggle buttons where the active segment is pressed.
 * Native buttons keep every segment keyboard reachable and activatable.
 */
function TitleSegmentedRow<T extends string>({
  label,
  groupLabel,
  value,
  options,
  onSelect,
  dataAttribute,
}: {
  label: MessageKey;
  groupLabel: MessageKey;
  value: T;
  options: readonly { value: T; label: MessageKey }[];
  onSelect: (value: T) => void;
  dataAttribute: string;
}) {
  const t = useTranslation();
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-2xs text-text-muted uppercase tracking-wide">{t(label)}</span>
      <div role="group" aria-label={t(groupLabel)} className="flex gap-0.5">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={option.value === value}
            data-title-segment={option.value}
            {...{ [dataAttribute]: option.value }}
            onClick={() => onSelect(option.value)}
            className={`flex-1 rounded border px-1 py-0.5 text-[9px] transition ${
              option.value === value
                ? 'border-surface-4 bg-surface-3 text-text-primary'
                : 'border-surface-3 bg-surface-2 text-text-muted hover:bg-surface-3 hover:text-text-secondary'
            }`}
          >
            {t(option.label)}
          </button>
        ))}
      </div>
    </div>
  );
}

const TITLE_FILL_OPTIONS: readonly { value: TitleFillChoice; label: MessageKey }[] = [
  { value: 'color', label: 'Solid' },
  { value: 'footage', label: 'Footage' },
  { value: 'inverted', label: 'Inverted' },
];

const TITLE_FONT_CASE_OPTIONS = [
  { value: 'original', label: 'Original' },
  { value: 'upper', label: 'Upper' },
  { value: 'lower', label: 'Lower' },
] as const;

const TITLE_ALIGN_OPTIONS = [
  { value: 'left', label: 'Left' },
  { value: 'center', label: 'Center' },
  { value: 'right', label: 'Right' },
] as const;

/**
 * Title text style (upstream #525/#529/#519/#330/#509): the fill-mode
 * selector, blur radius, perspective tilt, line spacing, tracking,
 * font case, and alignment rows, plus the drop shadow group (enable
 * toggle with color, opacity, offset, and blur sliders, shown only
 * while enabled like the chroma key group). These fields already
 * rendered through the shared
 * canvas/bake/drawtext paths and were Agent-writable; this section is
 * the Inspector surface for them.
 *
 * Mechanical only, mirroring the variation/color rows: segmented rows
 * for the enums and shared GradeSliders (native range inputs, so every
 * slider is keyboard-adjustable) for the numeric fields, each writing
 * through one `applyClipProperties` call in `lib/title-text-controls.ts`
 * as one undo step. Ranges and clear-at-default rules live there with
 * the writes; the matte color row below stays the footage matte control
 * and hides for inverted.
 */
export function TitleTextStyleControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  if (clip.type !== 'title') return null;
  const blur = Math.max(TITLE_BLUR_RADIUS_MIN, Math.min(TITLE_BLUR_RADIUS_MAX, clip.titleBlurRadius ?? 0));
  const tiltX = Math.max(TITLE_TILT_MIN_DEG, Math.min(TITLE_TILT_MAX_DEG, clip.titleTiltXDeg ?? 0));
  const tiltY = Math.max(TITLE_TILT_MIN_DEG, Math.min(TITLE_TILT_MAX_DEG, clip.titleTiltYDeg ?? 0));
  const lineSpacing = Math.max(TITLE_LINE_SPACING_MIN, Math.min(TITLE_LINE_SPACING_MAX, clip.titleLineSpacing ?? 0));
  const tracking = Math.max(TITLE_TRACKING_MIN, Math.min(TITLE_TRACKING_MAX, clip.titleTracking ?? 0));
  // Shadow subfields resolve through the shared helper every renderer
  // uses, so the sliders show the rendered shadow (stored defaults and
  // invalid values degrade to the upstream defaults exactly as they do
  // on canvas). Opacity is the resolved color alpha byte as a 0..1 value.
  const shadow = titleShadowOf(clip);
  const shadowOpacity = parseInt(shadow.color.slice(7, 9), 16) / 255;
  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1">
      <TitleSegmentedRow
        label="Fill"
        groupLabel="Title fill mode"
        value={titleFillChoiceOf(clip)}
        options={TITLE_FILL_OPTIONS}
        onSelect={(mode) => writeTitleFillMode(controller, clipId, mode)}
        dataAttribute="data-title-fill-mode"
      />
      <GradeSlider
        label="Blur"
        value={blur}
        min={TITLE_BLUR_RADIUS_MIN}
        max={TITLE_BLUR_RADIUS_MAX}
        step={1}
        format={(value) => `${Math.round(value)}px`}
        ariaLabel="Title blur radius"
        onChange={(value) => writeTitleBlurRadius(controller, clipId, value)}
      />
      <GradeSlider
        label="Tilt X"
        value={tiltX}
        min={TITLE_TILT_MIN_DEG}
        max={TITLE_TILT_MAX_DEG}
        step={1}
        format={(value) => `${Math.round(value)}°`}
        ariaLabel="Title tilt X"
        onChange={(value) => writeTitleTilt(controller, clipId, 'x', value)}
      />
      <GradeSlider
        label="Tilt Y"
        value={tiltY}
        min={TITLE_TILT_MIN_DEG}
        max={TITLE_TILT_MAX_DEG}
        step={1}
        format={(value) => `${Math.round(value)}°`}
        ariaLabel="Title tilt Y"
        onChange={(value) => writeTitleTilt(controller, clipId, 'y', value)}
      />
      <GradeSlider
        label="Line spacing"
        value={lineSpacing}
        min={TITLE_LINE_SPACING_MIN}
        max={TITLE_LINE_SPACING_MAX}
        step={1}
        format={(value) => `${Math.round(value)}px`}
        ariaLabel="Title line spacing"
        onChange={(value) => writeTitleLineSpacing(controller, clipId, value)}
      />
      <GradeSlider
        label="Tracking"
        value={tracking}
        min={TITLE_TRACKING_MIN}
        max={TITLE_TRACKING_MAX}
        step={1}
        format={(value) => `${Math.round(value)}px`}
        ariaLabel="Title tracking"
        onChange={(value) => writeTitleTracking(controller, clipId, value)}
      />
      <TitleSegmentedRow
        label="Font case"
        groupLabel="Title font case"
        value={titleFontCaseOf(clip)}
        options={TITLE_FONT_CASE_OPTIONS}
        onSelect={(fontCase) => writeTitleFontCase(controller, clipId, fontCase)}
        dataAttribute="data-title-font-case"
      />
      <TitleSegmentedRow
        label="Alignment"
        groupLabel="Title alignment"
        value={titleAlignOf(clip)}
        options={TITLE_ALIGN_OPTIONS}
        onSelect={(align) => writeTitleAlign(controller, clipId, align)}
        dataAttribute="data-title-align"
      />
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={shadow.enabled}
            onChange={(e) => writeTitleShadowEnabled(controller, clipId, e.target.checked)}
            aria-label={t('Title drop shadow')}
            className="accent-[var(--color-accent)]"
          />
          <span className="text-2xs text-text-muted uppercase tracking-wide">{t('Drop shadow')}</span>
        </label>
        {shadow.enabled && (
          <div className="flex flex-col gap-2 pl-0.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Shadow color')}</label>
              <input
                type="color"
                value={shadow.color.slice(0, 7)}
                onChange={(e) => writeTitleShadowColor(controller, clipId, e.target.value)}
                aria-label={t('Title shadow color')}
                className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
              />
            </div>
            <GradeSlider
              label="Opacity"
              value={shadowOpacity}
              min={TITLE_SHADOW_OPACITY_MIN}
              max={TITLE_SHADOW_OPACITY_MAX}
              step={0.01}
              format={(value) => `${Math.round(value * 100)}%`}
              ariaLabel="Title shadow opacity"
              onChange={(value) => writeTitleShadowOpacity(controller, clipId, value)}
            />
            <GradeSlider
              label="Offset X"
              value={Math.max(TITLE_SHADOW_OFFSET_MIN, Math.min(TITLE_SHADOW_OFFSET_MAX, shadow.offsetX))}
              min={TITLE_SHADOW_OFFSET_MIN}
              max={TITLE_SHADOW_OFFSET_MAX}
              step={1}
              format={(value) => `${Math.round(value)}px`}
              ariaLabel="Title shadow offset X"
              onChange={(value) => writeTitleShadowOffset(controller, clipId, 'x', value)}
            />
            <GradeSlider
              label="Offset Y"
              value={Math.max(TITLE_SHADOW_OFFSET_MIN, Math.min(TITLE_SHADOW_OFFSET_MAX, shadow.offsetY))}
              min={TITLE_SHADOW_OFFSET_MIN}
              max={TITLE_SHADOW_OFFSET_MAX}
              step={1}
              format={(value) => `${Math.round(value)}px`}
              ariaLabel="Title shadow offset Y"
              onChange={(value) => writeTitleShadowOffset(controller, clipId, 'y', value)}
            />
            <GradeSlider
              label="Blur"
              value={Math.max(TITLE_SHADOW_BLUR_MIN, Math.min(TITLE_SHADOW_BLUR_MAX, shadow.blur))}
              min={TITLE_SHADOW_BLUR_MIN}
              max={TITLE_SHADOW_BLUR_MAX}
              step={1}
              format={(value) => `${Math.round(value)}px`}
              ariaLabel="Title shadow blur"
              onChange={(value) => writeTitleShadowBlur(controller, clipId, value)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Title text animation (upstream PR #524's TextAnimateTab with the
 * CaptionPresetGallery surface): Off plus per-line and per-word preset
 * cells, each a small canvas drawn by the shared `drawTitle` that loops
 * on hover or while selected and settles on the final frame otherwise.
 * The picker writes through `lib/title-text-controls.ts` so it rides the
 * same Agent patch as the headless surfaces (a preset preserves a stored
 * highlight and per-word frame count; Off clears all animation fields),
 * and the Highlight color row appears only for per-word presets,
 * mirroring upstream `usesHighlight`.
 */
function TitleAnimationControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  const t = useTranslation();
  if (clip.type !== 'title') return null;
  const animation = titleTextAnimationOf(clip);
  const highlight = animation.highlightColor ?? TITLE_TEXT_ANIMATION_DEFAULT_HIGHLIGHT;
  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1">
      <span className="text-2xs text-text-muted uppercase tracking-wide">{t('Animation')}</span>
      <TitleAnimationGallery
        selection={animation.preset ?? 'off'}
        highlight={animation.highlightColor}
        onSelect={(preset) => writeTitleTextAnimation(controller, clipId, preset)}
      />
      {titleTextAnimationUsesHighlight(animation.preset) && (
        <div className="flex items-center justify-between gap-2">
          <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Highlight')}</label>
          <input
            type="color"
            value={highlight.slice(0, 7)}
            onChange={(e) => writeTitleTextAnimationHighlightColor(controller, clipId, e.target.value)}
            aria-label={t('Title highlight color')}
            className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
          />
        </div>
      )}
    </div>
  );
}

/**
 * Variable-font axes (upstream issue #50).
 *
 * Mechanical only: four shared GradeSliders writing one axis each through
 * `applyClipProperties` as one undo step. A slider at its default deletes
 * the field (sanitize maps defaults to undefined), so a stored axis is
 * always non-default — which is exactly the bake-routing condition
 * `hasTitleVariations` pins. No fonts ship with the app; the axes apply to
 * whatever variable font the title family resolves to, and any other font
 * ignores them.
 */
function TitleVariationControls({
  clipId,
  clip,
  controller,
}: {
  clipId: string;
  clip: Clip;
  controller: EditorController;
}) {
  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1">
      <GradeSlider
        label="Variation weight"
        value={clip.titleVariationWght ?? TITLE_VARIATION_WGHT_DEFAULT}
        min={TITLE_VARIATION_WGHT_MIN}
        max={TITLE_VARIATION_WGHT_MAX}
        step={1}
        format={(value) => `${Math.round(value)}`}
        onChange={(value) => {
          const clean = sanitizeTitleVariationWght(Math.round(value));
          controller.applyClipProperties([clipId], 'Variation weight', (draft) => {
            if (draft.type !== 'title') return false;
            if (clean === undefined) delete draft.titleVariationWght;
            else draft.titleVariationWght = clean;
            return true;
          });
        }}
      />
      <GradeSlider
        label="Variation width"
        value={clip.titleVariationWdth ?? TITLE_VARIATION_WDTH_DEFAULT}
        min={TITLE_VARIATION_WDTH_MIN}
        max={TITLE_VARIATION_WDTH_MAX}
        step={1}
        format={(value) => `${Math.round(value)}%`}
        onChange={(value) => {
          const clean = sanitizeTitleVariationWdth(Math.round(value));
          controller.applyClipProperties([clipId], 'Variation width', (draft) => {
            if (draft.type !== 'title') return false;
            if (clean === undefined) delete draft.titleVariationWdth;
            else draft.titleVariationWdth = clean;
            return true;
          });
        }}
      />
      <GradeSlider
        label="Variation slant"
        value={clip.titleVariationSlnt ?? TITLE_VARIATION_SLNT_DEFAULT}
        min={-90}
        max={90}
        step={1}
        format={(value) => `${Math.round(value)}°`}
        onChange={(value) => {
          const clean = sanitizeTitleVariationSlnt(value);
          controller.applyClipProperties([clipId], 'Variation slant', (draft) => {
            if (draft.type !== 'title') return false;
            if (clean === undefined) delete draft.titleVariationSlnt;
            else draft.titleVariationSlnt = clean;
            return true;
          });
        }}
      />
      <GradeSlider
        label="Variation italic"
        value={clip.titleVariationItal ?? TITLE_VARIATION_ITAL_DEFAULT}
        min={0}
        max={1}
        step={0.05}
        format={(value) => `${Math.round(value * 100)}%`}
        onChange={(value) => {
          const clean = sanitizeTitleVariationItal(value);
          controller.applyClipProperties([clipId], 'Variation italic', (draft) => {
            if (draft.type !== 'title') return false;
            if (clean === undefined) delete draft.titleVariationItal;
            else draft.titleVariationItal = clean;
            return true;
          });
        }}
      />
    </div>
  );
}

/**
 * Paired Size keyframes for title clips (upstream #535-541's Inspector Size
 * row).
 *
 * Upstream animates text size as ONE scalar; this model stores scale per axis
 * and the title renderer takes the minimum ratio over the animated axes
 * (`titleTextScaleAt`). The Size control shows that factor (1 = the static
 * size) and writes it to BOTH axes in one `applyClipProperties` call - each
 * axis stores the factor times its own static scale, so the first keyframe
 * never changes the rendered size even when the static axes differ. One
 * visible size, one undo step, and the union of both axes' frames listed as
 * removable chips. MotionControls keeps its independent per-axis chips for
 * non-title clips. The number field commits on Enter/blur rather than per
 * keystroke: every committed write is a history entry, so a half-typed value
 * must not become one, and Escape discards it.
 */
export function TitleSizeKeyframeControls({ clipId }: { clipId: string }) {
  const t = useTranslation();
  const clip = useTimelineStore((s) =>
    s.getScopeTimeline().clips.find((candidate) => candidate.id === clipId));
  const playhead = useTimelineStore((s) => s.getScopeTimeline().playheadFrame);
  const controller = useTimelineStore((s) => s.controller);
  const [draft, setDraft] = useState<string | null>(null);
  // Set by Escape before it blurs the field: onBlur still sees the last
  // render's draft, so the cancellation has to be recorded out-of-band or
  // Escape would commit the typed value it was meant to discard.
  const cancelled = useRef(false);

  // The field edits the keyframe at the playhead, so a moved playhead (or a
  // new clip) must drop a half-typed value and show that frame's size again.
  useEffect(() => {
    setDraft(null);
  }, [clipId, playhead]);

  const tracks = clip ? titleSizeTracksOf(clip) : null;
  if (!clip || !tracks) return null;

  const frames = titleSizeFrames(tracks);
  const current = titleSizeAt(tracks, clip.scaleX, clip.scaleY, playhead);
  const format = (value: number) => String(Math.round(value * 1000) / 1000);

  const setValue = (value: number) => {
    // Same positive-factor rule as the Agent's title size writes: zero or a
    // negative factor renders nothing, so it is not stored.
    if (!Number.isFinite(value) || value <= 0) return;
    writeTitleSizeEdit(
      controller,
      clipId,
      withTitleSizeKeyframe(tracks, playhead, value, clip.scaleX, clip.scaleY),
      'Set title size keyframe',
    );
  };

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1" data-title-size-keyframes>
      <div className="rounded border border-surface-3 bg-surface-2 px-2 py-1">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-medium text-text-secondary">{t('Size')}</span>
          <div className="flex items-center gap-1">
            {frames.map((frame) => {
              const value = titleSizeAt(tracks, clip.scaleX, clip.scaleY, frame);
              return (
                <button
                  key={frame}
                  title={t('Frame {frame}: ×{value} - click to remove', { frame, value: format(value) })}
                  onClick={() =>
                    writeTitleSizeEdit(
                      controller,
                      clipId,
                      withoutTitleSizeKeyframe(tracks, frame),
                      'Remove title size keyframe',
                    )}
                  data-title-size-chip={frame}
                  className="rounded bg-surface-4/60 px-1 py-0.5 font-mono text-[8px] text-text-secondary hover:bg-red-500/20 hover:text-red-300"
                >
                  f{frame}:{format(value)}×
                </button>
              );
            })}
            <button
              onClick={() => setValue(current)}
              data-add-keyframe="title-size"
              className="rounded border border-surface-4 px-1 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 hover:text-text-primary"
            >
              {t('+ Keyframe')}
            </button>
          </div>
        </div>
        <input
          type="number"
          min={0.01}
          step={0.01}
          value={draft ?? format(current)}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            if (cancelled.current) {
              cancelled.current = false;
              return;
            }
            if (draft === null) return;
            setValue(parseFloat(draft));
            setDraft(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              cancelled.current = true;
              setDraft(null);
              event.currentTarget.blur();
            }
          }}
          aria-label={t('Title size at the playhead')}
          data-title-size-input
          className="mt-1 w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
        />
        {frames.length >= 2 && (
          <select
            value={titleSizeEasing(tracks)}
            onChange={(event) =>
              writeTitleSizeEdit(
                controller,
                clipId,
                withTitleSizeEasing(tracks, event.target.value as MotionEasing),
                'Title size keyframe easing',
              )}
            data-easing="title-size"
            aria-label={t('Title size keyframe easing')}
            className="mt-1 w-full rounded border border-surface-3 bg-surface-1 px-1 py-0.5 text-[9px] text-text-secondary focus:border-accent focus:outline-none"
          >
            <option value="linear">{t('Linear')}</option>
            <option value="easeIn">{t('Ease in')}</option>
            <option value="easeOut">{t('Ease out')}</option>
            <option value="easeInOut">{t('Ease in-out')}</option>
          </select>
        )}
      </div>
    </div>
  );
}

function ChromaKeyControls({  clipId,
  chromaKey,
  controller,
}: {
  clipId: string;
  chromaKey: Clip['chromaKey'];
  controller: EditorController;
}) {
  const t = useTranslation();
  const active = (chromaKey?.tolerance ?? 0) > 0;
  const tolerancePct = Math.round((chromaKey?.tolerance ?? 0) * 100);
  const softnessPct = Math.round((chromaKey?.softness ?? 0.05) * 100);
  const spillPct = Math.round((chromaKey?.spill ?? 0.5) * 100);
  const [eyedropSupported, setEyedropSupported] = useState(false);
  useEffect(() => {
    setEyedropSupported(typeof window !== 'undefined' && 'EyeDropper' in window);
  }, []);

  const update = (fields: { keyColor?: string; tolerance?: number; softness?: number; spill?: number }) => {
    controller.applyClipProperties([clipId], 'Set chroma key', (draft) => {
      const merged = mergeChromaKey(draft.chromaKey, fields);
      if (merged) draft.chromaKey = merged;
      else delete draft.chromaKey;
      return true;
    });
  };

  const pickColor = async () => {
    try {
      const eyeDropper = new (window as unknown as { EyeDropper: new () => { open: () => Promise<{ sRGBHex: string }> } }).EyeDropper();
      const result = await eyeDropper.open();
      if (result?.sRGBHex) update({ keyColor: result.sRGBHex });
    } catch {
      // User cancelled the picker or API unavailable — no state change.
    }
  };

  return (
    <div className="flex flex-col gap-2 border-t border-white/10 pt-1">
      <label className="flex items-center gap-1.5 cursor-pointer">
        <input
          type="checkbox"
          checked={active}
          onChange={(e) => {
            if (e.target.checked) {
              update({ keyColor: chromaKey?.keyColor ?? DEFAULT_CHROMA_KEY_COLOR, tolerance: 0.15 });
            } else {
              update({ tolerance: 0 });
            }
          }}
          className="accent-[var(--color-accent)]"
        />
        <span className="text-2xs text-text-muted uppercase tracking-wide">{t('Chroma Key')}</span>
      </label>
      {active && (
        <div className="flex flex-col gap-2 pl-0.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Key Color')}</label>
            <div className="flex items-center gap-1.5">
              <input
                type="color"
                value={chromaKey?.keyColor ?? DEFAULT_CHROMA_KEY_COLOR}
                onChange={(e) => update({ keyColor: e.target.value })}
                aria-label={t('Chroma key color')}
                className="h-6 w-10 cursor-pointer rounded border border-surface-3 bg-surface-2"
              />
              {eyedropSupported && (
                <button
                  type="button"
                  onClick={pickColor}
                  title={t('Pick color from preview')}
                  aria-label={t('Pick chroma key color from preview')}
                  className="flex h-6 w-6 items-center justify-center rounded border border-surface-3 bg-surface-2 text-text-muted transition hover:bg-surface-3 hover:text-text-primary"
                >
                  <Pipette size={12} />
                </button>
              )}
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Tolerance')}</label>
              <span className="text-2xs text-text-secondary tabular-nums">{tolerancePct}%</span>
            </div>
            <input
              type="range"
              min={1}
              max={100}
              value={Math.max(1, tolerancePct)}
              onChange={(e) => update({ tolerance: Number(e.target.value) / 100 })}
              aria-label={t('Chroma key tolerance')}
              className="w-full accent-accent"
            />
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Softness')}</label>
              <span className="text-2xs text-text-secondary tabular-nums">{softnessPct}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={softnessPct}
              onChange={(e) => update({ softness: Number(e.target.value) / 100 })}
              aria-label={t('Chroma key softness')}
              className="w-full accent-accent"
            />
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Spill')}</label>
              <span className="text-2xs text-text-secondary tabular-nums">{spillPct}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={spillPct}
              onChange={(e) => update({ spill: Number(e.target.value) / 100 })}
              aria-label={t('Chroma key spill suppression')}
              className="w-full accent-accent"
            />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Three-band EQ (upstream #158): low 100 Hz shelf, mid 1 kHz bell, high
 * 3 kHz shelf, each ±15 dB with 0 as neutral. Preview biquads and the
 * FFmpeg export chain read the same bands, so a boost sounds the same live
 * and delivered. Each change is one undo step and a band returned to 0
 * deletes the field, matching the color grade.
 */
function EqControls({ clipId, clip }: { clipId: string; clip: Clip }) {
  const t = useTranslation();
  const controller = useTimelineStore((s) => s.controller);
  const current = {
    lowDb: clip.eqLowDb ?? 0,
    midDb: clip.eqMidDb ?? 0,
    highDb: clip.eqHighDb ?? 0,
  };

  const set = (field: 'eqLowDb' | 'eqMidDb' | 'eqHighDb', value: number) => {
    controller.applyClipProperties([clipId], 'Audio EQ', (draft) => {
      if (value === 0) delete draft[field];
      else draft[field] = value;
      return true;
    });
  };

  const reset = () => {
    controller.applyClipProperties([clipId], 'Reset audio EQ', (draft) => {
      delete draft.eqLowDb;
      delete draft.eqMidDb;
      delete draft.eqHighDb;
      return true;
    });
  };

  const modified = current.lowDb !== 0 || current.midDb !== 0 || current.highDb !== 0;
  const db = (value: number) => `${value > 0 ? '+' : ''}${value} dB`;

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1" data-audio-eq>
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">{t('EQ')}</label>
        {modified && (
          <button
            onClick={reset}
            className="text-2xs text-text-muted underline decoration-dotted transition hover:text-text-secondary"
          >
            {t('Reset')}
          </button>
        )}
      </div>
      {([
        ['Low 100 Hz', current.lowDb, 'eqLowDb'],
        ['Mid 1 kHz', current.midDb, 'eqMidDb'],
        ['High 3 kHz', current.highDb, 'eqHighDb'],
      ] as const).map(([label, value, field]) => (
        <GradeSlider
          key={field}
          label={label}
          value={value}
          min={-15}
          max={15}
          step={0.5}
          format={db}
          onChange={(next) => set(field, next)}
        />
      ))}
    </div>
  );
}

/**
 * Compressor / limiter (upstream #158's remaining audio tool).
 *
 * The checkbox arms a defaulted compressor; ratio 1 is the off switch, so
 * unchecking clears the field the same way the chroma-key checkbox clears
 * its tolerance. All five values are shared with the preview
 * `DynamicsCompressorNode` and the export `acompressor` filter, so what is
 * auditioned is what renders.
 */
function CompressorControls({ clipId, clip }: { clipId: string; clip: Clip }) {
  const t = useTranslation();
  const controller = useTimelineStore((s) => s.controller);
  const active = hasCompressor(clip);
  const config = normalizeCompressor(clip.compressor);

  const update = (patch: Partial<CompressorConfig>) => {
    controller.applyClipProperties([clipId], 'Compressor', (draft) => {
      const merged = mergeCompressor(draft.compressor, patch);
      if (merged) draft.compressor = merged;
      else delete draft.compressor;
      return true;
    });
  };

  const fields: Array<[MessageKey, keyof CompressorConfig, number, number, number, (v: number) => string]> = [
    ['Threshold', 'thresholdDb', COMPRESSOR_LIMITS.thresholdDb.min, COMPRESSOR_LIMITS.thresholdDb.max, 1, (v) => `${v} dB`],
    ['Ratio', 'ratio', COMPRESSOR_LIMITS.ratio.min, COMPRESSOR_LIMITS.ratio.max, 0.5, (v) => `${v}:1`],
    ['Attack', 'attackMs', 1, 500, 1, (v) => `${v} ms`],
    ['Release', 'releaseMs', 10, 2000, 10, (v) => `${v} ms`],
    ['Makeup', 'makeupDb', COMPRESSOR_LIMITS.makeupDb.min, COMPRESSOR_LIMITS.makeupDb.max, 0.5, (v) => `${v > 0 ? '+' : ''}${v} dB`],
  ];

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1" data-compressor>
      <label className="flex cursor-pointer items-center gap-1.5">
        <input
          type="checkbox"
          checked={active}
          onChange={(event) => update(event.target.checked ? DEFAULT_COMPRESSOR : { ratio: 1 })}
          className="accent-[var(--color-accent)]"
        />
        <span className="text-2xs uppercase tracking-wide text-text-muted">{t('Compressor')}</span>
      </label>
      {active && fields.map(([label, field, min, max, step, format]) => (
        <GradeSlider
          key={field}
          label={label}
          value={config[field]}
          min={min}
          max={max}
          step={step}
          format={format}
          onChange={(value) => update({ [field]: value })}
        />
      ))}
    </div>
  );
}

/**
 * Noise reduction (upstream #165): a checkbox arms the stage at the 60%
 * default and one strength slider scales it. Sliding to 0 (or clearing the
 * checkbox) deletes the field entirely — absent and 0 are both "off" for
 * the shared export/preview readers, so an unarmed clip stays structurally
 * unarmed exactly like the EQ and compressor stages.
 */
function NoiseReductionControls({ clipId, clip }: { clipId: string; clip: Clip }) {
  const t = useTranslation();
  const controller = useTimelineStore((s) => s.controller);
  const amount = noiseReductionOf(clip);

  const update = (next: number | null) => {
    controller.applyClipProperties([clipId], 'Noise reduction', (draft) => {
      if (next !== null) draft.noiseReduction = next;
      else delete draft.noiseReduction;
      return true;
    });
  };

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1" data-noise-reduction>
      <label className="flex cursor-pointer items-center gap-1.5">
        <input
          type="checkbox"
          checked={amount !== null}
          onChange={(event) => update(event.target.checked ? DEFAULT_NOISE_REDUCTION : null)}
          className="accent-[var(--color-accent)]"
        />
        <span className="text-2xs uppercase tracking-wide text-text-muted">{t('Noise Reduction')}</span>
      </label>
      {amount !== null && (
        <GradeSlider
          label="Strength"
          value={amount}
          min={NOISE_REDUCTION_LIMITS.min}
          max={NOISE_REDUCTION_LIMITS.max}
          step={1}
          format={(value) => `${value}%`}
          onChange={(value) => update(value <= 0 ? null : value)}
        />
      )}
    </div>
  );
}

/**
 * Volume keyframes (upstream #535/#539-#541 audio slice): a dB automation
 * track on audio clips, mirroring MotionControls' chip/add-keyframe pattern
 * for one axis. "Set" captures the clip's current effective level at the
 * playhead as a keyframe; an active track overrides the static volume
 * entirely, so removing the last chip restores static control.
 */
function VolumeKeyframeControls({ clipId }: { clipId: string }) {
  const t = useTranslation();
  const clip = useTimelineStore((s) => s.getScopeTimeline().clips.find((c) => c.id === clipId));
  const playhead = useTimelineStore((s) => s.getScopeTimeline().playheadFrame);
  const applyClipProperties = useTimelineStore((s) => s.controller.applyClipProperties);

  if (!clip) return null;
  const track = clip.volumeDb;
  const staticDb = linearToDb(clip.volume ?? 1);

  const setTrack = (points: typeof track | undefined) => {
    applyClipProperties([clipId], 'Volume keyframes', (draft) => {
      if (points && points.length > 0) draft.volumeDb = points;
      else delete draft.volumeDb;
      return true;
    });
  };

  const addKeyframe = () => {
    const evaluated = evaluateMotion(track, playhead) ?? (Number.isFinite(staticDb) ? staticDb : 0);
    const others = (track ?? []).filter((p) => p.frame !== playhead);
    const clamped = Math.min(15, Math.max(-60, Math.round(evaluated * 10) / 10));
    setTrack([...others, { frame: playhead, value: clamped }]);
  };

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1">
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">{t('Volume Keyframes')}</label>
        <button
          onClick={addKeyframe}
          data-add-keyframe="volumeDb"
          className="rounded border border-surface-4 px-1 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 hover:text-text-primary"
        >
          {t('+ Keyframe')}
        </button>
      </div>
      {track && track.length > 0 ? (
        <div className="rounded border border-surface-3 bg-surface-2 px-2 py-1">
          <div className="flex flex-wrap items-center gap-1">
            {track.map((point) => (
              <button
                key={point.frame}
                title={t('Frame {frame}: {value} dB — click to remove', { frame: point.frame, value: point.value })}
                onClick={() => setTrack(track.filter((p) => p.frame !== point.frame))}
                className="rounded bg-surface-4/60 px-1 py-0.5 font-mono text-[8px] text-text-secondary hover:bg-red-500/20 hover:text-red-300"
              >
                f{point.frame}:{point.value}dB×
              </button>
            ))}
          </div>
          {track.length >= 2 && (
            <select
              value={track[0].easing ?? 'linear'}
              onChange={(event) =>
                setTrack(track.map((p, index) => ({
                  ...p,
                  ...(index < track.length - 1
                    ? { easing: event.target.value as 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' }
                    : {}),
                })))}
              data-easing="volumeDb"
              aria-label={t('Volume keyframe easing')}
              className="mt-1 w-full rounded border border-surface-3 bg-surface-1 px-1 py-0.5 text-[9px] text-text-secondary focus:border-accent focus:outline-none"
            >
              <option value="linear">{t('Linear')}</option>
              <option value="easeIn">{t('Ease in')}</option>
              <option value="easeOut">{t('Ease out')}</option>
              <option value="easeInOut">{t('Ease in-out')}</option>
            </select>
          )}
        </div>
      ) : (
        <p className="text-[10px] text-text-muted">
          {t("No keyframes — volume follows the clip's static level. Add two or more to animate.")}
        </p>
      )}
    </div>
  );
}

/**
 * Motion keyframes (keyframes v1): per-axis position tracks. "Set" captures
 * the clip's current position at the playhead as a keyframe (or updates the
 * existing one on that frame); chips list the points with remove buttons.
 * Evaluation/sanitization live in shared/media/motion.ts — this UI only
 * collects intent.
 */
function MotionControls({ clipId }: { clipId: string }) {
  const t = useTranslation();
  const clip = useTimelineStore((s) =>
    s.getScopeTimeline().clips.find((c) => c.id === clipId));
  const playhead = useTimelineStore((s) => s.project.timeline.playheadFrame);
  const applyClipProperties = useTimelineStore((s) => s.controller.applyClipProperties);

  const Hint = ({ children }: { children: React.ReactNode }) => (
    <p className="mt-1 text-[10px] text-text-muted">{children}</p>
  );

  if (!clip) return null;
  type MotionAxis = 'x' | 'y' | 'r' | 'sx' | 'sy';
  type MotionPointWithEasing = { frame: number; value: number; easing?: 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' };
  const axes: Array<{ axis: MotionAxis; label: MessageKey; track: MotionPointWithEasing[] | undefined; base: number }> = [
    { axis: 'x', label: 'X', track: clip.motionX, base: clip.x },
    { axis: 'y', label: 'Y', track: clip.motionY, base: clip.y },
    { axis: 'r', label: 'Rotation', track: clip.motionRot, base: clip.rotation },
    { axis: 'sx', label: 'Scale X', track: clip.motionScaleX, base: clip.scaleX },
    { axis: 'sy', label: 'Scale Y', track: clip.motionScaleY, base: clip.scaleY },
  ];

  const setAxis = (axis: MotionAxis, points: Array<{ frame: number; value: number }> | undefined) => {
    const motionField = axis === 'x' ? 'motionX' : axis === 'y' ? 'motionY' : axis === 'sx' ? 'motionScaleX' : axis === 'sy' ? 'motionScaleY' : 'motionRot';
    applyClipProperties([clipId], `Motion ${axis.toUpperCase()}`, (draft) => {
      if (points) {
        draft[motionField] = points;
      } else {
        delete draft[motionField];
      }
      return true;
    });
  };

  const addKeyframe = (axis: MotionAxis) => {
    const info = axes.find((a) => a.axis === axis)!;
    const evaluated = evaluateMotion(info.track, playhead) ?? info.base;
    const others = (info.track ?? []).filter((p) => p.frame !== playhead);
    const newVal = axis === 'sx' || axis === 'sy' ? parseFloat(evaluated.toFixed(3)) : Math.round(evaluated);
    setAxis(axis, [...others, { frame: playhead, value: newVal }]);
  };

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1" data-motion-controls>
      <label className="text-2xs uppercase tracking-wide text-text-muted">{t('Motion')}</label>
      <Hint>{t('Keyframes interpolate position, rotation, and scale between frames.')}</Hint>
      {axes.map(({ axis, label, track, base: _base }) => (
        <div key={axis} className="rounded border border-surface-3 bg-surface-2 px-2 py-1">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-medium text-text-secondary">{t(label)}</span>
            <div className="flex items-center gap-1">
              {(track ?? []).map((point) => (
                <button
                  key={point.frame}
                  title={t('Frame {frame}: {value}px — click to remove', { frame: point.frame, value: point.value })}
                  onClick={() =>
                    setAxis(axis, (track ?? []).filter((p) => p.frame !== point.frame))}
                  className="rounded bg-surface-4/60 px-1 py-0.5 font-mono text-[8px] text-text-secondary hover:bg-red-500/20 hover:text-red-300"
                >
                  f{point.frame}:{Math.round(point.value)}×
                </button>
              ))}
              <button
                onClick={() => addKeyframe(axis)}
                data-add-keyframe={axis}
                className="rounded border border-surface-4 px-1 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 hover:text-text-primary"
              >
                {t('+ Keyframe')}
              </button>
            </div>
          </div>
          {track && track.length >= 2 && (
            <select
              value={track[0].easing ?? 'linear'}
              onChange={(event) =>
                setAxis(axis, (track ?? []).map((p, index) => ({
                  ...p,
                  ...(index < track.length - 1
                    ? { easing: event.target.value as 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' }
                    : {}),
                })))}
              data-easing={axis}
              aria-label={t('{label} axis easing', { label: t(label) })}
              className="mt-1 w-full rounded border border-surface-3 bg-surface-1 px-1 py-0.5 text-[9px] text-text-secondary focus:border-accent focus:outline-none"
            >
              <option value="linear">{t('Linear')}</option>
              <option value="easeIn">{t('Ease in')}</option>
              <option value="easeOut">{t('Ease out')}</option>
              <option value="easeInOut">{t('Ease in-out')}</option>
            </select>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Opacity keyframes — a sibling of the Motion rows above, same chip /
 * + Keyframe / easing-select pattern, for `Clip.opacityTrack` (the automation
 * track the preview and the media exporter already evaluate).
 *
 * Every edit goes through `controller.setClipOpacityTrack`, the only sanctioned
 * writer, so each one is a single undo step and the controller's refusal of a
 * no-op adds no history. The controller also requires at least two points, so
 * the point arithmetic (seeding the first pair, clearing instead of leaving a
 * lone keyframe, segment easing) lives in `lib/opacity-track` rather than here.
 *
 * Fades are a separate control above and are deliberately not folded in: the
 * two multiply independently.
 */
function OpacityKeyframeControls({ clipId }: { clipId: string }) {
  const t = useTranslation();
  const clip = useTimelineStore((s) =>
    s.getScopeTimeline().clips.find((c) => c.id === clipId));
  const playhead = useTimelineStore((s) => s.project.timeline.playheadFrame);
  const fps = useTimelineStore((s) => s.project.settings.fps);
  const setClipOpacityTrack = useTimelineStore((s) => s.controller.setClipOpacityTrack);

  if (!clip) return null;

  const track = clip.opacityTrack;
  const animated = hasOpacityTrack(track);

  // undefined means "clear the track", which the controller takes as [].
  const submit = (points: ReturnType<typeof nextOpacityTrack> | undefined) => {
    setClipOpacityTrack(clipId, points ?? []);
  };

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1" data-opacity-keyframes>
      <div className="flex items-center justify-between">
        <label className="text-2xs uppercase tracking-wide text-text-muted">{t('Opacity Keyframes')}</label>
        {animated && (
          <button
            onClick={() => submit(undefined)}
            data-reset-opacity-track
            className="text-2xs text-text-muted underline decoration-dotted transition hover:text-text-secondary"
          >
            {t('Reset')}
          </button>
        )}
      </div>
      <div className="rounded border border-surface-3 bg-surface-2 px-2 py-1">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <div className="flex flex-wrap items-center gap-1">
            {(track ?? []).map((point) => (
              <button
                key={point.frame}
                title={t('Frame {frame}: {value}% — click to remove', { frame: point.frame, value: opacityPercent(point.value) })}
                onClick={() => submit(removeOpacityKeyframe(track, point.frame))}
                data-opacity-keyframe={point.frame}
                className="rounded bg-surface-4/60 px-1 py-0.5 font-mono text-[8px] text-text-secondary hover:bg-red-500/20 hover:text-red-300"
              >
                f{point.frame}:{opacityPercent(point.value)}%
              </button>
            ))}
          </div>
          <button
            onClick={() => submit(nextOpacityTrack(track, playhead, clip.opacity, fps))}
            data-add-keyframe="opacity"
            className="rounded border border-surface-4 px-1 py-0.5 text-[9px] text-text-secondary hover:bg-white/10 hover:text-text-primary"
          >
            {t('+ Keyframe')}
          </button>
        </div>
        {track && track.length >= 2 && (
          <select
            value={track[0].easing ?? 'linear'}
            onChange={(event) =>
              submit(withOpacityEasing(track, event.target.value as MotionEasing))}
            data-easing="opacity"
            aria-label={t('Opacity keyframe easing')}
            className="mt-1 w-full rounded border border-surface-3 bg-surface-1 px-1 py-0.5 text-[9px] text-text-secondary focus:border-accent focus:outline-none"
          >
            <option value="linear">{t('Linear')}</option>
            <option value="easeIn">{t('Ease in')}</option>
            <option value="easeOut">{t('Ease out')}</option>
            <option value="easeInOut">{t('Ease in-out')}</option>
          </select>
        )}
      </div>
      {!animated && (
        <p className="text-[10px] text-text-muted">
          {t("No keyframes — opacity follows the clip's static value. Add two or more to animate.")}
        </p>
      )}
    </div>
  );
}

/**
 * Silence removal, with its settings exposed (upstream PR #426).
 *
 * Before this the button ran with hardcoded values, so a pass that cut too much
 * or too little could not be adjusted — the only recourse was undo. The two
 * duration controls mirror upstream's Minimum Pause and Speech Padding, in
 * milliseconds. Threshold has no upstream counterpart: upstream decides silence
 * from an on-device speech mask, while this port measures an RMS envelope, which
 * makes the level itself a real user-facing decision.
 *
 * Ranges come from `SILENCE_LIMITS`, the same bounds the main process and the
 * Agent tool schema use, so the slider cannot express a value a removal would
 * refuse. Values are saved by the main process, not here, so a removal the Agent
 * runs with no arguments uses exactly what these controls show.
 */
function SilenceRemovalControls({
  onRemove,
  working,
  status,
}: {
  onRemove: () => void;
  working: boolean;
  status: string | null;
}) {
  const t = useTranslation();
  const { settings, update, reset, isModified } = useSilenceSettings();
  const showSilenceSpans = useMediaPanelStore((state) => state.showSilenceSpans);
  const toggleSilenceSpans = useMediaPanelStore((state) => state.toggleSilenceSpans);

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1">
      <div className="flex items-center justify-between pt-1">
        <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Audio')}</label>
        {isModified && (
          <button
            onClick={reset}
            className="text-2xs text-text-muted underline decoration-dotted transition hover:text-text-secondary"
          >
            {t('Reset')}
          </button>
        )}
      </div>

      <SilenceSlider
        id="silence-minimum-pause"
        label={t('Minimum Pause')}
        title={t('Silent gaps shorter than this are left alone.')}
        value={settings?.minSilenceSec ?? DEFAULT_SILENCE_CONFIG.minSilenceSec}
        min={SILENCE_LIMITS.minSilenceSec.min}
        max={SILENCE_LIMITS.minSilenceSec.max}
        step={0.05}
        disabled={settings === null || working}
        format={formatMilliseconds}
        onChange={(minSilenceSec) => update({ minSilenceSec })}
      />
      <SilenceSlider
        id="silence-speech-padding"
        label={t('Speech Padding')}
        title={t('Audio kept either side of speech, so a transient is not clipped. Not applied where the silence reaches the start or end of the source.')}
        value={settings?.edgePaddingSec ?? DEFAULT_SILENCE_CONFIG.edgePaddingSec}
        min={SILENCE_LIMITS.edgePaddingSec.min}
        max={SILENCE_LIMITS.edgePaddingSec.max}
        step={0.025}
        disabled={settings === null || working}
        format={formatMilliseconds}
        onChange={(edgePaddingSec) => update({ edgePaddingSec })}
      />
      <SilenceSlider
        id="silence-threshold"
        label={t('Threshold')}
        title={t('Audio quieter than this counts as silence. Lower values cut only near-digital silence.')}
        value={settings?.thresholdDb ?? DEFAULT_SILENCE_CONFIG.thresholdDb}
        min={SILENCE_LIMITS.thresholdDb.min}
        max={SILENCE_LIMITS.thresholdDb.max}
        step={1}
        disabled={settings === null || working}
        format={(value) => `${Math.round(value)} dB`}
        onChange={(thresholdDb) => update({ thresholdDb })}
      />

      <button
        onClick={onRemove}
        disabled={working}
        className="mt-0.5 rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary transition hover:border-surface-4 hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {working ? t('Analyzing…') : t('Remove Silence')}
      </button>
      <label
        className="flex cursor-pointer items-center gap-1.5 text-2xs text-text-secondary"
        title={t('Shade the silent spans on audio clips; click a shaded span to remove just that gap.')}
      >
        <input
          type="checkbox"
          checked={showSilenceSpans}
          onChange={(event) => toggleSilenceSpans(event.target.checked)}
          className="accent-[var(--color-accent)]"
        />
        {t('Mark silent spans on the timeline')}
      </label>
      {status && (
        <span className="text-2xs text-text-muted" role="status">
          {status}
        </span>
      )}
    </div>
  );
}

/** Milliseconds read better than fractional seconds at these magnitudes. */
function formatMilliseconds(seconds: number): string {
  return `${Math.round(seconds * 1000)} ms`;
}

/**
 * One bounded silence control: label, live value, and a range input.
 *
 * A range input rather than a free-text number field, because `min`/`max`/`step`
 * make an out-of-range value unreachable rather than something to reject after
 * the fact. The readout carries the units so the label stays short enough for
 * the panel at its narrowest.
 */
function SilenceSlider({
  id,
  label,
  title,
  value,
  min,
  max,
  step,
  disabled,
  format,
  onChange,
}: {
  id: string;
  label: string;
  title: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="truncate text-2xs text-text-muted" title={title}>
          {label}
        </label>
        <span className="text-2xs tabular-nums text-text-secondary">{format(value)}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        title={title}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="w-full accent-accent disabled:opacity-40"
      />
    </div>
  );
}

/**
 * Bulk editor for a multi-clip selection.
 *
 * Every control writes the whole selection through the controller's batched
 * property path, so restyling a selection is one undo step. Controls show the
 * shared value when the selection agrees and "Mixed" when it does not, matching
 * upstream's multi-select behaviour rather than pretending one clip is authoritative.
 */
function MultiClipInspector() {
  const t = useTranslation();
  const setSelectedClipsBlendMode = useTimelineStore((s) => s.setSelectedClipsBlendMode);
  const setSelectedClipsOpacity = useTimelineStore((s) => s.setSelectedClipsOpacity);
  const setSelectedClipsFade = useTimelineStore((s) => s.setSelectedClipsFade);
  const controller = useTimelineStore((s) => s.controller);
  const fps = useTimelineStore((s) => s.project.settings.fps);
  // A marquee drag freezes this panel on the pre-drag selection while the band
  // keeps updating the live one. The bulk setters below read that live set, so
  // they would write to clips the panel does not show; keep them inert until
  // the drag ends and the two selections agree again.
  const marqueeActive = useTimelineStore((s) => s.marqueeAnchorIds !== null);

  const clips = useTimelineStore(useShallow(selectedRegion));
  const visualClips = clips.filter((item) => item.type !== 'audio');
  const userPresets = useGradePresetsStore((state) => state.presets);
  const sharedBlendMode = sharedValue(visualClips.map((item) => item.blendMode ?? 'normal'));
  const sharedOpacity = sharedValue(visualClips.map((item) => item.opacity));
  const sharedFadeIn = sharedValue(clips.map((item) => item.fadeInFrames ?? 0));
  const sharedFadeOut = sharedValue(clips.map((item) => item.fadeOutFrames ?? 0));

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="panel-header flex items-center justify-between px-3">
        <h2 className="text-[11px] font-medium text-text-secondary">{t('Inspector')}</h2>
        <span className="text-[10px] text-text-muted">{t('{count} clips', { count: clips.length })}</span>
      </div>

      <div className="space-y-3 px-3 py-3">
        <p className="text-2xs text-text-muted">
          {t('Changes apply to all {count} selected clips as one undoable edit.', { count: clips.length })}
        </p>

        {visualClips.length > 0 && (
          <>
            <div className="flex flex-col gap-1">
              <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Blend Mode')}</label>
              <select
                value={sharedBlendMode ?? 'mixed'}
                disabled={marqueeActive}
                onChange={(e) => {
                  if (e.target.value !== 'mixed') {
                    setSelectedClipsBlendMode(e.target.value as BlendMode);
                  }
                }}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
              >
                {sharedBlendMode === undefined && (
                  <option value="mixed">{t('Mixed')}</option>
                )}
                {BLEND_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {BLEND_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Opacity')}</label>
                <span className="text-2xs text-text-secondary tabular-nums">
                  {sharedOpacity === undefined ? t('Mixed') : `${Math.round(sharedOpacity * 100)}%`}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={sharedOpacity === undefined ? 100 : Math.round(sharedOpacity * 100)}
                disabled={marqueeActive}
                onChange={(e) => setSelectedClipsOpacity(parseInt(e.target.value, 10) / 100)}
                aria-label={t('Opacity for the selected clips')}
                className="w-full accent-accent"
              />
            </div>

            {/* Grade a whole selection with one named look (upstream #157).
                A shot-carrying row reframes every selected clip as well as
                recoloring it — the option text says so. */}
            {visualClips.length > 0 && visualClips.every((clip) => supportsMediaAdjustmentControls(clip.type)) && (
              <div className="flex flex-col gap-1">
                <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Grade Preset')}</label>
                <select
                  value=""
                  onChange={(event) => {
                    const preset = [...GRADE_PRESETS, ...userPresets]
                      .find((candidate) => candidate.id === event.target.value);
                    if (preset) {
                      // Saved presets link the whole selection in the same one
                      // undo step; a built-in clears the link (see
                      // ColorGradeControls.applyPreset). The selection is
                      // already explicit, so the opt-in propagation boxes live
                      // in the single-clip block only.
                      const isUserPreset = userPresets.some((candidate) => candidate.id === preset.id);
                      applyGradePresetTo(controller, visualClips.map((item) => item.id), preset, isUserPreset);
                    }
                  }}
                  aria-label={t('Apply grade preset to the selected clips')}
                  data-grade-preset-multi
                  className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
                >
                  <option value="" disabled>
                    {t('Apply to all {count} clips…', { count: visualClips.length })}
                  </option>
                  <optgroup label={t('Built-in')}>
                    {GRADE_PRESETS.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.label}
                      </option>
                    ))}
                  </optgroup>
                  {userPresets.length > 0 && (
                    <optgroup label={t('My presets')}>
                      {userPresets.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {presetOptionLabel(preset)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
            )}
          </>
        )}

        <div className="flex flex-col gap-1">
          <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Fades (seconds)')}</label>
          <div className="flex gap-2">
            <div className="flex flex-1 flex-col gap-0.5">
              <span className="text-2xs text-text-muted">{t('In')}{sharedFadeIn === undefined ? t(' (mixed)') : ''}</span>
              <input
                type="number"
                min={0}
                step={0.1}
                value={sharedFadeIn === undefined ? '' : (sharedFadeIn / fps).toFixed(1)}
                disabled={marqueeActive}
                onChange={(e) =>
                  setSelectedClipsFade(Math.round(parseFloat(e.target.value || '0') * fps), undefined)
                }
                aria-label={t('Fade in seconds for the selected clips')}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
              />
            </div>
            <div className="flex flex-1 flex-col gap-0.5">
              <span className="text-2xs text-text-muted">{t('Out')}{sharedFadeOut === undefined ? t(' (mixed)') : ''}</span>
              <input
                type="number"
                min={0}
                step={0.1}
                value={sharedFadeOut === undefined ? '' : (sharedFadeOut / fps).toFixed(1)}
                disabled={marqueeActive}
                onChange={(e) =>
                  setSelectedClipsFade(undefined, Math.round(parseFloat(e.target.value || '0') * fps))
                }
                aria-label={t('Fade out seconds for the selected clips')}
                className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs text-text-primary focus:border-accent focus:outline-none"
              />
            </div>
          </div>
        </div>

        {visualClips.length > 0 && (
          <div className="flex flex-col gap-1">
            <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Label Color')}</label>
            <div className="flex flex-wrap gap-1">
              {CLIP_LABEL_COLORS.map(({ color, label }) => (
                <button
                  key={label}
                  title={t(label)}
                  onClick={() => {
                    controller.applyClipProperties(
                      visualClips.map((c) => c.id),
                      'Set clip color',
                      (draft) => {
                        if (color) draft.color = color;
                        else delete draft.color;
                        return true;
                      },
                    );
                  }}
                  className="h-5 w-5 rounded-full border-2 border-transparent transition hover:border-white/40"
                  style={{
                    backgroundColor: color || '#1e1e2e',
                    ...(color ? {} : {
                      backgroundImage: 'linear-gradient(45deg, #333 25%, transparent 25%, transparent 75%, #333 75%), linear-gradient(45deg, #333 25%, transparent 25%, transparent 75%, #333 75%)',
                      backgroundSize: '6px 6px',
                      backgroundPosition: '0 0, 3px 3px',
                    }),
                  }}
                />
              ))}
            </div>
          </div>
        )}

        {visualClips.length === 0 && (
          <p className="text-2xs text-text-muted">
            {t("Audio only — compositing properties don't apply.")}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The no-selection Inspector header (upstream PR #526): the clapperboard icon
 * and "Project Settings" title on the left, the project duration at the right.
 * Upstream uses the SF Symbol "movieclapper"; lucide's Clapperboard is the
 * same symbol in the Windows icon set. The strings match upstream's
 * localization catalog keys verbatim ("Project Settings", "Canvas").
 */
export function ProjectSettingsHeader({ durationLabel }: { durationLabel: string }) {
  return (
    <div className="panel-header flex items-center gap-2 px-3" data-project-settings-header>
      <Clapperboard aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
      <h2 className="truncate text-[11px] font-medium text-text-secondary">Project Settings</h2>
      <span className="ml-auto shrink-0 text-[10px] text-text-muted tabular-nums">
        {durationLabel}
      </span>
    </div>
  );
}

/**
 * Editable project settings: resolution, frame rate and aspect ratio
 * (upstream PR #417).
 *
 * Aspect ratio offers the preset ratios plus a custom `width:height` entry that
 * preserves the current short edge. Quality scales the short edge while keeping
 * the ratio. Every change is one undoable edit and re-fits existing clips, so
 * preview and export follow the new canvas.
 */
export function ProjectSettingsSection({ children }: { children?: React.ReactNode }) {
  const t = useTranslation();
  const settings = useTimelineStore((s) => s.project.settings);
  const applyProjectSettings = useTimelineStore((s) => s.applyProjectSettings);
  const [customOpen, setCustomOpen] = useState(false);

  const { width, height, fps } = settings;

  const handleAspectPreset = useCallback(
    (id: string) => {
      if (id === 'custom') {
        setCustomOpen(true);
        return;
      }
      const preset = findAspectPreset(id);
      if (preset) applyProjectSettings({ width: preset.width, height: preset.height });
    },
    [applyProjectSettings],
  );

  const handleQualityPreset = useCallback(
    (id: string) => {
      const quality = findQualityPreset(id);
      if (!quality) return;
      applyProjectSettings(resolutionForQuality(quality, { width, height }));
    },
    [applyProjectSettings, width, height],
  );

  const currentAspectPreset = ASPECT_PRESETS.find((preset) =>
    aspectPresetMatches(preset, width, height),
  );
  const currentQualityPreset = QUALITY_PRESETS.find((preset) =>
    qualityPresetMatches(preset, { width, height }),
  );

  return (
    <>
      <InspectorSection title="Canvas">
        {children}
        <div className="flex items-center gap-3 text-[10px]">
          <label htmlFor="project-quality" className="text-text-muted">
            {t('Resolution')}
          </label>
          <span className="ml-auto flex items-center gap-2">
            <span className="text-text-secondary tabular-nums">
              {width} x {height}
            </span>
            <select
              id="project-quality"
              value={currentQualityPreset?.id ?? 'custom'}
              onChange={(e) => handleQualityPreset(e.target.value)}
              className="rounded border border-surface-3 bg-surface-2 px-1 py-0.5 text-[10px] text-text-primary focus:border-accent focus:outline-none"
            >
              {!currentQualityPreset && <option value="custom">{t('Custom')}</option>}
              {QUALITY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </span>
        </div>

        <div className="flex items-center gap-3 text-[10px]">
          <label htmlFor="project-fps" className="text-text-muted">
            {t('Frame Rate')}
          </label>
          <select
            id="project-fps"
            value={String(fps)}
            onChange={(e) => applyProjectSettings({ fps: Number(e.target.value) })}
            className="ml-auto rounded border border-surface-3 bg-surface-2 px-1 py-0.5 text-[10px] text-text-primary focus:border-accent focus:outline-none"
          >
            {FPS_OPTIONS.includes(fps) ? null : <option value={String(fps)}>{fps} fps</option>}
            {FPS_OPTIONS.map((option) => (
              <option key={option} value={String(option)}>
                {option} fps
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-3 text-[10px]">
          <label htmlFor="project-aspect" className="text-text-muted">
            {t('Aspect Ratio')}
          </label>
          <span className="ml-auto flex items-center gap-2">
            <span className="text-text-secondary tabular-nums">
              {aspectRatioLabel(width, height)}
            </span>
            <select
              id="project-aspect"
              value={currentAspectPreset?.id ?? 'current'}
              onChange={(e) => handleAspectPreset(e.target.value)}
              className="rounded border border-surface-3 bg-surface-2 px-1 py-0.5 text-[10px] text-text-primary focus:border-accent focus:outline-none"
            >
              {!currentAspectPreset && <option value="current">{t('Custom')}</option>}
              {ASPECT_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
              <option value="custom">{t('Custom…')}</option>
            </select>
          </span>
        </div>
      </InspectorSection>

      {customOpen && (
        <CustomAspectRatioEditor
          width={width}
          height={height}
          onClose={() => setCustomOpen(false)}
        />
      )}
    </>
  );
}

const FPS_OPTIONS = [24, 25, 30, 48, 50, 60];

/**
 * Custom `width:height` entry. Shows the resolution the ratio resolves to, or
 * the refusal reason, and only enables Apply for a valid edited ratio — the same
 * gating as upstream's CustomAspectRatioSheet.
 */
function CustomAspectRatioEditor({
  width,
  height,
  onClose,
}: {
  width: number;
  height: number;
  onClose: () => void;
}) {
  const t = useTranslation();
  const applyProjectSettings = useTimelineStore((s) => s.applyProjectSettings);
  const context = { width, height };
  const initial = customRatioInput(context);
  const [horizontal, setHorizontal] = useState(initial.horizontal);
  const [vertical, setVertical] = useState(initial.vertical);

  const changed = horizontal !== initial.horizontal || vertical !== initial.vertical;
  let resolution: { width: number; height: number } | null = null;
  let message: string | null = null;
  try {
    resolution = customRatioResolution(context, horizontal, vertical);
  } catch (err) {
    message = err instanceof Error ? err.message : t('Enter a valid aspect ratio.');
  }

  return (
    <section className="border-b border-white/10 px-3 py-3">
      <h3 className="mb-1 text-[10px] font-semibold text-text-primary">{t('Custom Aspect Ratio')}</h3>
      <p className="mb-2 text-2xs text-text-muted">{t('Changing the ratio preserves the shorter edge.')}</p>
      <div className="flex items-end gap-2">
        <div className="flex flex-1 flex-col gap-0.5">
          <label htmlFor="aspect-horizontal" className="text-2xs text-text-muted">
            {t('Width')}
          </label>
          <input
            id="aspect-horizontal"
            value={horizontal}
            onChange={(e) => setHorizontal(e.target.value)}
            inputMode="decimal"
            className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs tabular-nums text-text-primary focus:border-accent focus:outline-none"
          />
        </div>
        <span className="pb-1.5 text-xs text-text-muted">:</span>
        <div className="flex flex-1 flex-col gap-0.5">
          <label htmlFor="aspect-vertical" className="text-2xs text-text-muted">
            {t('Height')}
          </label>
          <input
            id="aspect-vertical"
            value={vertical}
            onChange={(e) => setVertical(e.target.value)}
            inputMode="decimal"
            className="w-full rounded border border-surface-3 bg-surface-2 px-2 py-1 text-xs tabular-nums text-text-primary focus:border-accent focus:outline-none"
          />
        </div>
      </div>

      <p
        className={`mt-2 text-2xs ${message ? 'text-red-400' : 'text-text-muted'}`}
        role={message ? 'alert' : undefined}
      >
        {message ?? t('Resolution {width} x {height}', { width: resolution!.width, height: resolution!.height })}
      </p>

      <div className="mt-2 flex justify-end gap-2">
        <button
          onClick={onClose}
          className="rounded border border-surface-3 bg-surface-2 px-2 py-1 text-2xs text-text-primary transition hover:bg-surface-3"
        >
          {t('Cancel')}
        </button>
        <button
          disabled={!resolution || !changed}
          onClick={() => {
            if (!resolution) return;
            applyProjectSettings(resolution);
            onClose();
          }}
          className="rounded border border-accent bg-accent/20 px-2 py-1 text-2xs text-text-primary transition hover:bg-accent/30 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {t('Apply')}
        </button>
      </div>
    </section>
  );
}

/** The one value every entry shares, or undefined when they differ. */
function sharedValue<T>(values: T[]): T | undefined {
  if (values.length === 0) return undefined;
  const [first] = values;
  return values.every((value) => value === first) ? first : undefined;
}

function InspectorSection({
  title,
  titleLang,
  children,
}: {
  title: string;
  /** Locale the title actually rendered in, for screen-reader lang metadata. */
  titleLang?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="border-b border-white/10 px-3 py-3">
      <h3 lang={titleLang} className="mb-2 text-[10px] font-semibold text-text-primary">{title}</h3>
      <div className="space-y-2">{children}</div>
    </section>
  );
}


/**
 * Color label picker — assigns a visual tag color to clips for timeline organization.
 * Uses the existing clip.color field (hex string).
 */
const CLIP_LABEL_COLORS: readonly { color: string; label: MessageKey }[] = [
  { color: '', label: 'None' },
  { color: '#ef4444', label: 'Red' },
  { color: '#f97316', label: 'Orange' },
  { color: '#eab308', label: 'Yellow' },
  { color: '#22c55e', label: 'Green' },
  { color: '#06b6d4', label: 'Cyan' },
  { color: '#3b82f6', label: 'Blue' },
  { color: '#8b5cf6', label: 'Purple' },
  { color: '#ec4899', label: 'Pink' },
  { color: '#78716c', label: 'Gray' },
];

function ColorLabelPicker({ clipId, currentColor }: { clipId: string; currentColor?: string }) {
  const t = useTranslation();
  const controller = useTimelineStore((s) => s.controller);

  const handleColorChange = (color: string) => {
    controller.applyClipProperties([clipId], 'Set clip color', (draft) => {
      if (color) draft.color = color;
      else delete draft.color;
      return true;
    });
  };

  return (
    <div className="flex flex-col gap-1 border-t border-white/10 pt-1">
      <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Label')}</label>
      <div className="flex flex-wrap gap-1">
        {CLIP_LABEL_COLORS.map(({ color, label }) => (
          <button
            key={label}
            title={t(label)}
            onClick={() => handleColorChange(color)}
            className={`h-5 w-5 rounded-full border-2 transition ${
              (currentColor ?? '') === color
                ? 'border-white scale-110'
                : 'border-transparent hover:border-white/40'
            }`}
            style={{
              backgroundColor: color || '#1e1e2e',
              ...(color ? {} : {
                backgroundImage: 'linear-gradient(45deg, #333 25%, transparent 25%, transparent 75%, #333 75%), linear-gradient(45deg, #333 25%, transparent 25%, transparent 75%, #333 75%)',
                backgroundSize: '6px 6px',
                backgroundPosition: '0 0, 3px 3px',
              }),
            }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * AI description for the clip's asset (#118 AI half).
 * Explicit Describe only (button or `describe_media` tool) — never
 * automatic. Shows the stored sentence when present, otherwise the
 * provider/model that will be billed before submission (mirroring the
 * Generated row's `provider / model` wording), with progress, failure,
 * and retry states on the button itself.
 */
function AssetDescription({ clipId }: { clipId: string }) {
  const t = useTranslation();
  const asset = useTimelineStore((s) => {
    const clip = s.getScopeTimeline().clips.find((c) => c.id === clipId);
    if (!clip) return undefined;
    return s.project.media.find((m) => m.id === clip.assetId);
  });
  const controller = useTimelineStore((s) => s.controller);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [visionLabel, setVisionLabel] = useState('');

  useEffect(() => {
    if (visionLabel || asset?.type === 'audio') return;
    void window.palmier.ai.getProviders().then((res) => {
      const list = res as Array<{ name?: string; hasKey?: boolean; model?: string }> | undefined;
      const usable = Array.isArray(list) ? list.find((p) => p.hasKey && p.model) : undefined;
      if (usable?.name && usable?.model) setVisionLabel(`${usable.name} / ${usable.model}`);
    }).catch(() => {});
  }, [visionLabel, asset?.type]);

  if (!asset || asset.type === 'audio') return null;
  const description = asset.aiDescription ?? '';

  async function handleDescribe() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await window.palmier.media.describe({
        assetId: asset!.id,
        assetPath: asset!.path,
        assetType: asset!.type,
        ...(asset!.thumbnailPath ? { thumbnailPath: asset!.thumbnailPath } : {}),
        ...(typeof asset!.width === 'number' ? { assetWidth: asset!.width } : {}),
        ...(typeof asset!.height === 'number' ? { assetHeight: asset!.height } : {}),
      }) as { success: boolean; description?: string; provider?: string; model?: string; error?: string };
      if (!res.success || typeof res.description !== 'string') {
        setError(res.error ?? t('Description failed.'));
        return;
      }
      controller.setAssetDescription(asset!.id, res.description);
      useProjectStore.getState().markDirty();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-1 border-t border-white/10 pt-1">
      <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Description')}</label>
      {description ? (
        <p className="text-[10px] leading-4 text-text-secondary" title={description}>
          {description}
        </p>
      ) : (
        <p className="text-[10px] text-text-muted">
          {visionLabel ? t('No description — uses {provider}, billed to your key.', { provider: visionLabel }) : t('No description — uses your AI provider, billed to your key.')}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void handleDescribe()}
          disabled={busy}
          title={
            visionLabel
              ? t('Describe with {provider} — billed to your key (one vision request)', { provider: visionLabel })
              : t('Describe with your AI provider — billed to your key (one vision request)')
          }
          className="rounded border border-white/15 px-2 py-0.5 text-[10px] text-text-secondary hover:bg-white/10 disabled:opacity-60"
        >
          {busy ? t('Describing…') : error ? t('Retry description') : description ? t('Refresh description') : t('Describe (AI)')}
        </button>
        {visionLabel && !description && (
          <span className="text-[10px] tabular-nums text-text-muted">{visionLabel}</span>
        )}
      </div>
      {error && (
        <p role="alert" className="text-[10px] text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Generation provenance display (upstream PR #570).
 * Shows provider, model, cost, and the reference image the run was
 * conditioned on, when the clip was AI-generated.
 */
export function GenerationInfo({ clipId }: { clipId: string }) {
  const t = useTranslation();
  const asset = useTimelineStore((s) => {
    const clip = s.getScopeTimeline().clips.find((c) => c.id === clipId);
    if (!clip) return undefined;
    return s.project.media.find((m) => m.id === clip.assetId);
  });

  if (!asset?.generatedBy) return null;

  const { provider, model, costCredits } = asset.generatedBy;
  // Provenance stores the local path the generation read; the row shows the
  // file name and keeps the full path in the tooltip, as other paths do here.
  const reference = asset.generatedBy.referenceImagePath?.trim() ?? '';
  const referenceName = reference ? reference.split(/[\\/]/).pop() : '';

  return (
    <div className="flex flex-col gap-1 border-t border-white/10 pt-1">
      <label className="text-2xs text-text-muted uppercase tracking-wide">{t('Generated')}</label>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px]">
        <span className="text-text-secondary">
          {provider} / {model}
        </span>
        {typeof costCredits === "number" && (
          <span className="text-text-muted tabular-nums">
            {costCredits} cr
          </span>
        )}
        {referenceName && (
          <span className="max-w-[190px] truncate text-text-muted" title={reference}>
            ref {referenceName}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Selected media asset panel (upstream PR #491): with no clip selected and
 * exactly one library asset selected, the Inspector shows that asset --
 * a compact identity header, the file-info rows upstream puts in its Info
 * popover, and the generation provenance the model carries. Shown inline
 * rather than in a popover (see lib/media-asset-info.ts); the AI-edit
 * action tiles upstream prioritises here have no Windows asset actions to
 * run, so none are presented. Falls back to the project view (children)
 * when the selected id no longer resolves to an asset.
 */
function MediaAssetInspector({
  assetId,
  children,
}: {
  assetId: string | null;
  children: React.ReactNode;
}) {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  const asset = useTimelineStore((s) =>
    assetId ? s.project.media.find((m) => m.id === assetId) : undefined,
  );
  const fps = useTimelineStore((s) => s.project.settings.fps);

  if (!asset) return <>{children}</>;

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div lang={resolveMessageLocale(MESSAGES, activeLocale, 'Inspector')} className="panel-header flex items-center px-3 text-[11px] font-medium text-text-secondary">
        {t('Inspector')}
      </div>
      <MediaAssetInfo asset={asset} fps={fps} />
    </div>
  );
}

/** Identity header, file rows and provenance for one media asset. */
export function MediaAssetInfo({ asset, fps }: { asset: MediaAsset; fps: number }) {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  const TypeIcon =
    asset.type === 'video' ? Film : asset.type === 'audio' ? Music2 : ImageIcon;
  const provenance = mediaAssetProvenance(asset);

  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3">
        <TypeIcon className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden />
        <span className="truncate text-xs text-text-primary" title={asset.filename}>
          {asset.filename}
        </span>
        <span className="ml-auto shrink-0 text-[10px] capitalize text-text-muted">
          {asset.type}
        </span>
      </div>

      <InspectorSection title={t('File')} titleLang={messageLang('File')}>
        {mediaAssetInfoRows(asset, fps).map((row) => (
          <InspectorValue key={row.label} label={t(row.label)} labelLang={messageLang(row.label)} value={row.value} />
        ))}
      </InspectorSection>

      {provenance && (
        <InspectorSection title={t('Generated')} titleLang={messageLang('Generated')}>
          <InspectorValue label={t('Model')} labelLang={messageLang('Model')} value={provenance.modelLine} />
          {typeof provenance.costCredits === 'number' && (
            <InspectorValue label={t('Cost')} labelLang={messageLang('Cost')} value={provenance.costCredits + ' cr'} />
          )}
          {provenance.referenceName && (
            <div className="flex items-center gap-3 text-[10px]">
              <span lang={messageLang('Reference')} className="text-text-muted">{t('Reference')}</span>
              <span
                className="ml-auto max-w-[190px] truncate text-right text-text-secondary"
                title={provenance.referencePath}
              >
                {provenance.referenceName}
              </span>
            </div>
          )}
        </InspectorSection>
      )}
    </>
  );
}

function InspectorValue({ label, labelLang, value }: { label: string; labelLang?: string; value: string }) {
  return (
    <div className="flex items-center gap-3 text-[10px]">
      <span lang={labelLang} className="text-text-muted">{label}</span>
      <span
        className="ml-auto max-w-[190px] truncate text-right text-text-secondary"
        title={value}
      >
        {value}
      </span>
    </div>
  );
}



