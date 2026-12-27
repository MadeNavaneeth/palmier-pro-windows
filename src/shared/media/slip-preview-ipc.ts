import type { Frame } from '../types/project';

export const MAX_SLIP_SOURCE_SIDE = 480;

/** The renderer names a timed source window, never a filesystem path. */
export interface SlipSourceFrameRequest {
  scopeId: string | null;
  clipId: string;
  assetId: string;
  projectCreatedAt: string;
  projectUpdatedAt: string;
  projectFps: number;
  firstSourceFrame: Frame;
  lastSourceFrame: Frame;
  /** Opaque digest of the current source identity, never an asset path. */
  sourceIdentity: string;
}

/** Renderer-local request before its source digest is prepared. */
export type SlipSourceFrameDraft = Omit<SlipSourceFrameRequest, 'sourceIdentity'>;

export interface SlipSourceImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export type SlipSourceFrameResult = {
  status: 'ready';
  firstSourceFrame: Frame;
  lastSourceFrame: Frame;
  /** Independent decode failure on one side leaves that pane unavailable. */
  first: SlipSourceImage | null;
  last: SlipSourceImage | null;
} | { status: 'invalid' | 'unavailable' | 'stale' | 'busy' };
