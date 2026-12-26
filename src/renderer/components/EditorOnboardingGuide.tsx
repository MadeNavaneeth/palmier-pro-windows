/**
 * EditorOnboardingGuide — editor-scoped spotlight tour shown once, after the
 * first project is open (upstream PRs #456/#458; the remainder of the
 * onboarding row in docs/UPSTREAM_PARITY.md).
 *
 * This is the Windows translation of upstream's anchored spotlight tour in
 * palmier-io/palmier-pro (Editor/Tour/TourController.swift making the steps,
 * Editor/Tour/TourOverlay.swift cutting the scrim and placing the callout,
 * EditorSplitViewController+Tour.swift publishing the target frame):
 * a dim scrim with a cut-out ring around the current target, a callout card
 * placed beside it, and Skip/Back/Next sequenced by panel. The card shell
 * (step label, Skip, Back, Next/Done, Escape, Tab containment, focus
 * restore) is reused from the earlier plain-card guide (#145).
 *
 * Only the steps whose targets exist here are ported, in upstream's panel
 * order (media, then preview, timeline, inspector, agent): the Media panel,
 * its Import button, the Generate button, the Generation panel it opens
 * (the docked panel's open state lives in the media panel store, so the
 * tour opens it for that step the way upstream's showGenerationPanel does),
 * Preview, Timeline, the Inspector panel and the Agent panel. The upstream
 * element steps with no Windows surface are not invented: Smart search (no
 * on-device model download surface), Screenshot a frame (no such Preview
 * control), AI Edit (the Inspector has no AI Edit/Video tabs and no clip-tab
 * request seam, so the clip/tab preparation upstream does for those steps
 * has no analogue), and Skills from the Agent panel (skills live in Agent
 * settings here).
 * Upstream's intro/outro bookends are likewise not ported. The empty-chat
 * starter cards #456 refreshed do not exist here (the empty chat is a
 * single prompt line), and neither does #458's welcome to profile to
 * sign-in/sample-project flow.
 *
 * Preparation mirrors upstream's applyStep for the targets that remain:
 * a step whose host panel is hidden shows it first (through the UI store's
 * persisted panel toggle, the Windows equivalent of setting the panel
 * visible). Preview and Timeline are always mounted in the workspace.
 *
 * Dismissal uses the welcome tour's contract: one localStorage key, written
 * on every dismissal path (Skip, Done, Escape, scrim), so the tour shows
 * once per stored profile and reappears only with fresh storage. Showing
 * also requires the welcome tour to be done or skipped, so the two tours
 * never stack.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { resolveMessageLocale } from '../../shared/localization/localization';
import { MESSAGES, type MessageKey } from '../../shared/localization/messages';
import { useProjectStore } from '../store/project';
import { useUiStore } from '../store/ui';
import { useMediaPanelStore } from '../store/media-panel';
import { useActiveLocale, useTranslation } from '../lib/localization';
import { isWelcomeTourDismissed } from './OnboardingTour';

export const EDITOR_GUIDE_STORAGE_KEY = 'palmier.onboarding.editor.dismissed';

/** The editor surface a step spotlights. Panel steps name their panel. */
export type EditorGuideTarget =
  | 'media'
  | 'import'
  | 'generate'
  | 'generation-panel'
  | 'preview'
  | 'timeline'
  | 'inspector'
  | 'agent';

export const EDITOR_GUIDE_STEPS: ReadonlyArray<{
  title: MessageKey;
  body: MessageKey;
  target: EditorGuideTarget;
}> = [
  {
    title: 'Media panel',
    body: 'This is where all your media and assets live. Drag media from here onto a timeline track to place a clip.',
    target: 'media',
  },
  {
    title: 'Import footage',
    body: 'Import your footage here, or drag and drop files into the media panel.',
    target: 'import',
  },
  {
    title: 'Generate',
    body: 'Click Generate to open the generation panel.',
    target: 'generate',
  },
  {
    title: 'Generation panel',
    body: 'Generate video, image, or audio with different models and settings. Drag assets from the media panel above into the reference frame.',
    target: 'generation-panel',
  },
  {
    title: 'Preview',
    body: 'This is your preview panel. Press Space to play or pause, and step frame by frame with the controls below it.',
    target: 'preview',
  },
  {
    title: 'Timeline',
    body: 'This is where you edit. Drag a clip to move it, and drag a clip edge to trim it. Select a clip to change it in the Inspector. Press Ctrl+Z to undo.',
    target: 'timeline',
  },
  {
    title: 'Inspector',
    body: 'Your inspector for the selected clip — transform, adjust, audio, and more.',
    target: 'inspector',
  },
  {
    title: 'AI agent',
    body: 'Chat with your agent! It can generate content, edit clips, and organize your assets. If the panel asks you to connect a provider, use Configure Agent there.',
    target: 'agent',
  },
];

