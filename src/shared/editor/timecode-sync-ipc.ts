import type { Project } from '../types/project';
import type { TimecodeSyncMove, TimecodeSyncRefusalCode, TimecodeSyncRequest } from './timecode-sync';

export type { TimecodeSyncRequest };

export type TimecodeSyncErrorCode = TimecodeSyncRefusalCode
  | 'invalid-request' | 'no-session' | 'busy' | 'stale' | 'cancelled' | 'failed';

export interface TimecodeSyncWireFailure {
  success: false;
  code: TimecodeSyncErrorCode;
}

/** Only editorial placement receipt; no file paths, clock bytes or process details. */
export interface TimecodeSyncReceipt {
  scopeTimelineId: string | null;
  changed: boolean;
  shiftedFrames: number;
  moves: TimecodeSyncMove[];
}

export type TimecodeSyncPrepared = TimecodeSyncWireFailure | {
  success: true;
  ticket: string;
  /** Same existing session project snapshot as editor:get-state, for local authored-baseline checking. */
  baseline: Project;
  receipt: TimecodeSyncReceipt;
};

export type TimecodeSyncFinalized = TimecodeSyncWireFailure | {
  success: true;
  receipt: TimecodeSyncReceipt;
  /** Main history identity observed by the renderer's existing sync bridge. */
  mainEntryId: number | null;
};
