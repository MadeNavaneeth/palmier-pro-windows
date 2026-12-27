import { useTimelineStore } from '../store/timeline';
import { carriesAuthoredChange } from '../../shared/editor/controller';
import type { PreviewHistogramEvent } from '../../shared/preview/histogram-wire';
import { readHistogramEvent } from './preview-scope-view';

interface HistogramSubscriptionOptions {
  subscribe(enabled: boolean, id?: number): Promise<boolean>;
  listen(callback: (event: unknown, subscriptionId: unknown) => void): () => void;
  isReady(): boolean;
  onReady(callback: () => void): () => void;
  publish(event: PreviewHistogramEvent): void;
}

let nextSubscriptionId = 0;

/**
 * One subscription per mounted inspector. An authored adoption invalidates
 * old events immediately, then replays the current accepted main-side memo
 * after the editor mirror settles. The tag fences even same-time old events.
 */
export function bindPreviewHistogram(options: HistogramSubscriptionOptions): () => void {
  let active = true, inFlight = false, needsReplay = true;
  let subscriptionId = ++nextSubscriptionId;
  let latestGeneration = 0;

  function requestReplay(): void {
    if (!active || inFlight || !needsReplay || !options.isReady()) return;
    const id = subscriptionId;
    needsReplay = false;
    inFlight = true;
    const settle = (ok: boolean) => {
      inFlight = false;
      if (!active) return;
      if (!ok && id === subscriptionId) options.publish(null);
      // A concurrent editorial change can require one trailing replay.
      requestReplay();
    };
    try { void options.subscribe(true, id).then(settle, () => settle(false)); }
    catch { settle(false); }
  }

  const offLocal = useTimelineStore.subscribe((state, previous) => {
    if (state.controller !== previous.controller
      || (state.project !== previous.project && carriesAuthoredChange(previous.project, state.project))) {
      subscriptionId = ++nextSubscriptionId;
      needsReplay = true;
      options.publish(null);
      queueMicrotask(requestReplay);
    }
  });
  const off = options.listen((raw, eventId) => {
    if (!active || eventId !== subscriptionId) return;
    const next = readHistogramEvent(raw);
    if (next && next.stamp.generation < latestGeneration) return;
    if (next) latestGeneration = next.stamp.generation;
    options.publish(next);
  });
  const offReady = options.onReady(requestReplay);
  requestReplay();

  return () => {
    active = false;
    offReady();
    offLocal();
    off();
    try { void options.subscribe(false).catch(() => {}); }
    catch { /* renderer is closing */ }
  };
}
