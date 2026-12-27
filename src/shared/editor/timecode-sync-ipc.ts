import type { Project } from '../types/project';
import type { TimecodeSyncMove, TimecodeSyncRefusalCode, TimecodeSyncRequest } from './timecode-sync';

export type { TimecodeSyncRequest };

/** Already-authorized session document, never a renderer-supplied path. */
export interface TimecodeDocumentWitness {
  filePath: string | null;
  documentEpoch: number;
  /** Prepared-open/save-receipt transport supplies this when integrated. */
  pathReceipt?: number;
}

export function isTimecodeDocumentWitness(value: unknown): value is TimecodeDocumentWitness {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<TimecodeDocumentWitness>;
  return (candidate.filePath === null || (typeof candidate.filePath === 'string'
      && candidate.filePath.length > 0 && candidate.filePath.length <= 4096 && !candidate.filePath.includes('\0')))
    && typeof candidate.documentEpoch === 'number'
    && Number.isSafeInteger(candidate.documentEpoch) && candidate.documentEpoch >= 0
    && (candidate.pathReceipt === undefined
      || (Number.isSafeInteger(candidate.pathReceipt) && candidate.pathReceipt >= 0));
}

export function sameTimecodeDocumentWitness(left: unknown, right: unknown): boolean {
  return isTimecodeDocumentWitness(left) && isTimecodeDocumentWitness(right)
    && left.filePath === right.filePath && left.documentEpoch === right.documentEpoch
    && left.pathReceipt === right.pathReceipt;
}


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
  document: TimecodeDocumentWitness;
  receipt: TimecodeSyncReceipt;
};

export type TimecodeSyncFinalized = TimecodeSyncWireFailure | {
  success: true;
  receipt: TimecodeSyncReceipt;
  /** Main history identity observed by the renderer's existing sync bridge. */
  mainEntryId: number | null;
};
