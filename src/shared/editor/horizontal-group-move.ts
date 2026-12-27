/** Common bounded horizontal move for a set of timeline participants.
 * All positions are project frames; no source window or track changes here.
 */
import type { Clip, Frame } from '../types/project';
import { MAX_FRAME } from '../utils/safe-number';

export type HorizontalMoveMember = Readonly<Pick<Clip,
  'id' | 'trackId' | 'startFrame' | 'durationFrames' | 'linkGroupId'>>;

export interface HorizontalGroupMove {
  readonly scopeId: string | null;
  readonly epoch: number;
  readonly members: readonly HorizontalMoveMember[];
}

/** One shared interval, not one independent clamp per clip. */
export function horizontalGroupMoveBounds(
  members: readonly HorizontalMoveMember[],
): { min: Frame; max: Frame } | null {
  if (members.length < 2) return null;
  let min = -MAX_FRAME, max = MAX_FRAME;
  const ids = new Set<string>();
  for (const member of members) {
    if (ids.has(member.id)
      || !Number.isSafeInteger(member.startFrame) || member.startFrame < 0
      || !Number.isSafeInteger(member.durationFrames) || member.durationFrames < 1
      || member.startFrame > MAX_FRAME - member.durationFrames) return null;
    ids.add(member.id);
    min = Math.max(min, -member.startFrame);
    max = Math.min(max, MAX_FRAME - member.startFrame - member.durationFrames);
  }
  return { min, max };
}

function lowerBound(values: readonly Frame[], frame: Frame): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const middle = lo + Math.floor((hi - lo) / 2);
    if (values[middle]! < frame) lo = middle + 1;
    else hi = middle;
  }
  return lo;
}

/**
 * Resolve one displacement for every selected start/end. Only external snap
 * targets are passed by the caller. Sorting once and finding each nearest
 * edge target avoids a selection × timeline scan on every pointer frame.
 * Ties choose the smaller displacement, independent of input ordering.
 */
export function horizontalGroupMoveDelta(
  members: readonly HorizontalMoveMember[],
  requested: Frame,
  targets: readonly Frame[] = [],
  threshold: Frame = 0,
): Frame | null {
  const bounds = horizontalGroupMoveBounds(members);
  if (!bounds || !Number.isSafeInteger(requested)) return null;
  const bounded = Math.max(bounds.min, Math.min(bounds.max, requested));
  // Respect a hit against the timeline boundary instead of snapping the
  // group back away from the wall while the pointer keeps moving past it.
  if (bounded !== requested || !Number.isFinite(threshold) || threshold < 0
    || targets.length === 0) return bounded === 0 ? 0 : bounded;
  const sorted = [...new Set(targets.filter(frame => Number.isSafeInteger(frame)
    && frame >= 0 && frame <= MAX_FRAME))].sort((a, b) => a - b);
  let best = bounded, bestDistance = Infinity;
  for (const member of members) {
    for (const edge of [member.startFrame, member.startFrame + member.durationFrames]) {
      const index = lowerBound(sorted, edge + bounded);
      for (const target of [sorted[index - 1], sorted[index]]) {
        if (target === undefined) continue;
        const delta = target - edge;
        const distance = Math.abs(delta - bounded);
        if (delta < bounds.min || delta > bounds.max || distance > threshold) continue;
        if (distance < bestDistance || (distance === bestDistance && delta < best)) {
          best = delta;
          bestDistance = distance;
        }
      }
    }
  }
  return best === 0 ? 0 : best;
}
