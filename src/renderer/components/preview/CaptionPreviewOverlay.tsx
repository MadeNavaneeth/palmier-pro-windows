/**
 * CaptionPreviewOverlay — the caption style preview over the timeline
 * viewer (upstream PR #511).
 *
 * Upstream moved the preview out of the small black box in the Captions
 * tab and onto the footage itself: one sample caption rendered in the
 * draft style at a normalized center, layered over the current frame
 * while the Captions tab is shown, draggable with center snapping and
 * center guides, explicitly switchable off, and turned off automatically
 * after a successful generate. It never touches the timeline, undo
 * history, the project, or exports — the center lives in transient UI
 * state (see the ui store) and this layer is not part of the composited
 * frame.
 *
 * Windows differences, stated plainly:
 * - The Captions panel has no caption style editor yet, so the sample
 *   renders in DEFAULT_TITLE_STYLE — the style generated captions are
 *   actually written with — rather than upstream's editable draft style.
 *   The overlay still shows what generation produces, over the footage.
 * - The position is preview-only transient state: dragging and arrow keys
 *   move the sample, but generated caption clips keep their placement, so
 *   the drag is for judging the look, not for placing captions.
 * - Upstream allows off-canvas placement (its tests place the center at
 *   1.4 / -0.4) and so does this layer: the drag is unbounded, per the
 *   shared placement math in shared/captions/preview.
 * - Keyboard movement and the close button are Windows additions: the
 *   sample is focusable, arrow keys nudge it (Shift for larger steps), and
 *   Escape or the tag's close button dismisses the preview.
 *
 * Pointer events belong to the sample and the close button alone: the
 * wrapper, guides, and tag are transparent to the viewer underneath, so
 * when the preview is dismissed (or anywhere else on the frame) timeline
 * interaction is never blocked.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Captions, X } from 'lucide-react';
import { useUiStore } from '../../store/ui';
import {
  CAPTION_PREVIEW_KEYBOARD_STEP,
  CAPTION_PREVIEW_LOOP_FRAMES,
  CAPTION_PREVIEW_SAMPLE_TEXT,
  captionPreviewFrameState,
  movedCaptionPreviewCenter,
  nudgedCaptionPreviewCenter,
  type CaptionPreviewCenter,
} from '../../../shared/captions/preview';
import type { TitleTextAnimationChoice } from '../../../shared/editor/title';
import {
  applyTitleFontCase,
  DEFAULT_TITLE_STYLE,
  TITLE_BACKGROUND_PADDING_DEFAULT,
} from '../../../shared/editor/title';

interface CaptionPreviewOverlayProps {
  /** Displayed frame size in CSS pixels, matching the canvas element. */
  displayWidth: number;
  displayHeight: number;
}

interface CaptionPreviewOverlayViewProps extends CaptionPreviewOverlayProps {
  /** Normalized preview center (snapped by the store setter). */
  center: CaptionPreviewCenter;
  onCenterChange: (center: CaptionPreviewCenter) => void;
  onDismiss: () => void;
  /** Text animation being previewed ('off' = the static sample). */
  animation: TitleTextAnimationChoice;
  /** Stored highlight tint for per-word presets (canonical #rrggbbaa). */
  highlightColor: string;
}

/** Upstream preview frame rate: the sample loops at 30 fps. */
const CAPTION_PREVIEW_FPS = 30;

/** CSS for the sample from a title style at the displayed frame size. */
export function captionPreviewSampleStyle(displayHeight: number): React.CSSProperties {
  const style = DEFAULT_TITLE_STYLE;
  const scale1080 = displayHeight / 1080;
  return {
    color: style.colorHex,
    fontSize: `${Math.max(1, style.sizeRatio * displayHeight)}px`,
    fontFamily: style.fontFamily,
    fontWeight: style.bold ? 700 : 400,
    letterSpacing: style.tracking ? `${style.tracking * scale1080}px` : undefined,
    backgroundColor: style.backgroundColor,
    padding: style.backgroundColor
      ? `${Math.max(0, (style.backgroundPaddingPx ?? TITLE_BACKGROUND_PADDING_DEFAULT) * scale1080)}px`
      : undefined,
    WebkitTextStroke: style.strokeWidthPx && style.strokeWidthPx > 0 && style.strokeColor
      ? `${style.strokeWidthPx * scale1080}px ${style.strokeColor}`
      : undefined,
    textShadow: style.shadowEnabled
      ? `${(style.shadowOffsetX ?? 0) * scale1080}px ${(style.shadowOffsetY ?? -2) * scale1080}px ${(style.shadowBlur ?? 6) * scale1080}px ${style.shadowColor ?? '#00000099'}`
      : undefined,
  };
}

