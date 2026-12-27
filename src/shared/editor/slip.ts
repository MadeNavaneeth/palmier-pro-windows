/**
 * Slip editing (upstream Palmier Pro PR #301 / issue #300).
 * Shift source windows as a group without changing the timeline geometry.
 */
import type { Frame } from '../types/project';
import { effectiveSpeed } from '../media/source-time';
import { MAX_FRAME } from '../utils/safe-number';

export interface SlipTarget {
  clipId: string;
  inPoint: Frame;
  outPoint: Frame;
  durationFrames: Frame;
  /** Source length measured in project frames, not the source fps. */
  sourceDuration: Frame;
  speed?: number;
}

export interface SlipWindow {
  clipId: string;
  inPoint: Frame;
  outPoint: Frame;
}

export type SlipRefusal = {
  status: 'refused';
  reason: 'invalid-delta' | 'clip-not-found' | 'unsupported-clip'
    | 'track-not-found' | 'track-locked' | 'source-unavailable'
    | 'invalid-source-window' | 'duplicate-target';
  clipId?: string;
};

export type SlipNoop = {
  status: 'noop';
  reason: 'zero-delta' | 'source-limit' | 'sub-frame';
  deltaFrames: Frame;
};

export type SlipPlan = {
  status: 'ready';
  deltaFrames: Frame;
  windows: SlipWindow[];
};

export type SlipPlanResult = SlipPlan | SlipNoop | SlipRefusal;
export type SlipResult = (Omit<SlipPlan, 'status'> & { status: 'applied' }) | SlipNoop | SlipRefusal;

function validFrame(frame: Frame): boolean {
  return Number.isSafeInteger(frame) && frame >= 0 && frame <= MAX_FRAME;
}

/**
 * Positive pointer delta reveals earlier material; negative reveals later.
 * Bound the shared timeline displacement before mapping it to each source.
 * Round source shifts symmetrically (nearest, ties away from zero), like
 * Swift's rounded(), rather than JS Math.round's negative-half behavior.
 */
export function planSlip(targets: readonly SlipTarget[], requestedDelta: Frame): SlipPlanResult {
  if (!Number.isSafeInteger(requestedDelta) || Math.abs(requestedDelta) > MAX_FRAME) {
    return { status: 'refused', reason: 'invalid-delta' };
  }
  if (targets.length === 0) return { status: 'refused', reason: 'clip-not-found' };

  let lower = -MAX_FRAME;
  let upper = MAX_FRAME;
  const seen = new Set<string>();
  const tails = new Map<string, number>();
  for (const target of targets) {
    const { clipId, inPoint, outPoint, durationFrames, sourceDuration } = target;
    if (seen.has(clipId)) return { status: 'refused', reason: 'duplicate-target', clipId };
    seen.add(clipId);
    if (!validFrame(sourceDuration) || sourceDuration === 0) {
      return { status: 'refused', reason: 'source-unavailable', clipId };
    }
    if (!validFrame(inPoint) || !validFrame(outPoint) || outPoint <= inPoint
      || outPoint > sourceDuration || !validFrame(durationFrames) || durationFrames === 0) {
      return { status: 'refused', reason: 'invalid-source-window', clipId };
    }
    const speed = effectiveSpeed(target.speed);
    // Stored trim spans can differ from the visible source clock after
    // fractional edits or migration. Preserve the stored span, but reserve
    // enough source for the last visible sample and rounded consumption.
    const lastOffset = (durationFrames - 1) * speed;
    const safeSpan = Math.max(
      outPoint - inPoint,
      Math.round(durationFrames * speed),
      Math.floor(lastOffset) + 1,
    );
    if (!validFrame(safeSpan) || safeSpan > sourceDuration - inPoint
      || inPoint + lastOffset >= sourceDuration) {
      return { status: 'refused', reason: 'invalid-source-window', clipId };
    }
    // Apply the same exclusive-end addition as the preview source clock;
    // floating-point rounding near an integer can otherwise touch EOF.
    const tail = Math.min(
      sourceDuration - inPoint - safeSpan,
      Math.ceil(sourceDuration - lastOffset) - 1 - inPoint,
    );
    if (tail < 0) return { status: 'refused', reason: 'invalid-source-window', clipId };
    tails.set(clipId, tail);
    lower = Math.max(lower, -Math.floor(tail / speed));
    upper = Math.min(upper, Math.floor(inPoint / speed));
  }

  if (requestedDelta === 0) return { status: 'noop', reason: 'zero-delta', deltaFrames: 0 };
  const deltaFrames = Math.min(upper, Math.max(lower, requestedDelta));
  if (deltaFrames === 0) return { status: 'noop', reason: 'source-limit', deltaFrames: 0 };

  const windows: SlipWindow[] = [];
  for (const target of targets) {
    const { clipId, inPoint, outPoint, sourceDuration, durationFrames } = target;
    const roundedShift = Math.sign(deltaFrames)
      * Math.round(Math.abs(deltaFrames) * effectiveSpeed(target.speed));
    // Clamp again in source space so rounding can never exceed either end.
    const shift = Math.min(inPoint, Math.max(-tails.get(clipId)!, roundedShift));
    if (inPoint - shift + (durationFrames - 1) * effectiveSpeed(target.speed) >= sourceDuration) {
      return { status: 'refused', reason: 'invalid-source-window', clipId };
    }
    if (shift !== 0) windows.push({
      clipId,
      inPoint: inPoint - shift,
      outPoint: outPoint - shift,
    });
  }
  return windows.length
    ? { status: 'ready', deltaFrames, windows }
    : { status: 'noop', reason: 'sub-frame', deltaFrames };
}
