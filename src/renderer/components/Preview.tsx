import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Gauge,
  Grid2x2,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  ZoomIn,
} from 'lucide-react';
import { PreviewCanvas } from './PreviewCanvas';
import { useTimelineStore } from '../store/timeline';
import { useUiStore } from '../store/ui';
import { getPlaybackEngine } from '../engine/PlaybackEngine';
import { getAudioPreviewManager } from '../engine/audio-preview';
import { frameToTimecode } from '../../shared/utils/time';
import {
  PLAYBACK_RATE_PRESETS as RATE_PRESETS,
  playbackRateLabel,
} from '../../shared/editor/playback-rate';
import { GUIDE_KINDS, GUIDE_LABELS, type GuideKind } from '../../shared/preview/guides';
import { listGridLayoutPresets, type GridLayoutPreset } from '../../shared/editor/grid-layout';
import { timelineExtent } from '../../shared/editor/edit-points';
import { useTranslation } from '../lib/localization';
import { PreviewTabBar, SourceVideoPreview, previewPanelId } from './preview/SourceVideoPreview';
import {
  activeSourcePreviewTab, reconcileLiveSourcePreview, reconcileSourcePreview,
  sourceVideoAsset, useSourcePreviewStore,
} from '../lib/source-preview';

export { PLAYBACK_RATE_PRESETS } from '../../shared/editor/playback-rate';

