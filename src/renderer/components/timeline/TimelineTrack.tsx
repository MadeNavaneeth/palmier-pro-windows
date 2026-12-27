/**
 * TimelineTrack — a single track lane that renders its clips.
 * Handles click-to-position-playhead, playhead scrub, and drop-to-add from the
 * media bin (drag a compatible asset to insert a clip at the drop position).
 */

import React, { useCallback, useState } from 'react';
import type { Track, Clip } from '../../../shared/types/project';
import { useTimelineStore } from '../../store/timeline';
import { TimelineClip } from './TimelineClip';
import { effectiveSpeed } from '../../../shared/media/source-time';
import {
  ASSET_DND_MIME,
  getDraggingAsset,
  getDroppedFilePath,
  isAssetCompatibleWithTrack,
} from '../../lib/dnd';
import { formatImportErrors } from '../../../shared/media/import-summary';
import { useProjectStore } from '../../store/project';
import { useActiveLocale, useTranslation } from '../../lib/localization';
import { MESSAGES, type MessageKey } from '../../../shared/localization/messages';
import { resolveMessageLocale, type MessageParams } from '../../../shared/localization/localization';

/** A drop failure: a catalog key (re-rendered in the active locale) or a verbatim main-process error string. */
type DropError =
  | { kind: 'message'; key: MessageKey; params?: MessageParams }
  | { kind: 'text'; text: string };

