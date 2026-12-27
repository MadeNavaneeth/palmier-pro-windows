import React, { useEffect, useRef, useState } from 'react';
import { frameToTimecode } from '../../../shared/utils/time';
import type { SlipSourceImage } from '../../../shared/media/slip-preview-ipc';
import { useTimelineStore } from '../../store/timeline';
import { useActiveLocale, useTranslation } from '../../lib/localization';
import { MESSAGES } from '../../../shared/localization/messages';
import { resolveMessageLocale } from '../../../shared/localization/localization';
import { slipViewerIntent } from '../../lib/slip-preview-request';
import { createSlipPreviewQueue, slipViewerStateForIntent, type SlipViewerState } from '../../lib/slip-preview-queue';
import { flushPendingEditorSync } from '../../hooks/useEditorSync';

function SlipImage({ image }: { image: SlipSourceImage }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const t = useTranslation();
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    try {
      const ctx = target.getContext('2d', { alpha: false });
      if (!ctx) { setFailed(true); return; }
      const data = image.rgba;
      const bytes = data.buffer instanceof ArrayBuffer
        ? new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8ClampedArray(data);
      ctx.putImageData(new ImageData(bytes, image.width, image.height), 0, 0);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [image]);
  return (
    <>
      <canvas ref={canvas} width={image.width} height={image.height}
        aria-hidden="true" className="block h-full w-full object-contain" />
      {failed && <span className="absolute text-[10px] text-white/70">{t('Preview unavailable')}</span>}
    </>
  );
}

/** Rendered pair or a truthful blank pane, over the fixed viewer rectangle. */
export function SlipTwoUpPanel({
  view, displayWidth, displayHeight,
}: { view: SlipViewerState; displayWidth: number; displayHeight: number }) {
  const t = useTranslation();
  const locale = useActiveLocale();
  if (displayWidth <= 0 || displayHeight <= 0) return null;
  const shown = view.displayed?.intent ?? view.intent;
  const request = shown.request;
  const panes = [
    { key: 'start', label: 'Start' as const, frame: request.firstSourceFrame, image: view.displayed?.result.first },
    { key: 'end', label: 'End' as const, frame: request.lastSourceFrame, image: view.displayed?.result.last },
  ];
  return (
    <div role="group" aria-label={t('Slip preview')}
      lang={resolveMessageLocale(MESSAGES, locale, 'Slip preview')}
      data-slip-two-up
      className="pointer-events-none absolute left-1/2 top-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 gap-px overflow-hidden bg-black"
      style={{ width: displayWidth, height: displayHeight }}>
      {panes.map(pane => (
        <div key={pane.key} data-slip-pane={pane.key}
          className="relative flex min-w-0 flex-1 items-center justify-center overflow-hidden bg-black">
          {pane.image ? <SlipImage key={shown.key + pane.key} image={pane.image} /> : (
            <span className="text-center text-[10px] text-white/70">
              {view.status === 'loading' ? t('Updating preview…') : t('Preview unavailable')}
            </span>
          )}
          <div className="absolute left-1 top-1 max-w-full truncate rounded bg-black/70 px-1 py-0.5 text-[10px] text-white">
            <span lang={resolveMessageLocale(MESSAGES, locale, pane.label)}>{t(pane.label)}</span>
            {' '}<span className="font-mono tabular-nums">{frameToTimecode(pane.frame, request.projectFps)}</span>
          </div>
        </div>
      ))}
      {view.status === 'loading' && view.displayed && (
        <span className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded bg-black/70 px-1 text-[10px] text-white">
          {t('Updating preview…')}
        </span>
      )}
    </div>
  );
}

/** Subscribed only while a local video slip is visible in this renderer. */
export function SlipTwoUp({ displayWidth, displayHeight }: { displayWidth: number; displayHeight: number }) {
  const [view, setView] = useState<SlipViewerState | null>(() => {
    const intent = slipViewerIntent(useTimelineStore.getState());
    return intent ? { intent, status: 'loading', displayed: null } : null;
  });

  useEffect(() => {
    const queue = createSlipPreviewQueue(
      request => window.palmier.preview.slipSourceFrames(request),
      () => slipViewerIntent(useTimelineStore.getState()),
      setView,
      flushPendingEditorSync,
    );
    // Subscribe to the live store before the first request. Cancel/scope
    // changes are observed even before the parent component can unmount.
    const sync = () => queue.update(slipViewerIntent(useTimelineStore.getState()));
    const unsubscribe = useTimelineStore.subscribe(sync);
    sync();
    return () => { unsubscribe(); queue.dispose(); };
  }, []);

  const live = slipViewerIntent(useTimelineStore.getState());
  if (!live) return null;
  // A canceled/new gesture cannot display the previous pair even for one
  // React paint before the subscription's state update has committed.
  const current = slipViewerStateForIntent(view, live);
  return <SlipTwoUpPanel view={current} displayWidth={displayWidth} displayHeight={displayHeight} />;
}