export function Preview() {
  const project = useTimelineStore((state) => state.project);
  const controller = useTimelineStore((state) => state.controller);
  const tabState = useSourcePreviewStore();
  const tabView = reconcileSourcePreview(tabState, controller, project, controller.getHistoryEpoch());
  const sourceTab = activeSourcePreviewTab(tabView);
  const sourceAsset = sourceTab ? sourceVideoAsset(project, sourceTab.assetId) : undefined;
  const sourceActive = sourceTab !== undefined && sourceAsset !== undefined;
  const isPlaying = useTimelineStore((state) => state.isPlaying);
  const playhead = useTimelineStore((state) => state.project.timeline.playheadFrame);
  const projectUpdatedAt = useTimelineStore((state) => state.project.updatedAt);
  const fps = useTimelineStore((state) => state.getProjectFps());
  const togglePlayback = useTimelineStore((state) => state.togglePlayback);
  const toggleLoop = useTimelineStore((state) => state.toggleLoop);
  const stepFrame = useTimelineStore((state) => state.stepFrame);
  const setPlayhead = useTimelineStore((state) => state.setPlayhead);
  const width = useTimelineStore((state) => state.project.settings.width);
  const height = useTimelineStore((state) => state.project.settings.height);
  const playbackRate = useTimelineStore((state) => state.playbackRate);
  const setPlaybackRate = useTimelineStore((state) => state.setPlaybackRate);
  const loopEnabled = useTimelineStore((state) => state.loopEnabled);
  const selectedClipIds = useTimelineStore((state) => state.selectedClipIds);
  const applyLayout = useTimelineStore((state) => state.applyLayout);
  // Selected as two primitives, not as one object. zustand v5 hands the
  // selector straight to useSyncExternalStore, which requires a cached
  // snapshot: returning a fresh `{ inFrame, outFrame }` object on every call
  // throws React #185 ("The result of getSnapshot should be cached") and takes
  // the whole workspace down with it — the probe measured a blank page, which
  // is how this was found.
  const loopInFrame = useTimelineStore((state) => state.project.timeline.inFrame);
  const loopOutFrame = useTimelineStore((state) => state.project.timeline.outFrame);
  const durationFrames = useTimelineStore((state) =>
    Math.max(1, timelineExtent(state.project.timeline.clips)),
  );
  const hasVisualClipAtPlayhead = useTimelineStore((state) =>
    state.project.timeline.clips.some(
      (clip) =>
        clip.type !== 'audio'
        && playhead >= clip.startFrame
        && playhead < clip.startFrame + clip.durationFrames,
    ),
  );

  const t = useTranslation();
  const engine = useRef(getPlaybackEngine());

  useLayoutEffect(() => {
    if (tabView !== tabState) reconcileLiveSourcePreview();
  }, [tabView, tabState]);

  useLayoutEffect(() => {
    if (!sourceActive) return;
    // Stop the root clock and audio before a source can play. No cursor seek
    // or authored command occurs on entering a source tab.
    engine.current.stop();
    getAudioPreviewManager().stopAll();
    if (useTimelineStore.getState().isPlaying) useTimelineStore.setState({ isPlaying: false });
  }, [sourceActive, isPlaying]);

  // Preview always renders the whole project from the root (delivery is
  // deterministic regardless of which nest is open for editing), so the
  // transport drives the ROOT playhead explicitly — lane clicks use the
  // ambient scope, these never do.
  const setRootPlayhead = useCallback((frame: number) => setPlayhead(frame, null), [setPlayhead]);
  const stepRootFrame = useCallback((delta: number) => stepFrame(delta, null), [stepFrame]);

  // Preview audio: reconcile the HTML audio pool from every engine tick and
  // on seeks; pause everything whenever playback stops.
  useEffect(() => {
    const manager = getAudioPreviewManager();
    const engineRef = engine.current;
    const unsubscribe = engineRef.addTickListener((playhead) => {
      // seek() also notifies tick listeners. Returning to Timeline while
      // paused must refresh pixels without starting its audio transport.
      manager.sync(playhead, useTimelineStore.getState().isPlaying);
    });
    return () => {
      unsubscribe();
      manager.stopAll();
    };
  }, []);

  useEffect(() => {
    if (!isPlaying) getAudioPreviewManager().stopAll();
  }, [isPlaying]);

  // Preview-health indicator (R2): polls the engine's dropped-frame stats
  // while playing; a persistent amber dot means the pipeline is behind and
  // a proxy or lower resolution would help.
  const [behind, setBehind] = useState(false);
  useEffect(() => {
    if (!isPlaying) {
      setBehind(false);
      engine.current.resetPlaybackHealth();
      return;
    }
    const id = window.setInterval(() => {
      const health = engine.current.getPlaybackHealth();
      setBehind(health.multiFrameTicks > 2 || health.slowComposites > 8);
    }, 500);
    return () => window.clearInterval(id);
  }, [isPlaying]);

  useEffect(() => {
    if (isPlaying && !sourceActive) engine.current.start();
    else engine.current.stop();
  }, [isPlaying, sourceActive]);

  useEffect(() => {
    if (!isPlaying && !sourceActive) engine.current.seek(playhead);
  }, [playhead, isPlaying, projectUpdatedAt, sourceActive]);

  useEffect(() => () => engine.current.dispose(), []);

  // Sync loop state to engine (upstream #428)
  useEffect(() => {
    const hasRange = loopEnabled
      && loopInFrame !== undefined
      && loopOutFrame !== undefined
      && loopOutFrame > loopInFrame;
    engine.current.setLoopRange(
      !!hasRange,
      hasRange ? loopInFrame : undefined,
      hasRange ? loopOutFrame : undefined,
    );
  }, [loopEnabled, loopInFrame, loopOutFrame]);

  const handleTogglePlay = useCallback(() => {
    togglePlayback();
  }, [togglePlayback]);

  return (
    <section data-tour-anchor="preview" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-1">
      <PreviewTabBar state={tabView} project={project} />
      {sourceTab && sourceAsset && (
        <SourceVideoPreview key={sourceTab.serial} controller={controller} tab={sourceTab} asset={sourceAsset} />
      )}
      {tabView.tabs.filter((tab) => tab.serial !== tabView.activeSerial).map((tab) => (
        <div key={tab.serial} id={previewPanelId(tab.serial)} role="tabpanel"
          aria-labelledby={'preview-tab-source-' + tab.serial} hidden />
      ))}
      {/* Keep the real timeline renderer and subscription lifecycle mounted.
          Source tabs hide its controls, not the editor or its history. */}
      <div id={previewPanelId(null)} role="tabpanel" aria-labelledby="preview-tab-timeline"
        hidden={sourceActive} className={sourceActive ? 'hidden' : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
      <PreviewCanvas
        width={width}
        height={height}
        emptyMessage={
          hasVisualClipAtPlayhead
            ? undefined
            : t('Drop video or an image onto a video track to preview it')
        }
      />

      <div className="flex h-5 shrink-0 items-center border-t border-white/10 px-3">
        <input
          type="range"
          min={0}
          max={durationFrames}
          value={Math.min(playhead, durationFrames)}
          onChange={(event) => setRootPlayhead(Number(event.target.value))}
          aria-label={t('Preview playhead')}
          className="h-1 w-full accent-accent"
        />
      </div>

      {/* Container query, not a viewport one: what decides whether this row fits
          is its own width, which depends on which side panels are open. With the
          Agent panel open a 1600px window leaves it about 480px wide, so viewport
          breakpoints kept the wide layout and clipped the right-hand controls
          while pushing the transport off centre. */}
      <div className="@container flex h-9 shrink-0 items-center justify-between px-3">
        {/* Both side columns share a width so the transport stays centered; it
            has to hold the guides control without pushing the transport off.
            Below ~384px the matched width is what does not fit any more, so the
            columns collapse to their content and the transport gives up being
            exactly centred rather than being clipped. */}
        <div className="w-44 whitespace-nowrap @max-xl:w-24 @max-sm:w-auto">
          <span className="font-mono text-[11px] text-text-secondary tabular-nums">
            {frameToTimecode(playhead, fps)}
          </span>
          <span className="ml-1 font-mono text-[10px] text-text-muted @max-xl:hidden">
            / {frameToTimecode(durationFrames, fps)}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <TransportButton label={t('Go to beginning')} onClick={() => setRootPlayhead(0)}>
            <SkipBack size={13} fill="currentColor" />
          </TransportButton>
          <TransportButton label={t('Previous frame')} onClick={() => stepRootFrame(-1)}>
            <ChevronLeft size={15} strokeWidth={2} />
          </TransportButton>
          <button
            onClick={handleTogglePlay}
            className="flex h-7 w-7 items-center justify-center rounded-md text-text-primary hover:bg-white/[0.08]"
            title={isPlaying ? t('Pause (Space)') : t('Play (Space)')}
            aria-label={isPlaying ? t('Pause') : t('Play')}
          >
            {isPlaying
              ? <Pause size={13} fill="currentColor" />
              : <Play size={13} fill="currentColor" />}
          </button>
          <TransportButton label="Next frame" onClick={() => stepRootFrame(1)}>
            <ChevronRight size={15} strokeWidth={2} />
          </TransportButton>
          <TransportButton label="Go to end" onClick={() => setRootPlayhead(durationFrames)}>
            <SkipForward size={13} fill="currentColor" />
          </TransportButton>

          <button
            type="button"
            onClick={toggleLoop}
            className={loopEnabled ? "flex h-7 w-7 items-center justify-center rounded-md text-accent bg-accent/20" : "flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-white/[0.08]"}
            title={loopEnabled ? t('Disable loop (L)') : t('Enable loop (L)')}
            aria-label={loopEnabled ? t('Disable loop') : t('Enable loop')}
          >
            <Repeat size={13} />
          </button>
        </div>

        <div className="flex w-44 items-center justify-end gap-1 @max-xl:w-24 @max-sm:w-auto">
          {behind && (
            <span
              className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
              title={t('Preview is behind the clock - generate a proxy or lower the resolution')}
              data-preview-behind
            />
          )}
          <label
            className="flex h-7 items-center gap-1 px-1.5 text-[10px] text-text-muted @max-xl:hidden"
            title={t('Playback speed')}
          >
            <Gauge size={13} />
            <select
              aria-label={t('Playback speed')}
              value={String(Math.abs(playbackRate))}
              onChange={(event) => setPlaybackRate(Number(event.target.value))}
              className="cursor-pointer bg-transparent text-[10px] text-text-muted outline-none hover:text-text-primary"
            >
              {RATE_PRESETS.map((rate) => (
                <option key={rate} value={rate} className="bg-surface-2 text-text-primary">
                  {playbackRateLabel(rate)}
                </option>
              ))}
            </select>
          </label>
          <GuidesMenu />
          <GridLayoutMenu selectedClipIds={selectedClipIds} applyLayout={applyLayout} />
          <div
            className="flex h-7 items-center gap-1 px-1.5 text-[10px] text-text-muted @max-xl:hidden"
            title={t('Canvas zoom')}
          >
            <ZoomIn size={13} />
            {t('Fit')}
          </div>
        </div>
      </div>
      </div>
    </section>
  );
}

/**
 * Composition guide toggles (#167).
 *
 * A checkable menu rather than a single cycling button: thirds and safe areas are
 * routinely wanted together, and a cycle would force the user through states
 * they did not ask for to reach the one they did.
 */
function GuidesMenu() {
  const t = useTranslation();
  const guides = useUiStore((state) => state.guides);
  const toggleGuide = useUiStore((state) => state.toggleGuide);
  const clearGuides = useUiStore((state) => state.clearGuides);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Dismiss on a press anywhere else. Bound while open only, so the editor is
  // not paying for a document-level listener the rest of the time.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const active = guides.size > 0;

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((value) => !value)}
        // Escape closes the menu without also reaching the global shortcut
        // layer, where it would clear the timeline selection.
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        className={`flex h-7 items-center gap-1 rounded-md px-1.5 text-[10px] transition hover:bg-white/[0.08] hover:text-text-primary ${
          active ? 'text-text-primary' : 'text-text-muted'
        }`}
        title={t('Composition guides')}
        aria-label={t('Composition guides')}
        aria-haspopup="true"
        aria-expanded={open}
      >
        <Grid2x2 size={13} />
        {/* Container-queried against the transport row that holds this menu, so
            the label drops when that row is narrow rather than when the window is. */}
        <span className="@max-xl:hidden">{t('Guides')}</span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('Composition guides')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
            }
          }}
          className="absolute bottom-full right-0 z-40 mb-1 w-52 overflow-hidden rounded-md border border-surface-3 bg-surface-2 py-1 shadow-2xl"
        >
          {GUIDE_KINDS.map((kind) => (
            <GuideMenuItem
              key={kind}
              kind={kind}
              checked={guides.has(kind)}
              onToggle={() => toggleGuide(kind)}
            />
          ))}
          <div className="my-1 h-px bg-white/10" />
          <button
            role="menuitem"
            onClick={clearGuides}
            disabled={!active}
            className="flex w-full items-center px-2 py-1.5 text-left text-[11px] text-text-secondary transition hover:bg-white/[0.06] hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
          >
            <span className="ml-5">{t('Hide all guides')}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function GuideMenuItem({
  kind,
  checked,
  onToggle,
}: {
  kind: GuideKind;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={onToggle}
      className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-text-secondary transition hover:bg-white/[0.06] hover:text-text-primary"
    >
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        {checked && <Check size={12} />}
      </span>
      {GUIDE_LABELS[kind]}
    </button>
  );
}

function TransportButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className="flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:bg-white/[0.08] hover:text-text-primary"
      title={label}
      aria-label={label}
    >
      {children}
    </button>
  );
}

/**
 * Grid Layout menu — applies multi-clip mosaic layouts (upstream PR #410).
 */
function GridLayoutMenu({
  selectedClipIds,
  applyLayout,
}: {
  selectedClipIds: Set<string>;
  applyLayout: (clipIds: string[], preset: GridLayoutPreset) => number;
}) {
  const t = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const presets = listGridLayoutPresets();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const clipIds = [...selectedClipIds];
  const hasSelection = clipIds.length > 0;

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        className={`flex h-7 items-center gap-1 rounded-md px-1.5 text-[10px] transition hover:bg-white/[0.08] hover:text-text-primary ${
          hasSelection ? 'text-text-primary' : 'text-text-muted'
        }`}
        title={t('Apply grid layout to selected clips')}
        aria-label={t('Grid layout')}
        aria-haspopup="true"
        aria-expanded={open}
      >
        <Grid2x2 size={13} />
        <span className="@max-xl:hidden">{t('Layout')}</span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('Grid layouts')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
            }
          }}
          className="absolute bottom-full right-0 z-40 mb-1 w-44 overflow-hidden rounded-md border border-surface-3 bg-surface-2 py-1 shadow-2xl"
        >
          {!hasSelection && (
            <div className="px-2 py-1.5 text-[10px] text-text-muted">
              {t('Select clips first')}
            </div>
          )}
          {presets.map((preset) => (
            <button
              key={preset.id}
              role="menuitem"
              disabled={!hasSelection}
              onClick={() => {
                setOpen(false);
                applyLayout(clipIds, preset.id);
              }}
              className="flex w-full items-center justify-between px-2 py-1.5 text-left text-[11px] text-text-secondary transition hover:bg-white/[0.06] hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <span>{t('Grid {label}', { label: preset.label })}</span>
              <span className="text-[9px] text-text-muted">{t('{count} cells', { count: preset.cellCount })}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
