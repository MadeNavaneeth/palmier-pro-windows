/**
 * One running source-frame pair and one replaceable latest request (#301).
 * The public upstream refresh pauses for about 67ms after each load.
 */
import {
  MAX_SLIP_SOURCE_SIDE, type SlipSourceFrameDraft, type SlipSourceFrameRequest, type SlipSourceFrameResult, type SlipSourceImage,
} from '../../shared/media/slip-preview-ipc';
import { hashSlipSourceIdentity } from '../../shared/media/slip-preview';
import { sameSlipViewerIntent, type SlipViewerIntent } from './slip-preview-request';

const REFRESH_MS = 67;
const MAX_RETRIES = 2;

type Ready = Extract<SlipSourceFrameResult, { status: 'ready' }>;
export interface SlipViewerPair {
  intent: SlipViewerIntent;
  result: Ready;
}
export interface SlipViewerState {
  intent: SlipViewerIntent;
  status: 'loading' | 'ready' | 'unavailable';
  /** Last successful pair, carrying its own timecode labels while loading. */
  displayed: SlipViewerPair | null;
}

function sameSlipViewerSource(a: SlipViewerIntent | null, b: SlipViewerIntent | null): boolean {
  return a !== null && b !== null && a.gestureId === b.gestureId
    && a.sourceIdentityMaterial === b.sourceIdentityMaterial;
}

/** Do not show a ready label for the previous pair after the live intent has changed. */
export function slipViewerStateForIntent(view: SlipViewerState | null, live: SlipViewerIntent): SlipViewerState {
  if (view && sameSlipViewerIntent(view.intent, live)) return view;
  return {
    intent: live, status: 'loading',
    displayed: view?.displayed && sameSlipViewerSource(view.displayed.intent, live) ? view.displayed : null,
  };
}

function image(value: unknown): SlipSourceImage | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<SlipSourceImage>;
  if (typeof v.width !== 'number' || typeof v.height !== 'number'
    || !Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height)
    || v.width <= 0 || v.height <= 0 || v.width > MAX_SLIP_SOURCE_SIDE || v.height > MAX_SLIP_SOURCE_SIDE
    || !(v.rgba instanceof Uint8Array) || v.rgba.byteLength !== v.width * v.height * 4) return null;
  return { width: v.width, height: v.height, rgba: v.rgba };
}

export function narrowSlipPair(raw: unknown, request: Pick<SlipSourceFrameDraft, 'firstSourceFrame' | 'lastSourceFrame'>): Ready | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Partial<Ready>;
  if (v.status !== 'ready' || v.firstSourceFrame !== request.firstSourceFrame
    || v.lastSourceFrame !== request.lastSourceFrame) return null;
  const first = image(v.first);
  const last = image(v.last);
  if (!first && !last) return null;
  return {
    status: 'ready', firstSourceFrame: request.firstSourceFrame, lastSourceFrame: request.lastSourceFrame,
    first, last,
  };
}

export function createSlipPreviewQueue(
  read: (request: SlipSourceFrameRequest) => Promise<unknown>,
  liveIntent: () => SlipViewerIntent | null,
  publish: (view: SlipViewerState | null) => void,
  prepare?: () => Promise<void>,
  hashIdentity: (material: string) => Promise<string> = hashSlipSourceIdentity,
) {
  let desired: SlipViewerIntent | null = null;
  let displayed: SlipViewerPair | null = null;
  let active = false;
  let pending = false;
  let retries = 0;
  let disposed = false;
  let nextAllowed = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let preparedGesture: symbol | null = null;
  let hashedIdentity: { gestureId: symbol; material: string; digest: string } | null = null;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function pump() {
    if (disposed || active || !pending || !desired || timer !== null) return;
    const delay = Math.max(0, nextAllowed - performance.now());
    if (delay > 0) {
      timer = setTimeout(() => { timer = null; pump(); }, delay);
      return;
    }
    const attempt = desired;
    active = true;
    pending = false;
    void Promise.resolve().then(async () => {
      // A cancellation can occur between scheduling and actual dispatch.
      if (disposed || !sameSlipViewerIntent(attempt, desired) || !sameSlipViewerIntent(attempt, liveIntent())) {
        return null;
      }
      // The main decoder resolves against its mirrored project. In particular,
      // an editorial write such as batch relink need not change updatedAt.
      // Settle any local edit before the first source request of a gesture.
      if (prepare && preparedGesture !== attempt.gestureId) {
        await prepare();
        const current = liveIntent();
        if (disposed || !current || current.gestureId !== attempt.gestureId
          || current.sourceIdentityMaterial !== attempt.sourceIdentityMaterial) return null;
        preparedGesture = attempt.gestureId;
      }
      if (disposed || !sameSlipViewerIntent(attempt, desired) || !sameSlipViewerIntent(attempt, liveIntent())) return null;

      // Compute the bounded opaque identity locally; the raw source path and
      // canonical source material never cross the IPC bridge. Pointer movement
      // does not change source identity, so hash only once per stable gesture.
      if (hashedIdentity?.gestureId !== attempt.gestureId
        || hashedIdentity.material !== attempt.sourceIdentityMaterial) {
        const digest = await hashIdentity(attempt.sourceIdentityMaterial);
        const current = liveIntent();
        if (disposed || !current || current.gestureId !== attempt.gestureId
          || current.sourceIdentityMaterial !== attempt.sourceIdentityMaterial) return null;
        hashedIdentity = { gestureId: attempt.gestureId, material: attempt.sourceIdentityMaterial, digest };
      }
      if (disposed || !sameSlipViewerIntent(attempt, desired) || !sameSlipViewerIntent(attempt, liveIntent())) return null;
      return read({ ...attempt.request, sourceIdentity: hashedIdentity.digest });
    }).then(raw => settle(attempt, raw), () => settle(attempt, null));
  }

  function settle(attempt: SlipViewerIntent, raw: unknown) {
    active = false;
    nextAllowed = performance.now() + REFRESH_MS;
    if (disposed) return;

    // Store updates are synchronous, but React render/effect timing is not.
    // Check the live controller/gesture again before publishing any pixels.
    const current = liveIntent();
    if (!sameSlipViewerIntent(current, desired)) {
      update(current);
      return;
    }
    if (sameSlipViewerIntent(attempt, desired)) {
      pending = false;
      const ready = narrowSlipPair(raw, attempt.request);
      if (ready) {
        displayed = { intent: attempt, result: ready };
        publish({ intent: attempt, status: 'ready', displayed });
      } else {
        const status = raw && typeof raw === 'object' ? (raw as { status?: unknown }).status : undefined;
        if ((status === 'busy' || status === 'stale') && retries < MAX_RETRIES) {
          retries++;
          pending = true;
        } else {
          displayed = null;
          publish({ intent: attempt, status: 'unavailable', displayed: null });
        }
      }
    }
    pump();
  }

  function update(intent: SlipViewerIntent | null) {
    if (disposed || sameSlipViewerIntent(intent, desired)) return;
    if (!sameSlipViewerSource(intent, desired)) {
      displayed = null;
      preparedGesture = null;
      hashedIdentity = null;
    }
    desired = intent;
    retries = 0;
    pending = intent !== null;
    if (!intent) {
      clearTimer();
      publish(null);
      return;
    }
    publish({ intent, status: 'loading', displayed });
    pump();
  }

  return {
    update,
    dispose() {
      disposed = true;
      desired = null;
      displayed = null;
      pending = false;
      preparedGesture = null;
      hashedIdentity = null;
      clearTimer();
    },
  };
}