/** Arrow-key deltas in normalized coordinates (Up decreases y). */
const ARROW_DELTAS: Readonly<Record<string, { x: number; y: number }>> = {
  ArrowLeft: { x: -CAPTION_PREVIEW_KEYBOARD_STEP, y: 0 },
  ArrowRight: { x: CAPTION_PREVIEW_KEYBOARD_STEP, y: 0 },
  ArrowUp: { x: 0, y: -CAPTION_PREVIEW_KEYBOARD_STEP },
  ArrowDown: { x: 0, y: CAPTION_PREVIEW_KEYBOARD_STEP },
};

export function CaptionPreviewOverlayView({
  displayWidth,
  displayHeight,
  center,
  onCenterChange,
  onDismiss,
  animation,
  highlightColor,
}: CaptionPreviewOverlayViewProps) {
  const dragRef = useRef<{ pointerId: number; startCenter: CaptionPreviewCenter; startX: number; startY: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  // Track the sample's animation clock only while a preset is chosen; the
  // static sample (off) never re-renders from the loop. The frame state itself
  // is the shared evaluator, so preview and generation cannot disagree.
  const [previewFrame, setPreviewFrame] = useState(0);
  const animating = animation !== 'off';
  useEffect(() => {
    if (!animating) return;
    let raf = 0;
    const startedAt = performance.now();
    const tick = (now: number): void => {
      setPreviewFrame(Math.floor(((now - startedAt) / 1000) * CAPTION_PREVIEW_FPS) % CAPTION_PREVIEW_LOOP_FRAMES);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [animating]);

  if (displayWidth <= 0 || displayHeight <= 0) return null;
  const frameState = captionPreviewFrameState(
    animation === 'off' ? null : animation,
    highlightColor,
    previewFrame,
  );
  const fontSizePx = Math.max(1, DEFAULT_TITLE_STYLE.sizeRatio * displayHeight);
  const entranceStyle: React.CSSProperties = animation === 'popIn' || animation === 'slideUp'
    ? {
        opacity: frameState.opacity,
        transform: `translate(-50%, -50%) translateY(${frameState.dy * displayHeight}px) scale(${frameState.scale})`,
      }
    : {};

  const atCenterX = center.x === 0.5;
  const atCenterY = center.y === 0.5;

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragRef.current) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startCenter: center,
      startX: event.clientX,
      startY: event.clientY,
    };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    onCenterChange(movedCaptionPreviewCenter(
      drag.startCenter,
      { width: event.clientX - drag.startX, height: event.clientY - drag.startY },
      { width: displayWidth, height: displayHeight },
    ));
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || event.pointerId !== dragRef.current.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
      return;
    }
    const delta = ARROW_DELTAS[event.key];
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 4 : 1;
    onCenterChange(nudgedCaptionPreviewCenter(center, { x: delta.x * step, y: delta.y * step }));
  };

  const percent = (value: number) => `${Math.round(value * 100)}%`;

  return (
    <div
      data-caption-preview-overlay
      className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
      style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
    >
      {atCenterX && (
        <div
          aria-hidden="true"
          className="absolute top-0 h-full w-px bg-accent opacity-70"
          style={{ left: '50%' }}
        />
      )}
      {atCenterY && (
        <div
          aria-hidden="true"
          className="absolute left-0 h-px w-full bg-accent opacity-70"
          style={{ top: '50%' }}
        />
      )}

      <div className="absolute left-2 top-2 flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">
        <Captions size={11} aria-hidden="true" />
        <span>Preview</span>
        <button
          type="button"
          data-caption-preview-close
          aria-label="Hide caption preview"
          title="Hide caption preview"
          onClick={onDismiss}
          className="pointer-events-auto ml-0.5 flex h-4 w-4 items-center justify-center rounded-sm hover:bg-white/20"
        >
          <X size={11} aria-hidden="true" />
        </button>
      </div>

      <div
        data-caption-preview-sample
        role="slider"
        tabIndex={0}
        aria-label="Caption preview position. Drag, or use the arrow keys to move the sample caption. Escape hides the preview."
        aria-valuetext={`Horizontal ${percent(center.x)}, vertical ${percent(center.y)}`}
        title="Drag to move the caption preview"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={handleKeyDown}
        className="pointer-events-auto absolute max-w-[90%] select-none text-center outline-none focus-visible:ring-1 focus-visible:ring-accent"
        style={{
          left: `${center.x * 100}%`,
          top: `${center.y * 100}%`,
          transform: 'translate(-50%, -50%)',
          ...entranceStyle,
          cursor: dragging ? 'grabbing' : 'grab',
          touchAction: 'none',
          // Position-independent layout width: an absolutely positioned
          // shrink-to-fit box narrows as it moves right (its available
          // width shrinks with the left offset), which would reflow the
          // sample while dragging. max-content sizes the text once; the
          // 90% max-width cap above still bounds it on narrow frames,
          // and the -50% translation keeps the block centered.
          width: 'max-content',
          ...captionPreviewSampleStyle(displayHeight),
        }}
      >
        {frameState.words ? (
          // Per-word presets: each token carries its own opacity, color,
          // highlight block and offset, drawn by the same shared evaluator
          // the timeline renderer uses.
          frameState.words.map((word, index) => (
            <React.Fragment key={index}>
              {index > 0 ? ' ' : null}
              <span
                data-caption-preview-word={index}
                style={{
                  position: 'relative',
                  display: 'inline-block',
                  opacity: word.opacity,
                  color: word.color,
                  transform: word.dy !== 0 ? `translateY(${word.dy * fontSizePx}px)` : undefined,
                }}
              >
                {/* The highlight block paints BEHIND the glyphs without
                    affecting layout, like the renderer's padded rect around
                    unchanged token positions. */}
                {word.backgroundColor ? (
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      inset: '-0.1em -0.18em',
                      borderRadius: '0.12em',
                      backgroundColor: word.backgroundColor,
                      zIndex: -1,
                    }}
                  />
                ) : null}
                {word.text}
              </span>
            </React.Fragment>
          ))
        ) : frameState.typewriterText !== null ? (
          // Reserve the full sample's layout and reveal the substring at the
          // same fixed left edge, so characters do not drift as they appear
          // (the renderer keeps the full line width too).
          <span className="relative block">
            <span aria-hidden="true" style={{ visibility: 'hidden' }}>
              {applyTitleFontCase(CAPTION_PREVIEW_SAMPLE_TEXT, DEFAULT_TITLE_STYLE.fontCase)}
            </span>
            <span className="absolute inset-0 text-left">{frameState.typewriterText}</span>
          </span>
        ) : (
          applyTitleFontCase(CAPTION_PREVIEW_SAMPLE_TEXT, DEFAULT_TITLE_STYLE.fontCase)
        )}
      </div>
    </div>
  );
}
/**
 * Store-bound overlay: renders the view only while the Captions panel has
 * published the preview (engaged) and it has not been dismissed. The
 * preview canvas mounts this in the viewer's overlay slot instead of the
 * shape transform overlay while active, matching upstream's precedence.
 */
export function CaptionPreviewOverlay({
  displayWidth,
  displayHeight,
}: CaptionPreviewOverlayProps) {
  const engaged = useUiStore((state) => state.captionPreviewEngaged);
  const enabled = useUiStore((state) => state.captionPreviewEnabled);
  const center = useUiStore((state) => state.captionPreviewCenter);
  const setCenter = useUiStore((state) => state.setCaptionPreviewCenter);
  const dismiss = useUiStore((state) => state.dismissCaptionPreview);
  const animation = useUiStore((state) => state.captionPreviewAnimation);
  const highlightColor = useUiStore((state) => state.captionPreviewHighlight);

  if (!engaged || !enabled) return null;
  return (
    <CaptionPreviewOverlayView
      displayWidth={displayWidth}
      displayHeight={displayHeight}
      center={center}
      onCenterChange={setCenter}
      onDismiss={dismiss}
      animation={animation}
      highlightColor={highlightColor}
    />
  );
}