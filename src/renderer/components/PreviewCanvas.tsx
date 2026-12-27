/**
 * PreviewCanvas — renders the composited frame output at 60fps.
 *
 * Architecture:
 * - Receives raw RGBA buffers from the main process (via IPC) after
 *   the native Rust compositor produces them.
 * - Paints to a <canvas> using putImageData (fastest path for raw pixel data).
 * - Uses requestAnimationFrame to throttle re-paints and avoid tearing.
 * - Scales the canvas to fit the container while preserving aspect ratio.
 */

import React, { useRef, useEffect, useCallback, useState } from 'react';
import { GuideOverlay } from './preview/GuideOverlay';
import { ShapeOverlay } from './preview/ShapeOverlay';
import { CaptionPreviewOverlay } from './preview/CaptionPreviewOverlay';
import { useUiStore } from '../store/ui';
import { useTimelineStore } from '../store/timeline';
import { canRenderPreview } from '../hooks/useEditorSync';
import { carriesAuthoredChange } from '../../shared/editor/controller';
import { isPreviewFrameStamp, type PreviewFrameStamp } from '../../shared/preview/histogram-wire';
import { PreviewScopeReporter } from '../lib/preview-scope-reporter';
import { mayPaintPreviewFrame, scopeViewOfProject, stampMatchesScopeView } from '../lib/preview-scope-view';

interface PreviewCanvasProps {
  /** Project canvas width in pixels */
  width: number;
  /** Project canvas height in pixels */
  height: number;
  emptyMessage?: string;
}

