/**
 * The shared transcription-running flag: refcounted begin/end pairs so
 * the Captions tab and the Index tab disable each other while either
 * run is in flight, and an unbalanced end cannot wedge it on or off.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  beginTranscription,
  endTranscription,
  getTranscriptionRunRevision,
  isTranscriptionRunning,
} from './transcription-busy';

afterEach(() => {
  // Drain any run a failed assertion left open so tests stay independent.
  while (isTranscriptionRunning()) endTranscription();
});

describe('transcription-busy (shared Captions/Index run flag)', () => {
  it('starts idle, runs between begin and end, and refcounts overlaps', () => {
    expect(isTranscriptionRunning()).toBe(false);
    beginTranscription();
    expect(isTranscriptionRunning()).toBe(true);
    beginTranscription();
    endTranscription();
    expect(isTranscriptionRunning()).toBe(true);
    endTranscription();
    expect(isTranscriptionRunning()).toBe(false);
  });

  it('advances the completion revision only when a run settles', () => {
    const before = getTranscriptionRunRevision();
    beginTranscription();
    expect(getTranscriptionRunRevision()).toBe(before);
    endTranscription();
    expect(getTranscriptionRunRevision()).toBe(before + 1);
    // An unbalanced end settles nothing and advances nothing.
    endTranscription();
    expect(getTranscriptionRunRevision()).toBe(before + 1);
  });

  it('treats an extra end as a no-op instead of going negative', () => {
    endTranscription();
    expect(isTranscriptionRunning()).toBe(false);
    beginTranscription();
    expect(isTranscriptionRunning()).toBe(true);
    endTranscription();
    expect(isTranscriptionRunning()).toBe(false);
  });
});