interface TimelineTrackProps {
  track: Track;
  clips: Clip[];
  /**
   * Lane-background drag starts a rubber-band marquee (R1). The parent owns
   * the geometry because the band can span tracks; scrubbing stays on the
   * ruler, and a plain click still seeks via handleTrackClick.
   */
  onLaneMouseDown?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

export function TimelineTrack({ track, clips, onLaneMouseDown }: TimelineTrackProps) {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  const viewport = useTimelineStore((s) => s.viewport);
  const viewportWidth = useTimelineStore((s) => s.viewportWidth);
  const drag = useTimelineStore((s) => s.drag?.mode === 'slip' ? s.drag : null);
  const media = useTimelineStore((s) => s.project.media);
  const setPlayhead = useTimelineStore((s) => s.setPlayhead);
  const deselectAll = useTimelineStore((s) => s.deselectAll);
  const placeAssets = useTimelineStore((s) => s.placeAssets);
  const importAndPlaceAssets = useTimelineStore((s) => s.importAndPlaceAssets);
  const snapFrame = useTimelineStore((s) => s.snapFrame);
  const selectedGap = useTimelineStore((s) => s.selectedGap);
  const selectGap = useTimelineStore((s) => s.selectGap);
  const controller = useTimelineStore((s) => s.controller);
  const inFrame = useTimelineStore((s) => s.getScopeTimeline().inFrame);
  const outFrame = useTimelineStore((s) => s.getScopeTimeline().outFrame);
  const anySoloed = useTimelineStore((s) => s.getTracks().some((t) => t.soloed));

  // Frame where a dragged asset would land (null when not dragging over).
  const [dropFrame, setDropFrame] = useState<number | null>(null);
  const [dropError, setDropError] = useState<DropError | null>(null);

  const frameFromClientX = useCallback(
    (clientX: number, rect: DOMRect) => {
      const localX = clientX - rect.left;
      return Math.max(0, Math.round(localX / viewport.pixelsPerFrame) + viewport.scrollFrame);
    },
    [viewport.pixelsPerFrame, viewport.scrollFrame],
  );

  const handleTrackClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;
      if (target !== e.currentTarget) return;
      const rect = e.currentTarget.getBoundingClientRect();
      setPlayhead(frameFromClientX(e.clientX, rect));
      deselectAll();
    },
    [frameFromClientX, setPlayhead, deselectAll],
  );

  const handleTrackMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      onLaneMouseDown?.(e);
    },
    [onLaneMouseDown],
  );

  // ─── Drop-to-add from the media bin ─────────────────────────────────────────

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const isFileDrop = e.dataTransfer.types.includes('Files');
      const asset = getDraggingAsset();
      const acceptsLibraryAsset = asset && isAssetCompatibleWithTrack(asset.type, track.type);
      if (track.locked || (!isFileDrop && !acceptsLibraryAsset)) {
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
        return;
      }
      // preventDefault enables the drop; only do it for a valid target.
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      const rect = e.currentTarget.getBoundingClientRect();
      setDropFrame(snapFrame(frameFromClientX(e.clientX, rect)));
    },
    [track.locked, track.type, frameFromClientX, snapFrame],
  );

  const handleDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDropFrame(null);
    }
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDropFrame(null);
      setDropError(null);

      const rect = e.currentTarget.getBoundingClientRect();
      const frame = snapFrame(frameFromClientX(e.clientX, rect));

      if (e.dataTransfer.types.includes('Files')) {
        const paths = Array.from(e.dataTransfer.files)
          .map((file) => getDroppedFilePath(file, window.palmier.media.getPathForFile))
          .filter((filePath): filePath is string => Boolean(filePath));

        if (paths.length === 0) {
          setDropError({ kind: 'message', key: 'Windows did not provide a readable file path.' });
          return;
        }

        // SRT and VTT files dropped on a video track import as caption clips (R3).
        const srtPaths = paths.filter((p) => /\.(srt|vtt)$/i.test(p));
        const mediaPaths = paths.filter((p) => !/\.(srt|vtt)$/i.test(p));
        for (const subPath of srtPaths) {
          if (track.type !== 'video') {
            setDropError({ kind: 'message', key: 'Subtitles drop on a video track.' });
            continue;
          }
          try {
            const response = await fetch(`file:///${encodeURI(subPath).replace(/#/g, '%23')}`);
            const content = await response.text();
            const isVtt = subPath.toLowerCase().endsWith('.vtt');
            const ids = isVtt
              ? controller.importVtt(track.id, content, frame)
              : controller.importSrt(track.id, content, frame);
            if (ids.length > 0) {
              useTimelineStore.setState({ selectedClipIds: new Set(ids) });
              useProjectStore.getState().markDirty();
            } else {
              setDropError({ kind: 'message', key: 'No usable subtitles found in that file.' });
            }
          } catch {
            setDropError({ kind: 'message', key: 'Could not read {name}.', params: { name: subPath.split(/[\\/]/).pop() ?? '' } });
          }
        }
        if (mediaPaths.length === 0) return;
        const imported = await window.palmier.media.importPaths(mediaPaths);
        if (imported.files.length === 0) {
          {
            const importedError = formatImportErrors(imported.errors);
            setDropError(importedError ? { kind: 'text', text: importedError } : { kind: 'message', key: 'No supported media files found.' });
          }
          return;
        }

        const placed = importAndPlaceAssets(imported.files, track.id, frame);
        if (placed.clipIds.length > 0) {
          useTimelineStore.setState({ selectedClipIds: new Set(placed.clipIds) });
          setPlayhead(frame);
        }
        if (imported.errors?.length) {
          const importedError = formatImportErrors(imported.errors);
          if (importedError) setDropError({ kind: 'text', text: importedError });
        }
        useProjectStore.getState().markDirty();
        return;
      }

      const dragged = getDraggingAsset();
      const assetId = e.dataTransfer.getData(ASSET_DND_MIME) || dragged?.id;
      const assetType = dragged?.type;
      if (!assetId || track.locked) return;
      if (assetType && !isAssetCompatibleWithTrack(assetType, track.type)) return;

      const clipIds = placeAssets([assetId], track.id, frame);
      if (clipIds.length === 0) return;
      useTimelineStore.setState({ selectedClipIds: new Set(clipIds) });
      setPlayhead(frame);
      useProjectStore.getState().markDirty();
    },
    [
      track.id,
      track.locked,
      track.type,
      frameFromClientX,
      snapFrame,
      placeAssets,
      importAndPlaceAssets,
      setPlayhead,
    ],
  );

  const handleTrackDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      const rect = e.currentTarget.getBoundingClientRect();
      selectGap(track.id, frameFromClientX(e.clientX, rect));
    },
    [frameFromClientX, selectGap, track.id],
  );

  const bgColor = track.type === 'video' ? 'bg-surface-0/50' : 'bg-surface-0/30';
  const lockOverlay = track.locked ? 'opacity-50 pointer-events-none' : '';
  const dropX =
    dropFrame !== null ? (dropFrame - viewport.scrollFrame) * viewport.pixelsPerFrame : 0;
  const soloDim = anySoloed && !track.soloed;

  return (
    <div
      className={`relative h-12 border-b border-surface-3 ${bgColor} ${lockOverlay} ${soloDim ? 'opacity-30 saturate-[0.4]' : ''} ${dropFrame !== null ? 'ring-1 ring-inset ring-accent/40' : ''}`}
      onClick={handleTrackClick}
      onMouseDown={handleTrackMouseDown}
      onDoubleClick={handleTrackDoubleClick}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      data-track-id={track.id}
    >
      {inFrame !== undefined && outFrame !== undefined && outFrame > inFrame && (
        <div
          className="absolute inset-y-0 border-x border-amber-300/30 bg-amber-300/[0.06] pointer-events-none"
          style={{
            left: `${(inFrame - viewport.scrollFrame) * viewport.pixelsPerFrame}px`,
            width: `${(outFrame - inFrame) * viewport.pixelsPerFrame}px`,
          }}
        />
      )}
      {selectedGap?.trackId === track.id && (
        <div
          className="absolute inset-y-0 z-10 border-x border-amber-300/70 bg-amber-300/15 pointer-events-none"
          style={{
            left: `${(selectedGap.startFrame - viewport.scrollFrame) * viewport.pixelsPerFrame}px`,
            width: `${(selectedGap.endFrame - selectedGap.startFrame) * viewport.pixelsPerFrame}px`,
          }}
          data-selected-gap
        />
      )}
      {/* Track grid lines (subtle) */}
      <div className="absolute inset-0 pointer-events-none opacity-10">
        <div className="h-full w-full" style={{
          backgroundImage: `repeating-linear-gradient(90deg, transparent, transparent ${viewport.pixelsPerFrame * 30 - 1}px, var(--color-surface-4) ${viewport.pixelsPerFrame * 30 - 1}px, var(--color-surface-4) ${viewport.pixelsPerFrame * 30}px)`,
          backgroundPosition: `${-viewport.scrollFrame * viewport.pixelsPerFrame}px 0`,
        }} />
      </div>

      {/* Slip source extent: where this asset's full source would sit around
          the fixed clip rectangle. Clip the overlay to the visible lane. */}
      {drag?.slip && clips.map((clip) => {
        const plan = drag.slip?.plan;
        const window = plan?.status === 'ready' ? plan.windows.find(w => w.clipId === clip.id) : undefined;
        if (clip.id !== drag.clipId && !window) return null;
        const asset = media.find(a => a.id === clip.assetId);
        if (!asset || viewportWidth <= 0) return null;
        const inPoint = window?.inPoint ?? clip.inPoint;
        const speed = effectiveSpeed(clip.speed);
        const x = (clip.startFrame - viewport.scrollFrame) * viewport.pixelsPerFrame;
        const left = Math.max(0, x - inPoint / speed * viewport.pixelsPerFrame);
        const right = Math.min(viewportWidth, x + (asset.duration - inPoint) / speed * viewport.pixelsPerFrame);
        if (!Number.isFinite(left) || !Number.isFinite(right) || right <= left) return null;
        return (
          <div key={clip.id} aria-hidden="true" data-slip-source-extent={clip.id}
            className="pointer-events-none absolute inset-y-1 rounded-sm border border-dashed border-accent/80 bg-accent/10"
            style={{ left, width: right - left }} />
        );
      })}

      {/* Clips */}
      {clips.map((clip) => (
        <TimelineClip key={clip.id} clip={clip} />
      ))}

      {/* Drop indicator */}
      {dropFrame !== null && (
        <div
          className="absolute top-0 bottom-0 z-20 w-0.5 bg-accent pointer-events-none"
          style={{ left: `${dropX}px` }}
        />
      )}

      {dropError && (
        <button
          type="button"
          lang={dropError.kind === 'message' ? messageLang(dropError.key) : 'en'}
          onClick={() => setDropError(null)}
          className="absolute bottom-1 right-2 z-30 max-w-72 truncate rounded border border-red-500/40 bg-red-950/90 px-2 py-1 text-[9px] text-red-200"
          title={t('Dismiss import error')}
        >
          {dropError.kind === 'message' ? t(dropError.key, dropError.params) : dropError.text}
        </button>
      )}

      {/* Hidden indicator */}
      {!track.visible && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <span className="text-2xs text-text-muted opacity-50">
            {track.type === 'audio' ? t('Muted') : t('Hidden')}
          </span>
        </div>
      )}
    </div>
  );
}