export function PreviewCanvas({ width, height, emptyMessage }: PreviewCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const imageDataRef = useRef<ImageData | null>(null);
  const rafRef = useRef<number>(0);
  const pendingFrameRef = useRef<{ bytes: Uint8ClampedArray; stamp: PreviewFrameStamp | null; epoch: number } | null>(null);
  const scopeEpochRef = useRef(0);
  const lastPaintedStampRef = useRef<{ stamp: PreviewFrameStamp; epoch: number } | null>(null);
  const scopeReporterRef = useRef<PreviewScopeReporter | null>(null);
  const [displayScale, setDisplayScale] = useState(1);
  const guides = useUiStore((s) => s.guides);
  // Upstream PR #511: while the caption preview is published over the
  // footage it takes the viewer's overlay slot (its transform overlay is
  // not drawn at the same time), and nothing is rendered when it is off.
  const captionPreviewActive = useUiStore(
    (s) => s.captionPreviewEngaged && s.captionPreviewEnabled,
  );

  // Compute display scale to fit container
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width: cw, height: ch } = entry.contentRect;
        const scale = Math.min(cw / width, ch / height, 1);
        setDisplayScale(scale);
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [width, height]);

  // Scope metadata follows only pixels that were actually painted.
  useEffect(() => {
    const reporter = new PreviewScopeReporter(report => window.palmier.preview.histogramPainted(
      report.kind === 'painted' && !canRenderPreview()
        ? { kind: 'clear', throughGeneration: report.stamp.generation } : report,
    ));
    scopeReporterRef.current = reporter;
    const initial = useTimelineStore.getState();
    let previousRevision = initial.controller.getHistoryRevision();
    let previousHistoryEpoch = initial.controller.getHistoryEpoch();
    const unsub = useTimelineStore.subscribe((state, previous) => {
      const revision = state.controller.getHistoryRevision();
      const historyEpoch = state.controller.getHistoryEpoch();
      const p = state.project, old = previous.project;
      const rootMoved = p.timeline.playheadFrame !== old.timeline.playheadFrame;
      const contentChanged = state.controller !== previous.controller || revision !== previousRevision
        || historyEpoch !== previousHistoryEpoch || p.createdAt !== old.createdAt || p.updatedAt !== old.updatedAt
        || p.settings.width !== old.settings.width || p.settings.height !== old.settings.height
        || (p !== old && !state.isPlaying && carriesAuthoredChange(old, p));
      previousRevision = revision; previousHistoryEpoch = historyEpoch;
      if (contentChanged) {
        scopeEpochRef.current += 1;
        lastPaintedStampRef.current = null;
        reporter.clear();
      } else if (state.isPlaying && !previous.isPlaying) {
        reporter.clear();
      } else if (!state.isPlaying && rootMoved) {
        lastPaintedStampRef.current = null;
        reporter.clear();
      }
      if (!state.isPlaying && previous.isPlaying) {
        const last = lastPaintedStampRef.current;
        if (last && canRenderPreview() && last.epoch === scopeEpochRef.current
          && stampMatchesScopeView(last.stamp, scopeViewOfProject(p))) reporter.painted(last.stamp);
      }
    });
    return () => { unsub(); reporter.dispose(); scopeReporterRef.current = null; lastPaintedStampRef.current = null; };
  }, []);

  // Initialize canvas context and ImageData
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    scopeEpochRef.current += 1;
    lastPaintedStampRef.current = null;
    pendingFrameRef.current = null;
    scopeReporterRef.current?.clear();
    canvas.width = width;
    canvas.height = height;
    imageDataRef.current = new ImageData(width, height);
  }, [width, height]);

  // Paint loop — only paints when a new frame is pending
  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    const pending = pendingFrameRef.current;
    const imageData = imageDataRef.current;

    if (canvas && pending && imageData) {
      pendingFrameRef.current = null;
      const state = useTimelineStore.getState();
      const stamp = pending.stamp;
      const view = scopeViewOfProject(state.project);
      const ready = state.isPlaying || canRenderPreview();
      if (!mayPaintPreviewFrame(state.isPlaying, ready, pending.epoch, scopeEpochRef.current, stamp, view)) {
        // A paused frame queued just before a mirror/peer hold is not
        // authorized to replace the current bitmap. A settled redraw will
        // supply the current root frame. Don't erase an already accepted
        // newer scope with an older rejected frame.
        const last = lastPaintedStampRef.current;
        const lastStillCurrent = ready && last && last.epoch === scopeEpochRef.current
          && stampMatchesScopeView(last.stamp, view);
        if (!lastStillCurrent) {
          lastPaintedStampRef.current = null;
          scopeReporterRef.current?.clear();
        } else if (stamp) {
          scopeReporterRef.current?.clear(stamp.generation);
          if (stamp.generation >= last.stamp.generation) lastPaintedStampRef.current = null;
        }
      } else if (pending.bytes.length === imageData.data.length) {
        imageData.data.set(pending.bytes);
        const ctx = canvas.getContext('2d', { alpha: true });
        if (ctx) {
          ctx.putImageData(imageData, 0, 0);
          if (stamp && pending.epoch === scopeEpochRef.current
            && stampMatchesScopeView(stamp, view)) {
            lastPaintedStampRef.current = { stamp, epoch: pending.epoch };
            if (!state.isPlaying && ready) scopeReporterRef.current?.painted(stamp);
          } else {
            lastPaintedStampRef.current = null;
            if (!state.isPlaying) scopeReporterRef.current?.clear();
          }
        } else {
          lastPaintedStampRef.current = null;
          scopeReporterRef.current?.clear();
        }
      } else {
        lastPaintedStampRef.current = null;
        scopeReporterRef.current?.clear();
      }
    }

    rafRef.current = requestAnimationFrame(paint);
  }, []);

  // Start/stop paint loop
  useEffect(() => {
    rafRef.current = requestAnimationFrame(paint);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [paint]);

  // Subscribe to composited frames from main process
  useEffect(() => {
    const unsub = window.palmier.on('preview:frame', (frameBuffer: unknown, rawStamp: unknown) => {
      if (frameBuffer instanceof ArrayBuffer || ArrayBuffer.isView(frameBuffer)) {
        const bytes = frameBuffer instanceof ArrayBuffer
          ? new Uint8ClampedArray(frameBuffer)
          : new Uint8ClampedArray(
              (frameBuffer as Uint8Array).buffer,
              (frameBuffer as Uint8Array).byteOffset,
              (frameBuffer as Uint8Array).byteLength,
            );

        // Only accept correctly sized buffers
        if (bytes.length === width * height * 4) {
          const stamp = isPreviewFrameStamp(rawStamp) && rawStamp.width === width && rawStamp.height === height ? rawStamp : null;
          pendingFrameRef.current = { bytes, stamp, epoch: scopeEpochRef.current };
        }
      }
    });

    return unsub;
  }, [width, height]);

  const displayWidth = Math.round(width * displayScale);
  const displayHeight = Math.round(height * displayScale);

  return (
    <div
      ref={containerRef}
      className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-black"
    >
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        style={{
          width: `${displayWidth}px`,
          height: `${displayHeight}px`,
          imageRendering: 'auto',
        }}
        className="block bg-black"
      />
      <GuideOverlay
        guides={guides}
        width={width}
        height={height}
        displayWidth={displayWidth}
        displayHeight={displayHeight}
      />
      {captionPreviewActive ? (
        <CaptionPreviewOverlay
          displayWidth={displayWidth}
          displayHeight={displayHeight}
        />
      ) : (
        <ShapeOverlay
          width={width}
          height={height}
          displayWidth={displayWidth}
          displayHeight={displayHeight}
        />
      )}
      {emptyMessage && (
        <div className="pointer-events-none absolute text-center text-xs text-text-muted">
          {emptyMessage}
        </div>
      )}
    </div>
  );
}
