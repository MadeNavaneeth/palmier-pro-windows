/**
 * Title text animation preset gallery (upstream PR #524: TextAnimateTab +
 * CaptionPresetGallery). Two sections of cells — Per line (Off, Pop In,
 * Slide Up, Typewriter) and Per word (Word Reveal, Word Slide, Highlight,
 * Highlight Block) — each drawing the shared `drawTitle` with a synthetic
 * sample clip. Like upstream's CaptionPresetCell, a cell plays its preset
 * on hover or while selected and otherwise settles on the final loop frame;
 * the colors stay on the Inspector surface's own tokens, and the native
 * button keeps every cell keyboard reachable.
 *
 * Pure view: the selected preset and highlight come from the clip, and a
 * click only forwards the choice; Inspector's TitleAnimationControls owns
 * the undoable write.
 */

import React, { useEffect, useRef, useState } from 'react';
import type { Clip } from '../../shared/types/project';
import {
  TITLE_TEXT_ANIMATION_PER_LINE_PRESETS,
  TITLE_TEXT_ANIMATION_PER_WORD_PRESETS,
  type TitleTextAnimationChoice,
  type TitleTextAnimationPreset,
} from '../../shared/editor/title';
import type { MessageKey } from '../../shared/localization/messages';
import { useTranslation } from '../lib/localization';
import { drawTitle } from '../engine/title-render';

/** Upstream CaptionPresetGallery cell geometry (84 x 48 points). */
const GALLERY_CELL_WIDTH = 84;
const GALLERY_CELL_HEIGHT = 48;
const GALLERY_FPS = 30;
const GALLERY_SAMPLE_TEXT = 'Aa Bb Cc';

/** Upstream CaptionPreviewRender.loopFrames: entrance 28 frames, rest 54. */
function loopFramesFor(preset: TitleTextAnimationChoice): number {
  return preset === 'popIn' || preset === 'slideUp' ? 28 : 54;
}

const PRESET_LABELS: Record<TitleTextAnimationChoice, MessageKey> = {
  off: 'Off',
  popIn: 'Pop In',
  slideUp: 'Slide Up',
  typewriter: 'Typewriter',
  wordReveal: 'Word Reveal',
  wordSlide: 'Word Slide',
  highlightPop: 'Highlight',
  highlightBlock: 'Highlight Block',
};

const PER_LINE_PRESETS: readonly TitleTextAnimationChoice[] = [
  'off',
  ...TITLE_TEXT_ANIMATION_PER_LINE_PRESETS,
];
const PER_WORD_PRESETS: readonly TitleTextAnimationPreset[] = TITLE_TEXT_ANIMATION_PER_WORD_PRESETS;

/** The synthetic clip CaptionPreviewRender builds, in cell coordinates. */
function sampleClipFor(
  preset: TitleTextAnimationChoice,
  highlight: string | undefined,
): Clip {
  return {
    id: 'title-animation-preview',
    assetId: '',
    type: 'title',
    trackId: '',
    startFrame: 0,
    durationFrames: loopFramesFor(preset),
    inPoint: 0,
    outPoint: 0,
    x: 0,
    y: 0,
    width: GALLERY_CELL_WIDTH,
    height: GALLERY_CELL_HEIGHT,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    opacity: 1,
    anchorX: 0,
    anchorY: 0,
    volume: 1,
    muted: false,
    text: GALLERY_SAMPLE_TEXT,
    titleSizeRatio: 0.32,
    titleColor: '#ffffff',
    ...(preset === 'off' ? {} : { textAnimationPreset: preset }),
    ...(highlight !== undefined ? { textAnimationHighlightColor: highlight } : {}),
  };
}

function TitleAnimationPresetCell({
  preset,
  selected,
  highlight,
  onSelect,
}: {
  preset: TitleTextAnimationChoice;
  selected: boolean;
  highlight: string | undefined;
  onSelect: (preset: TitleTextAnimationChoice) => void;
}) {
  const t = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hovering, setHovering] = useState(false);
  const [focused, setFocused] = useState(false);
  const playing = preset !== 'off' && (hovering || focused || selected);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.max(
      1,
      Math.min(3, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1),
    );
    const pixelWidth = Math.round(GALLERY_CELL_WIDTH * dpr);
    const pixelHeight = Math.round(GALLERY_CELL_HEIGHT * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const clip = sampleClipFor(preset, highlight);
    const frames = loopFramesFor(preset);
    const draw = (frame: number): void => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawTitle(ctx, clip, { width: GALLERY_CELL_WIDTH, height: GALLERY_CELL_HEIGHT }, frame);
    };
    if (!playing) {
      // Poster frame: upstream settles a non-playing cell on its last frame.
      draw(frames - 1);
      return;
    }
    let raf = 0;
    let lastFrame = -1;
    const startedAt = performance.now();
    const tick = (now: number): void => {
      const frame = Math.floor(((now - startedAt) / 1000) * GALLERY_FPS) % frames;
      if (frame !== lastFrame) {
        lastFrame = frame;
        draw(frame);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [preset, highlight, playing]);

  const label = t(PRESET_LABELS[preset]);
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-title-animation={preset}
      title={label}
      onClick={() => onSelect(preset)}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      className="flex w-[84px] flex-col items-center gap-0.5 rounded focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        width={GALLERY_CELL_WIDTH}
        height={GALLERY_CELL_HEIGHT}
        className={`block rounded border bg-black ${
          selected ? 'border-accent' : 'border-surface-3'
        }`}
        style={{ width: `${GALLERY_CELL_WIDTH}px`, height: `${GALLERY_CELL_HEIGHT}px` }}
      />
      <span
        className={`max-w-full truncate text-2xs leading-tight ${
          selected ? 'font-semibold text-text-primary' : 'text-text-muted'
        }`}
      >
        {label}
      </span>
    </button>
  );
}

export function TitleAnimationGallery({
  selection,
  highlight,
  onSelect,
}: {
  selection: TitleTextAnimationChoice;
  highlight: string | undefined;
  onSelect: (preset: TitleTextAnimationChoice) => void;
}) {
  const t = useTranslation();
  const renderSection = (
    title: MessageKey,
    presets: readonly TitleTextAnimationChoice[],
  ) => (
    <div className="flex flex-col gap-1">
      <span className="text-2xs text-text-muted">{t(title)}</span>
      <div role="group" aria-label={t(title)} className="flex flex-wrap gap-1.5">
        {presets.map((preset) => (
          <TitleAnimationPresetCell
            key={preset}
            preset={preset}
            selected={selection === preset}
            highlight={highlight}
            onSelect={onSelect}
          />
        ))}
      </div>
    </div>
  );
  return (
    <div className="flex flex-col gap-2">
      {renderSection('Per line', PER_LINE_PRESETS)}
      {renderSection('Per word', PER_WORD_PRESETS)}
    </div>
  );
}