/** Callout width and the height estimate used to keep it on screen (upstream: 320 / 220). */
export const GUIDE_CARD_WIDTH = 320;
export const GUIDE_CARD_ESTIMATED_HEIGHT = 220;
export const GUIDE_CARD_MARGIN = 16;
/** Ring padding around the target, in px. */
export const GUIDE_RING_PADDING = 4;

export function isEditorGuideDismissed(): boolean {
  try {
    return window.localStorage?.getItem(EDITOR_GUIDE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissEditorGuide(): void {
  try {
    window.localStorage?.setItem(EDITOR_GUIDE_STORAGE_KEY, '1');
  } catch { /* quota */ }
}

/**
 * The one place the show-once decision is made: a project is open, the
 * welcome tour is done or skipped, and this guide has not been dismissed.
 */
export function shouldShowEditorGuide(args: {
  projectOpen: boolean;
  welcomeDismissed: boolean;
  editorDismissed: boolean;
}): boolean {
  return args.projectOpen && args.welcomeDismissed && !args.editorDismissed;
}

/**
 * Where a step's spotlight ring is anchored in the live editor. Each panel
 * carries a tour anchor on its own content wrapper (tagged in App's panel
 * regions), so a panel spotlights itself wherever it is docked: grouping
 * Media under Inspector puts Media's wrapper inside the Inspector region,
 * and the region frame would cover the wrong panel. Detached or
 * tab-hidden panels simply have no usable frame, which the ring placement
 * below handles as upstream does.
 */
export function guideAnchorSelector(target: EditorGuideTarget): string {
  switch (target) {
    case 'media': return '[data-tour-anchor="media"]';
    case 'import': return '[data-tour-anchor="import"]';
    case 'generate': return '[data-tour-anchor="generate"]';
    case 'generation-panel': return '[data-tour-anchor="generation-panel"]';
    case 'preview': return '[data-tour-anchor="preview"]';
    case 'timeline': return '[data-tour-anchor="timeline"]';
    case 'inspector': return '[data-tour-anchor="inspector"]';
    case 'agent': return '[data-tour-anchor="agent"]';
  }
}

/**
 * The side panel a step needs showing before its target has a frame, or
 * null for the always-mounted Preview and Timeline. Upstream's applyStep
 * makes the host panel visible; this is the same preparation narrowed to
 * the panels the UI store owns.
 */
export function hostPanelForTarget(
  target: EditorGuideTarget,
): 'media' | 'inspector' | 'agent' | null {
  switch (target) {
    case 'media':
    case 'import':
    case 'generate':
    case 'generation-panel': return 'media';
    case 'inspector': return 'inspector';
    case 'agent': return 'agent';
    case 'preview':
    case 'timeline': return null;
  }
}

export interface GuideRect { x: number; y: number; width: number; height: number }
export interface GuideViewport { width: number; height: number }

/**
 * Upstream publishes no frame for a view under 1 px (hidden or collapsed);
 * the same guard keeps a display:none panel from drawing a degenerate ring.
 */
export function usableGuideRect(rect: GuideRect | null): rect is GuideRect {
  return rect !== null
    && Number.isFinite(rect.x) && Number.isFinite(rect.y)
    && Number.isFinite(rect.width) && Number.isFinite(rect.height)
    && rect.width > 1 && rect.height > 1;
}

/**
 * The ring around a target: the target frame grown by the padding, clamped
 * to the viewport so a panel bleeding off the edge cannot draw off screen.
 */
export function spotlightRingRect(
  rect: GuideRect,
  viewport: GuideViewport,
  padding = GUIDE_RING_PADDING,
): GuideRect {
  const x = Math.max(0, rect.x - padding);
  const y = Math.max(0, rect.y - padding);
  const right = Math.min(viewport.width, rect.x + rect.width + padding);
  const bottom = Math.min(viewport.height, rect.y + rect.height + padding);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function clampToRange(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), Math.max(lo, hi));
}

/**
 * Place the callout beside the highlighted frame, porting upstream's
 * calloutPosition: right of the frame when there is room, else left, else
 * above, else below, clamped on screen throughout. With no frame the card
 * is centred, as upstream centres it. Returned coordinates are the card's
 * top-left corner.
 */
/**
 * The dismissing scrim split into the rectangles around the spotlight hole,
 * so a click inside the hole reaches the control the step points at - a step
 * whose instruction asks for that click must not have the overlay swallow it -
 * while a click on any band still dismisses the tour. A clip path was tried
 * first and Chromium still hit-tests the clipped-away region, so the hole is
 * real geometry instead. The dim itself is the ring's box shadow.
 */
export function scrimBands(ring: GuideRect, viewport: GuideViewport): GuideRect[] {
  const left = Math.max(0, Math.min(viewport.width, ring.x));
  const top = Math.max(0, Math.min(viewport.height, ring.y));
  const right = Math.max(left, Math.min(viewport.width, ring.x + ring.width));
  const bottom = Math.max(top, Math.min(viewport.height, ring.y + ring.height));
  const bands: GuideRect[] = [];
  if (top > 0) bands.push({ x: 0, y: 0, width: viewport.width, height: top });
  if (bottom < viewport.height) {
    bands.push({ x: 0, y: bottom, width: viewport.width, height: viewport.height - bottom });
  }
  if (left > 0) bands.push({ x: 0, y: top, width: left, height: bottom - top });
  if (right < viewport.width) {
    bands.push({ x: right, y: top, width: viewport.width - right, height: bottom - top });
  }
  return bands;
}

export function placeGuideCard(args: {
  rect: GuideRect | null;
  viewport: GuideViewport;
  cardWidth?: number;
  estimatedHeight?: number;
  margin?: number;
}): { x: number; y: number } {
  const cardWidth = args.cardWidth ?? GUIDE_CARD_WIDTH;
  const estimatedHeight = args.estimatedHeight ?? GUIDE_CARD_ESTIMATED_HEIGHT;
  const margin = args.margin ?? GUIDE_CARD_MARGIN;
  const { viewport } = args;
  const clampX = (x: number) => clampToRange(x, margin, viewport.width - cardWidth - margin);
  const clampY = (y: number) => clampToRange(y, margin, viewport.height - estimatedHeight - margin);
  const rect = args.rect;
  if (!usableGuideRect(rect)) {
    return {
      x: clampX((viewport.width - cardWidth) / 2),
      y: clampY((viewport.height - estimatedHeight) / 2),
    };
  }
  const neededX = cardWidth + margin * 2;
  const midY = rect.y + rect.height / 2;
  if (viewport.width - (rect.x + rect.width) > neededX) {
    return { x: rect.x + rect.width + margin, y: clampY(midY - estimatedHeight / 2) };
  }
  if (rect.x > neededX) {
    return { x: rect.x - margin - cardWidth, y: clampY(midY - estimatedHeight / 2) };
  }
  const x = clampX(rect.x + rect.width / 2 - cardWidth / 2);
  if (rect.y > estimatedHeight + margin * 2) {
    return { x, y: clampY(rect.y - margin - estimatedHeight) };
  }
  return { x, y: clampY(rect.y + rect.height + margin) };
}

/**
 * Step sequencing in one place: Next past the last step closes the tour
 * (null), Back at the first step stays there — upstream's advance/back.
 */
export function guideIndexAfter(
  index: number,
  action: 'next' | 'back',
  count: number,
): number | null {
  if (count <= 0) return null;
  if (action === 'back') return Math.max(0, Math.min(index - 1, count - 1));
  return index + 1 >= count ? null : index + 1;
}

/**
 * Tab containment: the focusable index to wrap to when Tab would leave the
 * card, or null when the browser's default movement stays inside.
 */
export function guideFocusTrapIndex(args: {
  activeIndex: number;
  focusableCount: number;
  shiftKey: boolean;
}): number | null {
  const { activeIndex, focusableCount } = args;
  if (focusableCount <= 0 || activeIndex < 0 || activeIndex >= focusableCount) return null;
  if (args.shiftKey && activeIndex === 0) return focusableCount - 1;
  if (!args.shiftKey && activeIndex === focusableCount - 1) return 0;
  return null;
}

function sameRect(a: GuideRect | null, b: GuideRect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function EditorOnboardingGuide() {
  const t = useTranslation();
  const activeLocale = useActiveLocale();
  // lang metadata follows the catalog that actually supplied each string,
  // so English fallback copy is not announced as the active locale.
  const messageLang = (key: MessageKey) => resolveMessageLocale(MESSAGES, activeLocale, key);
  const isLoaded = useProjectStore((s) => s.isLoaded);
  const panels = useUiStore((s) => s.panels);
  const detached = useUiStore((s) => s.detached);
  const groups = useUiStore((s) => s.groups);
  const [index, setIndex] = useState(0);
  // Read once at mount: the guide is mounted when the workspace opens a
  // project, so the storage facts at that moment decide. Dismissal writes
  // the editor key and hides it for this session as well.
  const [visible, setVisible] = useState(() =>
    shouldShowEditorGuide({
      projectOpen: useProjectStore.getState().isLoaded,
      welcomeDismissed: isWelcomeTourDismissed(),
      editorDismissed: isEditorGuideDismissed(),
    }),
  );
  const [rect, setRect] = useState<GuideRect | null>(null);
  const [viewport, setViewport] = useState<GuideViewport>(() => {
    try {
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
        return { width: w, height: h };
      }
    } catch { /* no window (static render) */ }
    return { width: 1600, height: 1000 };
  });
  const panelRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const step = EDITOR_GUIDE_STEPS[index];
  const last = index === EDITOR_GUIDE_STEPS.length - 1;

  // Move focus into the guide on open and back to where it was on close,
  // the same pattern ShortcutHelpDialog uses, so keyboard focus is never
  // left behind the overlay.
  useEffect(() => {
    if (!visible) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    primaryRef.current?.focus();
    return () => restoreFocusRef.current?.focus();
  }, [visible]);

  const close = useCallback(() => {
    dismissEditorGuide();
    setVisible(false);
  }, []);

  // Preparation, upstream's applyStep narrowed to the state this window
  // owns: a step whose host panel is hidden shows it first, so its target
  // has a frame. Detached panels live in their own window and are skipped.
  // The toggle persists panel visibility, like upstream's visible flags.
  // The docked generation panel is opened only for its own step and closed
  // on every other, mirroring applyStep's showGenerationPanel.
  useEffect(() => {
    if (!visible || !step) return;
    const host = hostPanelForTarget(step.target);
    if (host) {
      const ui = useUiStore.getState();
      if (!ui.panels[host] && !ui.detached.includes(host)) {
        ui.togglePanel(host);
      }
    }
    const media = useMediaPanelStore.getState();
    const showGenerationPanel = step.target === 'generation-panel';
    if (media.generatePanelOpen !== showGenerationPanel) {
      media.setGeneratePanelOpen(showGenerationPanel);
    }
  }, [visible, index, step]);

  // Track the current target's frame: measure on step change, panel
  // visibility, grouping or detach change, window resize and scroll, and
  // whenever the anchor itself lays out — the analogue of upstream's
  // anchorRevision recompute. The overlay is fixed-position, so measuring
  // never feeds back into the layout.
  useEffect(() => {
    if (!visible || !isLoaded || !step) return;
    const selector = guideAnchorSelector(step.target);
    let observer: ResizeObserver | null = null;
    let observedEl: Element | null = null;
    const measure = () => {
      setViewport((prev) => {
        const width = window.innerWidth;
        const height = window.innerHeight;
        return prev.width === width && prev.height === height ? prev : { width, height };
      });
      const el = document.querySelector(selector);
      const raw = el?.getBoundingClientRect();
      const next: GuideRect | null = raw && usableGuideRect(raw)
        ? { x: raw.x, y: raw.y, width: raw.width, height: raw.height }
        : null;
      setRect((prev) => (sameRect(prev, next) ? prev : next));
      // Observe the anchor only when it is a new element (a panel change
      // can replace it); re-observing the same element from its own
      // callback would loop.
      if (el !== observedEl) {
        observer?.disconnect();
        observer = null;
        observedEl = el ?? null;
        if (el && typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(measure);
          observer.observe(el);
        }
      }
    };
    measure();
    const raf = window.requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      observer?.disconnect();
    };
  }, [visible, isLoaded, index, step, panels, detached, groups]);

  if (!visible || !isLoaded || !step) return null;

  const goNext = () => {
    const after = guideIndexAfter(index, 'next', EDITOR_GUIDE_STEPS.length);
    if (after === null) close();
    else setIndex(after);
  };
  const goBack = () => {
    const after = guideIndexAfter(index, 'back', EDITOR_GUIDE_STEPS.length);
    if (after === null) return;
    setIndex(after);
    // Returning to the first step unmounts the Back button; move focus to
    // Next so it is not lost to the document body.
    if (after === 0) primaryRef.current?.focus();
  };

  // Escape dismisses here rather than falling through to the global
  // shortcut layer, where Escape means deselectAll on the timeline behind
  // the guide. Tab stays inside the card while the tour is open.
  const handleKeyDown = (event: React.KeyboardEvent) => {
    // Keep every keydown from reaching the global shortcut layer while the
    // guide is open; it guards only the shortcut sheet and palette as
    // modals, so editor shortcuts (M for a marker, for example) would
    // otherwise fire behind the guide. Stopping propagation does not
    // cancel the default action, so Space and Enter still activate the
    // focused button.
    event.stopPropagation();
    if (event.key === 'Escape') {
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = panelRef.current?.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    );
    if (!focusable || focusable.length === 0) return;
    const activeIndex = Array.from(focusable).indexOf(
      document.activeElement as HTMLElement,
    );
    const wrapTo = guideFocusTrapIndex({
      activeIndex,
      focusableCount: focusable.length,
      shiftKey: event.shiftKey,
    });
    if (wrapTo !== null) {
      event.preventDefault();
      focusable[wrapTo].focus();
    }
  };

  const ring = rect ? spotlightRingRect(rect, viewport) : null;
  const cardPosition = placeGuideCard({ rect, viewport });

  return (
    // The overlay itself never takes pointer events: the scrim bands (and the
    // card) opt back in, so the spotlight hole stays click-through.
    <div className="pointer-events-none fixed inset-0 z-40">
      {/* Scrim: clicking outside the card ends the tour, as upstream's
          scrim tap does. The dim itself is the ring's box shadow, which
          paints over this layer and leaves the target cut out. */}
      {ring ? (
        // Bands around the hole: the hole itself stays click-through so the
        // spotlighted control can be used, and each band dismisses the tour.
        scrimBands(ring, viewport).map((band, bandIndex) => (
          <div
            key={bandIndex}
            aria-hidden="true"
            className="pointer-events-auto absolute"
            style={{ left: band.x, top: band.y, width: band.width, height: band.height }}
            onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
          />
        ))
      ) : (
        <div
          aria-hidden="true"
          className="pointer-events-auto absolute inset-0 bg-black/60"
          onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
        />
      )}
      {ring && (
        <div
          aria-hidden="true"
          data-editor-guide-ring={step.target}
          className="pointer-events-none absolute rounded-md border-2 border-accent shadow-[0_0_0_9999px_rgba(0,0,0,0.62)] transition-[left,top,width,height] duration-200"
          style={{ left: ring.x, top: ring.y, width: ring.width, height: ring.height }}
        />
      )}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('Editor guide')}
        lang={messageLang('Editor guide')}
        data-editor-guide-step={step.target}
        onKeyDown={handleKeyDown}
        className="pointer-events-auto absolute w-[320px] max-w-[calc(100vw-24px)] rounded-lg border border-surface-3 bg-surface-1 p-5 shadow-2xl"
        style={{ left: cardPosition.x, top: cardPosition.y }}
      >
        <p
          lang={messageLang('Step {current} of {total}')}
          className="text-[10px] uppercase tracking-wide text-text-muted"
        >
          {t('Step {current} of {total}', { current: index + 1, total: EDITOR_GUIDE_STEPS.length })}
        </p>
        <h2 lang={messageLang(step.title)} className="mt-1 text-sm font-medium text-text-primary">{t(step.title)}</h2>
        <p lang={messageLang(step.body)} className="mt-2 text-xs leading-5 text-text-secondary">{t(step.body)}</p>
        <div className="mt-4 flex items-center justify-between">
          <button
            onClick={close}
            lang={messageLang('Skip tour')}
            className="text-[11px] text-text-muted hover:text-text-secondary"
          >
            {t('Skip tour')}
          </button>
          <div className="flex items-center gap-2">
            {index > 0 && (
              <button
                onClick={goBack}
                lang={messageLang('Back')}
                className="rounded border border-surface-3 px-3 py-1.5 text-xs text-text-secondary hover:bg-surface-2"
              >
                {t('Back')}
              </button>
            )}
            <button
              ref={primaryRef}
              onClick={goNext}
              lang={messageLang(last ? 'Done' : 'Next')}
              className="rounded bg-accent px-3 py-1.5 text-xs font-medium text-surface-0 hover:bg-accent-hover"
            >
              {last ? t('Done') : t('Next')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
