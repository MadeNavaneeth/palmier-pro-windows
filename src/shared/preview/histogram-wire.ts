import { MAX_CANVAS_EDGE } from '../project/aspect-ratio';
import { MAX_FRAME } from '../utils/safe-number';
import type { PreviewHistogram } from './histogram';

/** Stamped in main from the actual current render request, not renderer state. */
export interface PreviewFrameStamp {
  readonly generation: number;
  readonly projectToken: number;
  readonly frameIndex: number;
  readonly width: number;
  readonly height: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export type ScopePaintReport = { kind: 'painted'; stamp: PreviewFrameStamp }
  | { kind: 'clear'; throughGeneration: number };
export type PreviewHistogramEvent = { readonly stamp: PreviewFrameStamp; readonly bins: PreviewHistogram | null } | null;

const boundedInteger = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;

export function isPreviewFrameStamp(value: unknown): value is PreviewFrameStamp {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return boundedInteger(s.generation, 1, Number.MAX_SAFE_INTEGER)
    && boundedInteger(s.projectToken, 1, Number.MAX_SAFE_INTEGER)
    && boundedInteger(s.frameIndex, 0, MAX_FRAME)
    && boundedInteger(s.width, 1, MAX_CANVAS_EDGE)
    && boundedInteger(s.height, 1, MAX_CANVAS_EDGE)
    && typeof s.createdAt === 'string' && s.createdAt.length <= 64
    && typeof s.updatedAt === 'string' && s.updatedAt.length <= 64;
}

export function samePreviewFrameStamp(a: PreviewFrameStamp, b: PreviewFrameStamp): boolean {
  return a.generation === b.generation && a.projectToken === b.projectToken
    && a.frameIndex === b.frameIndex && a.width === b.width && a.height === b.height
    && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt;
}
