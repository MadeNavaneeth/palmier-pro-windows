/**
 * TimelineClip — a single clip rendered on a track lane.
 * Supports: selection, drag-to-move, trim handles (left/right edges),
 * and a context menu whose entries are gated individually (Save as audio,
 * Duplicate, nest/flatten/open #155, speed, settings copy/paste, link
 * management #462).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Clip } from '../../../shared/types/project';
import { useTimelineStore } from '../../store/timeline';
import {
  resolveClipDragIntent,
  showsTrimHandles,
} from '../../lib/timeline-clip-hit';
import { titleParagraphDetail, visibleClipDetail } from '../../lib/timeline-clip-detail';
import { clipTrimSeconds } from '../../../shared/media/source-time';
import { slicePeaks } from '../../../shared/audio/waveform';
import { getWaveformPeaks } from '../../lib/waveform-cache';
import { filmstripLayout } from '../../../shared/media/filmstrip';
import { getFilmstrip } from '../../lib/filmstrip-cache';
import { normalizeGain } from '../../../shared/audio/normalize';
import { frameToTimecode } from '../../../shared/utils/time';
import { useMediaPanelStore } from '../../store/media-panel';
import { useProjectStore } from '../../store/project';
import { silenceSpanRects } from '../../../shared/editor/silence-scoping';
import { getSilenceSpans } from '../../lib/silence-spans-cache';
import { titleEditStartStyle, titleStyleWrites } from './title-edit';
import type { TitleEditStartStyle } from './title-edit';
import type { RippleRange } from '../../../shared/editor/ripple';
import type { SilentRange } from '../../../shared/audio/silence-detector';
import { useActiveLocale, useTranslation } from '../../lib/localization';
import { MESSAGES, type MessageKey } from '../../../shared/localization/messages';
import { resolveMessageLocale } from '../../../shared/localization/localization';

interface TimelineClipProps {
  clip: Clip;
}

const CLIP_COLORS: Record<string, string> = {
  video: 'bg-indigo-600/80 border-indigo-400/50',
  audio: 'bg-emerald-600/80 border-emerald-400/50',
  image: 'bg-amber-600/80 border-amber-400/50',
  title: 'bg-pink-600/80 border-pink-400/50',
  generated: 'bg-purple-600/80 border-purple-400/50',
};

export function TimelineClip({ clip }: TimelineClipProps) {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  const viewport = useTimelineStore((s) => s.viewport);
  const selectedClipIds = useTimelineStore((s) => s.selectedClipIds);
  const hoveredClipId = useTimelineStore((s) => s.hoveredClipId);
  const selectClip = useTimelineStore((s) => s.selectClip);
  const setHoveredClip = useTimelineStore((s) => s.setHoveredClip);
  const startDrag = useTimelineStore((s) => s.startDrag);
  const toolMode = useTimelineStore((s) => s.toolMode);
  const slipWindow = useTimelineStore((s) => {
    const plan = s.drag.slip?.plan;
    return plan?.status === 'ready' ? plan.windows.find(w => w.clipId === clip.id) : undefined;
  });

  const clipRef = useRef<HTMLDivElement>(null);
  const slipMouseDown = useRef(false);

  const isSelected = selectedClipIds.has(clip.id);
  const isHovered = hoveredClipId === clip.id;

  // ─── Save as audio (#562) ────────────────────────────────────────────────
  const fps = useTimelineStore((s) => s.getProjectFps());
  const settingsHeight = useTimelineStore((s) => s.project.settings.height);
  const asset = useTimelineStore((s) => s.project.media.find((m) => m.id === clip.assetId));
  const isOffline = useTimelineStore(
    (s) => Boolean(asset && s.offlinePaths.has(asset.path)),
  );
  const canSaveAudio =
    (clip.type === 'video' || clip.type === 'audio') && Boolean(asset?.audioCodec);
  // Viewport-fixed coordinates: the clip body is overflow-hidden, which would
  // clip an absolutely-positioned menu on short clips.
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  // ─── Detach / relink audio (#462 surface) ─────────────────────────────────
  const controller = useTimelineStore((s) => s.controller);
  const setClipSpeed = useTimelineStore((s) => s.setClipSpeed);
  const setClipPan = useTimelineStore((s) => s.setClipPan);
  const duplicateSelected = useTimelineStore((s) => s.duplicateSelected);
  const nestSelected = useTimelineStore((s) => s.nestSelected);
  const flattenCompound = useTimelineStore((s) => s.flattenCompound);
  const openCompoundClip = useTimelineStore((s) => s.openCompoundClip);
  const selectedCount = selectedClipIds.size;

  // ─── Armed media swap (#500 surface) ──────────────────────────────────────
  const armedSwap = useMediaPanelStore((s) => s.armedSwap);
  const armMediaSwap = useMediaPanelStore((s) => s.armMediaSwap);
  const cancelMediaSwap = useMediaPanelStore((s) => s.cancelMediaSwap);
  const isArmedForSwap = armedSwap?.clipId === clip.id;
  const canArmSwap =
    (clip.type === 'video' || clip.type === 'audio' || clip.type === 'image')
    && !isOffline;
  // Upstream cancels an armed swap when the timeline changes under it.
  // The store verifies the same fingerprint at completion time; this effect
  // makes the cancellation visible immediately instead of at pick time.
  useEffect(() => {
    if (!isArmedForSwap || !armedSwap) return;
    const current = useTimelineStore
      .getState()
      .getScopeTimeline()
      .clips.find((candidate) => candidate.id === clip.id);
    if (!current) {
      cancelMediaSwap();
      return;
    }
    const fingerprint = [current.trackId, current.startFrame, current.durationFrames, current.assetId].join(':');
    if (fingerprint !== armedSwap.fingerprint) cancelMediaSwap();
  }, [isArmedForSwap, armedSwap, clip.id, clip.trackId, clip.startFrame, clip.durationFrames, clip.assetId, cancelMediaSwap]);

  // ─── Normalize audio (R5) ────────────────────────────────────────────────
  const [normalizing, setNormalizing] = useState(false);
  async function handleNormalize() {
    setMenuPos(null);
    if (!asset) return;
    setNormalizing(true);
    try {
      const analysis = await window.palmier.media.volumeAnalysis(asset.path);
      if (!analysis.success) {
        console.warn('[normalize]', analysis.error);
        return;
      }
      // Target −3 dBFS peak; gain is applied through clip volume.
      const targetDb = -3;
      const currentPeakDb = analysis.maxVolumeDb ?? 0;
      const gain = normalizeGain(currentPeakDb, targetDb);
      const newVolume = Math.min(1, Math.max(0, (clip.volume ?? 1) * gain));
      controller.applyClipProperties(
        [clip.id],
        'Normalize audio',
        (draft) => {
          draft.volume = newVolume;
          return true;
        },
      );
    } finally {
      setNormalizing(false);
    }
  }

  const canDetach = clip.linkGroupId !== undefined;
  const canRelink =
    isSelected && selectedCount >= 2
    && new Set(
      controller
        .getClips()
        .filter((c) => selectedClipIds.has(c.id))
        .map((c) => c.type),
    ).size >= 2;

  const handleDetachAudio = useCallback(() => {
    setMenuPos(null);
    try {
      controller.unlinkClips([clip.id]);
    } catch {
      // Refusals (nothing linked, locked track) are non-actionable here.
    }
  }, [controller, clip.id]);

  const handleLinkSelected = useCallback(() => {
    setMenuPos(null);
    try {
      controller.linkClips([...selectedClipIds]);
    } catch {
      // Upstream's refusal messages do not belong in a toast on right-click.
    }
  }, [controller, selectedClipIds]);

  // ─── Nest / flatten (#155 slice 1) ────────────────────────────────────────
  // Same refusal policy as link management above: a nest/flatten that cannot
  // run (locked track, unknown id) selects nothing instead of toasting.
  const handleNestSelected = useCallback(() => {
    setMenuPos(null);
    nestSelected();
  }, [nestSelected]);

  const handleFlattenCompound = useCallback(() => {
    setMenuPos(null);
    flattenCompound(clip.id);
  }, [flattenCompound, clip.id]);

  // Double-click drills into a compound clip (#155 slice 2): the same
  // "double-click opens clip content" gesture titles already use for text
  // editing. Titles keep their editor; compounds have no text to edit.
  // A dangling compound refuses silently here — the explicit menu entry
  // below is the discoverable path, this is the fast one.
  const handleDoubleClick = useCallback((event: React.MouseEvent) => {
    if (clip.type !== 'compound') return;
    event.stopPropagation();
    openCompoundClip(clip.id);
  }, [clip.type, clip.id, openCompoundClip]);

  const handleOpenNested = useCallback(() => {
    setMenuPos(null);
    openCompoundClip(clip.id);
  }, [openCompoundClip, clip.id]);

  // ─── Audio waveform (R1 lane states) ─────────────────────────────────────
  const WAVEFORM_BUCKETS = 256;
  const FILMSTRIP_COUNT = 8;
  const [peaks, setPeaks] = useState<number[] | null>(null);
  const [strip, setStrip] = useState<string[] | null>(null);
  const audioPath = clip.type === 'audio' && !isOffline ? asset?.path : undefined;
  const videoPath = clip.type === 'video' && !isOffline ? asset?.path : undefined;

  useEffect(() => {
    if (!audioPath) {
      setPeaks(null);
      return;
    }
    let cancelled = false;
    const promise = getWaveformPeaks(audioPath, WAVEFORM_BUCKETS);
    if (!promise) {
      setPeaks(null);
      return;
    }
    promise
      .then((curve) => {
        if (!cancelled) setPeaks(curve);
      })
      .catch(() => {
        if (!cancelled) setPeaks(null);
      });
    return () => {
      cancelled = true;
    };
  }, [audioPath]);

  useEffect(() => {
    if (!videoPath) {
      setStrip(null);
      return;
    }
    let cancelled = false;
    const promise = getFilmstrip(videoPath, FILMSTRIP_COUNT);
    if (!promise) {
      setStrip(null);
      return;
    }
    promise
      .then((paths) => {
        if (!cancelled) setStrip(paths);
      })
      .catch(() => {
        if (!cancelled) setStrip(null);
      });
    return () => {
      cancelled = true;
    };
  }, [videoPath]);

  // ─── Shaded dead-air spans (#426 "Mark Silence") ──────────────────────────
  const showSilenceSpans = useMediaPanelStore((s) => s.showSilenceSpans);
  const [spans, setSpans] = useState<SilentRange[] | null>(null);
  useEffect(() => {
    if (!audioPath || !showSilenceSpans) {
      setSpans(null);
      return;
    }
    let cancelled = false;
    const promise = getSilenceSpans(audioPath);
    if (!promise) return;
    promise
      .then((ranges) => {
        if (!cancelled && ranges.length > 0) setSpans(ranges);
      })
      .catch(() => {
        if (!cancelled) setSpans(null);
      });
    return () => {
      cancelled = true;
    };
  }, [audioPath, showSilenceSpans]);

  const handleRemoveSpan = useCallback(
    (range: RippleRange) => {
      const report = controller.rippleDeleteRanges(clip.trackId, [range]);
      if (!report) {
        // The controller's own reason, not a guess at one: a locked track is
        // only one of the ways this refusal happens (nothing-to-shift and
        // no-change spans refuse too), and the guess used to claim it always.
        useMediaPanelStore.getState().setNotice(
          controller.getLastRippleRefusal()?.message
            ?? t('That span cannot be removed — a locked track blocks the ripple.'),
        );
        return;
      }
      useProjectStore.getState().markDirty();
    },
    [controller, clip.trackId, t],
  );




  // ─── Paste attributes (R1 checklist) ─────────────────────────────────────
  const [, setSnapshotVersion] = useState(0);
  const settingsSnapshot = controller.getSettingsSnapshot();
  const snapshotMatches =
    settingsSnapshot !== null
    && settingsSnapshot.kind === clip.type
    && settingsSnapshot.sourceId !== clip.id;

  const handleCopySettings = useCallback(() => {
    setMenuPos(null);
    if (controller.copySettingsSnapshot(clip.id)) setSnapshotVersion((v) => v + 1);
  }, [controller, clip.id]);

  const pasteWith = useCallback(
    (fields?: Array<'transform' | 'opacity' | 'blendMode' | 'volume'>) => {
      setMenuPos(null);
      try {
        controller.pasteSettingsFromSnapshot([clip.id], fields);
      } catch {
        // Kind/unknown refusals are non-actionable from the menu.
      }
      setSnapshotVersion((v) => v + 1);
    },
    [controller, clip.id],
  );

  // Position and size
  const left = (clip.startFrame - viewport.scrollFrame) * viewport.pixelsPerFrame;
  const width = clip.durationFrames * viewport.pixelsPerFrame;
  // Text and overlays inside the clip body are width-gated; the clip rect,
  // selection and hit-testing are not (#372).
  const detail = visibleClipDetail(width);
  // Titles render a wrapped paragraph, not the label-plus-duration stack
  // other clip types use (#482); same width gate, own clamp bound.
  const titleDetail = titleParagraphDetail(width);
  const titleText = clip.type === 'title' ? (clip.text || clip.assetId) : undefined;

  // Render the planner's source window without changing the authoritative clip.
  const sourceIn = slipWindow?.inPoint ?? clip.inPoint;
  const sourceOut = slipWindow?.outPoint ?? clip.outPoint;

  /** Visible filmstrip slots for the clip's trimmed window. */
  const stripSlots = useMemo(() => {
    if (clip.type !== 'video' || !strip || width < 24) return null;
    const totalSeconds = asset ? Math.max(0.04, asset.duration / fps) : 1;
    const startSec = sourceIn / fps;
    const endSec = sourceOut / fps;
    return filmstripLayout(strip.length, totalSeconds, startSec, endSec).map(
      (slot) => ({ ...slot, src: strip[slot.index] }),
    );
  }, [clip.type, strip, width, asset, fps, sourceIn, sourceOut]);

  // Waveform bars for the clip's trimmed window (audio clips, R1).
  const waveformBars = useMemo(() => {
    if (clip.type !== 'audio' || !peaks || width < 8) return null;
    const totalSeconds = asset ? Math.max(1, asset.duration / fps) : 1;
    const startRatio = sourceIn / fps / totalSeconds;
    const endRatio = sourceOut / fps / totalSeconds;
    return slicePeaks(
      peaks,
      startRatio,
      endRatio,
      Math.min(180, Math.max(8, Math.floor(width / 2))),
    );
  }, [clip.type, peaks, width, asset, fps, sourceIn, sourceOut]);

  // Silence bands in body-local pixels; empty until detection resolves.
  const silenceBands = useMemo(() => {
    // The click-to-delete overlays must not swallow a Trim-tool body drag.
    if (toolMode === 'trim' || !spans || !showSilenceSpans || width < 8) return [];
    return silenceSpanRects(clip, fps, viewport.pixelsPerFrame, spans).filter(
      (rect) => rect.width >= 1,
    );
  }, [toolMode, spans, showSilenceSpans, width, clip, fps, viewport.pixelsPerFrame]);

  // Color based on clip type
  const colorClass = CLIP_COLORS[clip.type] || CLIP_COLORS.video;

  // Fade ramp widths in pixels (visual handles on the clip).
  const fadeInPx = (clip.fadeInFrames ?? 0) * viewport.pixelsPerFrame;
  const fadeOutPx = (clip.fadeOutFrames ?? 0) * viewport.pixelsPerFrame;

  // ─── Mouse handlers ──────────────────────────────────────────────────────

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (e.button !== 0) return;
      slipMouseDown.current = false;
      const rect = clipRef.current?.getBoundingClientRect();
      if (!rect) return;
      const intent = resolveClipDragIntent(
        e.clientX - rect.left, rect.width, toolMode, e.shiftKey, e.altKey, e.ctrlKey,
      );
      // Modifier clicks in the Trim body select/deselect once instead of
      // initiating a slip. Shift on either edge still requests ripple trim.
      if (intent.mode === 'select') {
        const state = useTimelineStore.getState();
        if (state.drag.mode === 'slip') state.cancelDrag();
        return;
      }
      if (intent.mode === 'move' || intent.mode === 'slip') {
        if (!isSelected || (intent.mode === 'slip' && e.altKey)) {
          selectClip(clip.id, e.ctrlKey || e.shiftKey, !e.altKey);
        }
        // Body slip selects on mouse-down, not again on the click emitted
        // after release (which would toggle an additive selection twice).
        slipMouseDown.current = intent.mode === 'slip';
      }
      startDrag(intent.mode, clip.id, e.clientX, clip.startFrame, intent.ripple, intent.singleHalf);
    },
    [clip.id, clip.startFrame, toolMode, isSelected, selectClip, startDrag],
  );

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (slipMouseDown.current) {
        slipMouseDown.current = false;
        return;
      }
      selectClip(clip.id, e.ctrlKey || e.shiftKey, !e.altKey);
    },
    [clip.id, selectClip],
  );

  // ─── Title inline editing (R3) ───────────────────────────────────────────
  const setTitleText = useTimelineStore((s) => s.setTitleText);
  const [editingTitle, setEditingTitle] = useState<string | null>(null);
  const [titleFontSize, setTitleFontSize] = useState<string>('');
  const [titleColor, setTitleColor] = useState<string>('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleStartStyleRef = useRef<TitleEditStartStyle | null>(null);

  useEffect(() => {
    if (editingTitle !== null) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const startTitleEdit = useCallback(() => {
    const startStyle = titleEditStartStyle(clip);
    titleStartStyleRef.current = startStyle;
    setEditingTitle(clip.label ?? clip.text ?? 'Title');
    setTitleFontSize(String(Math.round(startStyle.sizeRatio * settingsHeight)));
    setTitleColor(startStyle.color);
  }, [clip, settingsHeight]);

  const commitTitle = useCallback(() => {
    if (editingTitle === null) return;
    setTitleText(clip.id, editingTitle);
    // Write back only the style fields the user changed since the edit
    // started (see titleStyleWrites): a field left at its seeded value
    // must not overwrite a concurrent change, and the seeded size's
    // pixel rounding must not become a spurious resize undo step.
    const startStyle = titleStartStyleRef.current;
    if (startStyle) {
      const writes = titleStyleWrites(startStyle, titleFontSize, titleColor, settingsHeight);
      if (writes.sizeRatio !== undefined) {
        const sizeRatio = writes.sizeRatio;
        useTimelineStore.getState().controller.applyClipProperties(
          [clip.id], 'Resize title', (draft) => { draft.titleSizeRatio = sizeRatio; return true; },
        );
      }
      if (writes.color !== undefined) {
        const color = writes.color;
        useTimelineStore.getState().controller.applyClipProperties(
          [clip.id], 'Recolor title', (draft) => { draft.titleColor = color; return true; },
        );
      }
    }
    titleStartStyleRef.current = null;
    setEditingTitle(null);
  }, [editingTitle, titleFontSize, titleColor, clip, settingsHeight, setTitleText]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!isSelected) selectClip(clip.id);
      setMenuPos({ x: e.clientX, y: e.clientY });
    },
    [clip.id, isSelected, selectClip],
  );

  const handleSaveAudio = useCallback(async () => {
    setMenuPos(null);
    if (!asset) return;
    // The clip's trimmed source window, through the same mapping export uses
    // (#68), baked into the extracted file.
    const trim = clipTrimSeconds(clip, fps);
    const result = await window.palmier.media.extractAudio(asset.path, {
      startSec: trim.start,
      endSec: trim.end,
    });
    if (result.success) {
      useTimelineStore.getState().importAssets([result.asset]);
    } else {
      useMediaPanelStore.getState().setNotice(result.error);
    }
  }, [asset, clip, fps]);

  // Don't render if off-screen
  if (left + width < 0) return null;

  return (
    <div
      ref={clipRef}
      data-clip-id={clip.id}
      className={`
        absolute top-1 bottom-1 flex items-center overflow-hidden rounded-sm border
        select-none transition-shadow
        ${toolMode === 'trim' ? 'cursor-ew-resize' : 'cursor-grab active:cursor-grabbing'}
        ${colorClass}
        ${isSelected ? 'ring-2 ring-accent ring-offset-1 ring-offset-surface-0 shadow-lg' : ''}
        ${isHovered && !isSelected ? 'brightness-110 shadow-md' : ''}
      `}
      data-armed-swap={isArmedForSwap || undefined}
      data-slip-preview={slipWindow ? true : undefined}
      style={{
        left: `${left}px`,
        width: `${Math.max(width, 4)}px`, // minimum 4px visible
      }}
      data-offline={isOffline || undefined}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      onDoubleClick={toolMode === 'pointer' && clip.type === 'compound' ? handleDoubleClick : undefined}
      onContextMenu={handleContextMenu}
      onMouseEnter={() => setHoveredClip(clip.id)}
      onMouseLeave={() => setHoveredClip(null)}
    >
      {/* Left trim handle — hidden on narrow clips so the body stays a move
          surface (#488) */}
      {showsTrimHandles(width) && (
        <div
          className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize bg-white/20 opacity-0 hover:opacity-100 transition-opacity"
          title={t('Trim start (Shift ripple, Alt this half only)')}
        />
      )}

      {/* Fade-in ramp */}
      {detail.fades && fadeInPx > 0 && (
        <div
          className="absolute left-0 top-0 bottom-0 pointer-events-none"
          style={{
            width: `${fadeInPx}px`,
            background: 'linear-gradient(to right, rgba(0,0,0,0.65), transparent)',
          }}
        >
          {fadeInPx > 30 && (
            <span className="absolute bottom-0.5 left-1 text-[7px] text-white/40 font-mono">
              {(clip.fadeInFrames ?? 0) / fps > 0.95
                ? `${Math.round((clip.fadeInFrames ?? 0) / fps)}s`
                : `${((clip.fadeInFrames ?? 0) / fps).toFixed(1)}s`}
            </span>
          )}
        </div>
      )}

      {/* Fade-out ramp */}
      {detail.fades && fadeOutPx > 0 && (
        <div
          className="absolute right-0 top-0 bottom-0 pointer-events-none"
          style={{
            width: `${fadeOutPx}px`,
            background: 'linear-gradient(to left, rgba(0,0,0,0.65), transparent)',
          }}
        >
          {fadeOutPx > 30 && (
            <span className="absolute bottom-0.5 right-1 text-[7px] text-white/40 font-mono">
              {(clip.fadeOutFrames ?? 0) / fps > 0.95
                ? `${Math.round((clip.fadeOutFrames ?? 0) / fps)}s`
                : `${((clip.fadeOutFrames ?? 0) / fps).toFixed(1)}s`}
            </span>
          )}
        </div>
      )}

      {/* Offline state: the source file is gone; relink from the media panel */}
      {isOffline && (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center bg-black/55 pointer-events-none"
          style={{
            backgroundImage:
              'repeating-linear-gradient(45deg, rgba(239,68,68,0.35) 0 6px, transparent 6px 12px)',
          }}
          data-offline-overlay
        >
          {width > 60 && (
            <span className="rounded-sm bg-red-950/80 px-1 text-[9px] font-medium text-red-200">
              {t('Offline')}
            </span>
          )}
        </div>
      )}

      {/* Filmstrip thumbnails — video clips (R1 lane states) */}
      {stripSlots && stripSlots.length > 0 && (
        <div className="absolute inset-0 z-0 overflow-hidden pointer-events-none">
          {stripSlots.map((slot) => (
            <img
              key={slot.index}
              src={`file://${slot.src}`}
              alt=""
              draggable={false}
              className="absolute top-0 h-full object-cover opacity-90"
              style={{
                left: `${slot.leftRatio * 100}%`,
                width: `${100 / stripSlots.length}%`,
              }}
            />
          ))}
        </div>
      )}

      {/* Color label stripe (top edge) — user-assigned clip color */}
      {clip.color && (
        <div
          className="absolute top-0 left-0 right-0 z-10 h-1 pointer-events-none"
          style={{ backgroundColor: clip.color }}
          title={t('Color: {color}', { color: clip.color })}
        />
      )}

      {/* Audio waveform — full-height bars under the label (R1) */}
      {waveformBars && (
        <div className="absolute inset-0 z-0 flex items-end gap-px overflow-hidden pointer-events-none opacity-50">
          {waveformBars.map((peak: number, i: number) => (
            <div
              key={i}
              className="flex-1 bg-white/70"
              style={{ height: `${Math.max(4, peak * 100)}%`, minWidth: 1 }}
            />
          ))}
        </div>
      )}

      {/* Shaded dead-air spans (#426): click one to ripple-remove just that gap */}
      {silenceBands.map((rect, index) => (
        <div
          key={`${rect.left}-${index}`}
          role="button"
          title={t('Silent span — click to remove it')}
          data-silence-span=""
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            handleRemoveSpan(rect.range);
          }}
          className="absolute inset-y-0 z-[5] cursor-pointer border-x border-red-400/40 bg-red-500/25 transition-colors hover:bg-red-500/45"
          style={{ left: `${rect.left}px`, width: `${Math.max(rect.width, 2)}px` }}
        />
      ))}

      {/* Edit-state badges: speed, pan, color grade visible at a glance */}
      {detail.badges && (clip.speed !== undefined && clip.speed !== 1
        || (clip.pan !== undefined && clip.pan !== 0)
        || clip.brightness !== undefined || clip.contrast !== undefined
        || clip.saturation !== undefined || clip.hueRotation !== undefined) && (
        <div className="absolute bottom-0.5 left-1 z-10 flex items-center gap-0.5 pointer-events-none">
          {clip.speed !== undefined && clip.speed !== 1 && (
            <span className="rounded-sm bg-indigo-900/80 px-0.5 font-mono text-[7px] text-indigo-200" title={t('Speed {speed}×', { speed: String(clip.speed) })}>
              {clip.speed}×
            </span>
          )}
          {clip.pan !== undefined && clip.pan !== 0 && (
            <span className="rounded-sm bg-sky-900/80 px-0.5 text-[7px] text-sky-200" title={t('Pan {value}', { value: `${clip.pan > 0 ? 'R' : 'L'}${Math.abs(clip.pan ?? 0).toFixed(1)}` })}>
              {clip.pan > 0 ? '▶' : '◀'}
            </span>
          )}
          {(clip.brightness || clip.contrast !== undefined && clip.contrast !== 1
            || clip.saturation !== undefined && clip.saturation !== 1
            || clip.hueRotation) && (
            <span className="h-2 w-2 rounded-full border border-white/30" style={{
              background: `conic-gradient(from 0deg, #ef4444, #eab308, #22c55e, #3b82f6, #ef4444)`,
              opacity: 0.8,
            }} title={t('Color graded')} />
          )}
        </div>
      )}

      {/* Clip content */}
      <div className="flex-1 min-w-0 px-1.5 py-0.5">
        {clip.type === 'title' && editingTitle !== null ? (
          <input
            ref={titleInputRef}
            value={editingTitle}
            onChange={(event) => setEditingTitle(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitTitle();
              if (event.key === 'Escape') {
                titleStartStyleRef.current = null;
                setEditingTitle(null);
              }
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            className="w-full rounded-sm border border-accent/60 bg-surface-0 px-1 text-2xs text-text-primary outline-none"
            aria-label={t('Title text')}
          />
        ) : clip.type === 'title' ? (
          // Titles show wrapped paragraph text filling the clip (#482):
          // no one-line label bar and no duration line stealing its second
          // line. The full text stays reachable as the tooltip and the
          // accessible name when the clamp ellipsizes the visible wrap.
          titleDetail.paragraph && titleText && (
            <span
              className="overflow-hidden whitespace-pre-wrap break-words text-2xs font-medium text-white/90"
              style={{
                display: '-webkit-box',
                WebkitBoxOrient: 'vertical',
                WebkitLineClamp: titleDetail.maxLines,
              }}
              title={titleText}
              aria-label={titleText}
              onDoubleClick={(event) => {
                event.stopPropagation();
                if (toolMode === 'pointer') startTitleEdit();
              }}
            >
              {titleText}
            </span>
          )
        ) : (
          <>
            {detail.label && (
              <span className="block truncate text-2xs font-medium text-white/90">
                {clip.label || clip.assetId}
              </span>
            )}
            {detail.timecode && (
              <span className="block truncate text-2xs text-white/50">
                {frameToTimecode(clip.durationFrames, fps)}
              </span>
            )}
          </>
        )}
      </div>

      {slipWindow && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border border-accent bg-surface-0/65">
          <span
            className="truncate px-1 text-[9px] font-mono text-white"
            title={t('Source window: {start} to {end}', {
              start: frameToTimecode(sourceIn, fps), end: frameToTimecode(sourceOut, fps),
            })}
            lang={messageLang('Source window: {start} to {end}')}
          >
            {t('Source window: {start} to {end}', {
              start: frameToTimecode(sourceIn, fps), end: frameToTimecode(sourceOut, fps),
            })}
          </span>
        </div>
      )}

      {/* Armed swap: dashed accent ring above selection styling */}
      {isArmedForSwap && (
        <div className="pointer-events-none absolute -inset-0.5 z-10 rounded-sm border border-dashed border-accent" />
      )}

      {/* Right trim handle */}
      {showsTrimHandles(width) && (
        <div
          className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize bg-white/20 opacity-0 hover:opacity-100 transition-opacity"
          title={t('Trim end (Shift ripple, Alt this half only)')}
        />
      )}

      {/* Context menu: Save as audio bakes this clip's trimmed source window
          into a standalone library asset (#562); Detach/Link expose the #462
          link management to the pointer. Fixed-positioned so the clip's
          overflow-hidden body cannot clip it. */}
      {menuPos && (
        <>
          {/* Click-away layer so the menu closes without a global listener. */}
          <div className="fixed inset-0 z-20" onClick={() => setMenuPos(null)} />
          <div
            role="menu"
            className="fixed z-30 min-w-32 rounded border border-white/15 bg-surface-2 py-0.5 shadow-lg"
            style={{ left: menuPos.x, top: menuPos.y }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              role="menuitem"
              lang={messageLang('Duplicate')}
              onClick={() => {
                setMenuPos(null);
                duplicateSelected();
              }}
              className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
            >
              {t('Duplicate')}
            </button>
            {clip.type === 'compound' && (
              <button
                role="menuitem"
                onClick={handleOpenNested}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Open nested timeline')}
              </button>
            )}
            {selectedCount > 0 && (
              <button
                role="menuitem"
                onClick={handleNestSelected}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Nest selected into sequence')}
              </button>
            )}
            {clip.type === 'compound' && (
              <button
                role="menuitem"
                onClick={handleFlattenCompound}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Flatten compound clip')}
              </button>
            )}
            {canSaveAudio && (
              <button
                role="menuitem"
                onClick={handleSaveAudio}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Save as audio')}
              </button>
            )}
            {canDetach && (
              <button
                role="menuitem"
                onClick={handleDetachAudio}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Detach audio (unlink)')}
              </button>
            )}
            {canRelink && (
              <button
                role="menuitem"
                onClick={handleLinkSelected}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {t('Link selected clips')}
              </button>
            )}
            {canArmSwap && (
              <button
                role="menuitem"
                onClick={() => {
                  setMenuPos(null);
                  if (isArmedForSwap) cancelMediaSwap();
                  else armMediaSwap(clip.id);
                }}
                className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
              >
                {isArmedForSwap ? t('Cancel media swap') : t('Swap media…')}
              </button>
            )}
            {(clip.type === 'video' || clip.type === 'image') && (
              <>
                <div className="my-0.5 h-px bg-white/10" />
                <div lang={messageLang('Speed')} className="px-2 py-0.5 text-[8px] font-semibold uppercase tracking-wide text-text-muted">
                  {t('Speed')}
                </div>
                {[0.5, 1, 2].map((rate) => (
                  <button
                    key={rate}
                    role="menuitem"
                    onClick={() => {
                      setMenuPos(null);
                      setClipSpeed(clip.id, rate);
                    }}
                    className={`block w-full px-2 py-1 text-left text-[10px] hover:bg-white/10 ${
                      (clip.speed ?? 1) === rate ? 'text-accent' : 'text-text-secondary'
                    }`}
                  >
                    {rate === 1 ? t('{rate}× speed (normal)', { rate }) : t('{rate}× speed', { rate })}
                  </button>
                ))}
              </>
            )}
            <button
              role="menuitem"
              onClick={handleCopySettings}
              className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
            >
              {t('Copy settings')}
            </button>
            {snapshotMatches && (
              <>
                <button
                  role="menuitem"
                  onClick={() => pasteWith()}
                  className="block w-full px-2 py-1 text-left text-[10px] text-text-primary hover:bg-white/10"
                >
                  {t('Paste settings')}
                </button>
                {clip.type === 'audio' ? (
                  <>
                    <button
                      role="menuitem"
                      onClick={() => pasteWith(['volume'])}
                      className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
                    >
                      {t('Paste volume only')}
                    </button>
                    <div className="my-0.5 h-px bg-white/10" />
                    <div className="px-2 py-0.5 text-[8px] font-semibold uppercase tracking-wide text-text-muted">
                      {t('Pan')}
                    </div>
                    {([
                      { v: -1, label: 'Left' },
                      { v: 0, label: 'Center' },
                      { v: 1, label: 'Right' },
                    ] as const satisfies readonly { v: number; label: MessageKey }[]).map(({ v, label }) => (
                      <button
                        key={label}
                        role="menuitem"
                        onClick={() => {
                          setMenuPos(null);
                          setClipPan(clip.id, v);
                        }}
                        className={`block w-full px-2 py-1 text-left text-[10px] hover:bg-white/10 ${
                          (clip.pan ?? 0) === v ? 'text-accent' : 'text-text-secondary'
                        }`}
                      >
                        {t('Pan {label}', { label: t(label) })}
                      </button>
                    ))}
                    <div className="my-0.5 h-px bg-white/10" />
                    <button
                      role="menuitem"
                      disabled={normalizing}
                      onClick={handleNormalize}
                      className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10 disabled:text-text-muted"
                    >
                      {normalizing ? t('Normalizing…') : t('Normalize volume')}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      role="menuitem"
                      onClick={() => pasteWith(['transform'])}
                      className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
                    >
                      {t('Paste position & scale')}
                    </button>
                    <button
                      role="menuitem"
                      onClick={() => pasteWith(['opacity'])}
                      className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
                    >
                      {t('Paste opacity only')}
                    </button>
                    <button
                      role="menuitem"
                      onClick={() => pasteWith(['blendMode'])}
                      className="block w-full px-2 py-1 text-left text-[10px] text-text-secondary hover:bg-white/10"
                    >
                      {t('Paste blend mode only')}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
