import { useTimelineStore } from '../store/timeline';
import { useProjectStore } from '../store/project';
import { carriesAuthoredChange } from '../../shared/editor/controller';
import type { PreviewHistogramEvent } from '../../shared/preview/histogram-wire';
import { readHistogramEvent } from './preview-scope-view';

interface HistogramSubscriptionOptions {
  subscribe(enabled: boolean, id?: number): Promise<boolean>;
  listen(callback: (event: unknown, subscriptionId: unknown) => void): () => void;
  isReady(): boolean;
  /** Can the local confirmed editorial snapshot accept live scope events? */
  canAccept?(): boolean;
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
    if (!active || inFlight || !needsReplay || !options.isReady()
      || (options.canAccept && !options.canAccept())) return;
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

  function invalidate(): void {
    subscriptionId = ++nextSubscriptionId;
    needsReplay = true;
    options.publish(null);
    queueMicrotask(requestReplay);
  }

  let historyEpoch = useTimelineStore.getState().controller.getHistoryEpoch();
  const offLocal = useTimelineStore.subscribe((state, previous) => {
    const epoch = state.controller.getHistoryEpoch();
    const documentChanged = state.controller !== previous.controller || epoch !== historyEpoch;
    historyEpoch = epoch;
    if (documentChanged
      || (state.project !== previous.project && carriesAuthoredChange(previous.project, state.project))) invalidate();
  });
  const offIdentity = useProjectStore.subscribe((state, previous) => {
    // A known-unknown document identity can clear without changing project
    // bytes (e.g. an exact-echo switch). Don't show that window's old scope.
    if (state.sessionIdentityUnverified && !previous.sessionIdentityUnverified) invalidate();
  });
  const off = options.listen((raw, eventId) => {
    if (!active || eventId !== subscriptionId) return;
    const next = readHistogramEvent(raw);
    if (next && next.stamp.generation < latestGeneration) return;
    // The producer can accept a newer frame while this detached consumer
    // still holds its old editorial snapshot. Timestamp/frame equality is
    // not proof of adoption. Keep immediate confirmed cursor scrubbing,
    // but discard and replay an event received during an editorial/identity hold.
    if (next && options.canAccept && !options.canAccept()) {
      invalidate();
      return;
    }
    if (next) latestGeneration = next.stamp.generation;
    options.publish(next);
  });
  const offReady = options.onReady(requestReplay);
  requestReplay();

  return () => {
    active = false;
    offReady();
    offIdentity();
    offLocal();
    off();
    try { void options.subscribe(false).catch(() => {}); }
    catch { /* renderer is closing */ }
  };
}
