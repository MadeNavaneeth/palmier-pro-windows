/**
 * Window-wide "a transcription is running" flag, shared by the two
 * renderer surfaces that start one: the Captions tab (Generate captions,
 * over the media:transcribe IPC) and the Index Transcript mode
 * (Transcribe, over the editor executor's transcript-only timeline
 * transcribe). The tabs never render at the same time, so a run started
 * in one must still disable the other's button when the user switches
 * tabs mid-run; a local useState in each panel cannot see the other.
 *
 * Session-only and in-memory, like the caption-preview session state in
 * store/ui.ts: nothing here persists, and an agent-initiated
 * transcribe_audio in the main process is not visible to this flag (the
 * executor path reports no renderer busy state today).
 *
 * Balanced begin/end pairs, refcounted so overlapping runs keep the
 * flag up until the last one settles; an extra end is a no-op. Settling
 * a run also advances a completion revision: a transcript-only run
 * changes nothing in the project, so a panel that mounted mid-run (the
 * Index mode was switched away and back) learns the transcript now
 * exists only from that revision, not from a project change.
 */

import { useSyncExternalStore } from 'react';

let runningCount = 0;
let runRevision = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Mark one transcription run started. Pair with endTranscription(). */
export function beginTranscription(): void {
  runningCount += 1;
  emit();
}

/** Mark one transcription run settled. Extra calls are no-ops. */
export function endTranscription(): void {
  if (runningCount === 0) return;
  runningCount -= 1;
  runRevision += 1;
  emit();
}

/** How many runs have settled; advances once per endTranscription(). */
export function getTranscriptionRunRevision(): number {
  return runRevision;
}

/** Whether any renderer-started transcription is currently running. */
export function isTranscriptionRunning(): boolean {
  return runningCount > 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * React subscription to isTranscriptionRunning. The server snapshot is
 * the live value too: this renderer never hydrates server markup, so
 * there is no mismatch to avoid, and static renders show the truth.
 */
export function useTranscriptionRunning(): boolean {
  return useSyncExternalStore(subscribe, isTranscriptionRunning, isTranscriptionRunning);
}

/** React subscription to getTranscriptionRunRevision (live snapshot, as above). */
export function useTranscriptionRunRevision(): number {
  return useSyncExternalStore(subscribe, getTranscriptionRunRevision, getTranscriptionRunRevision);
}
