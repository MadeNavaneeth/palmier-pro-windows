/**
 * Caption prep coordination (upstream PR #372 slice): latest-wins
 * cancellation and revision revalidation before cues are committed.
 *
 * The planner is injected through `commit`'s compute callback, so these are
 * unit tests of the contract, not of the packing math (planner.test.ts owns
 * that): a stale result is discarded after a revision bump, cancellation
 * stops the work, and a current result is applied.
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaptionCue } from './planner';
import { CaptionPrepQueue } from './prep';

const CUES: CaptionCue[] = [{ startSec: 0, endSec: 1, text: 'Hello' }];

function queueAt(revision: () => string) {
  return new CaptionPrepQueue({ currentRevision: revision });
}

describe('CaptionPrepQueue (#372 prep)', () => {
  it('commits the planned cues while the revision is unchanged', () => {
    const queue = queueAt(() => 'rev-1');
    const handle = queue.begin({ revision: 'rev-1' });
    const plan = vi.fn(() => CUES);

    const result = handle.commit(plan);

    expect(result).toEqual({ status: 'current', cues: CUES });
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it('discards a result whose revision moved while planning ran', () => {
    let revision = 'rev-1';
    const queue = queueAt(() => revision);
    const handle = queue.begin({ revision: 'rev-1' });

    // The timeline is edited by another writer between snapshot and commit.
    const result = handle.commit(() => {
      revision = 'rev-2';
      return CUES;
    });

    expect(result.status).toBe('stale');
    expect(result.cues).toEqual(CUES); // planned, but never applied
  });

  it('skips planning entirely when the revision already moved', () => {
    const queue = queueAt(() => 'rev-2');
    const handle = queue.begin({ revision: 'rev-1' });
    const plan = vi.fn(() => CUES);

    const result = handle.commit(plan);

    expect(result).toEqual({ status: 'stale', cues: [] });
    expect(plan).not.toHaveBeenCalled();
  });

  it('stops work when cancelled before planning', () => {
    const queue = queueAt(() => 'rev-1');
    const handle = queue.begin({ revision: 'rev-1' });
    const plan = vi.fn(() => CUES);

    handle.cancel();

    expect(handle.cancelled).toBe(true);
    expect(handle.commit(plan)).toEqual({ status: 'cancelled', cues: [] });
    expect(plan).not.toHaveBeenCalled();
  });

  it('discards the result when cancelled during planning', () => {
    const queue = queueAt(() => 'rev-1');
    const handle = queue.begin({ revision: 'rev-1' });

    const result = handle.commit(() => {
      handle.cancel();
      return CUES;
    });

    expect(result).toEqual({ status: 'cancelled', cues: [] });
  });

  it('fires registered abort hooks once, including late registrations', () => {
    const queue = queueAt(() => 'rev-1');
    const handle = queue.begin({ revision: 'rev-1' });
    const abort = vi.fn();
    handle.onCancel(abort);

    handle.cancel();
    handle.cancel();

    expect(abort).toHaveBeenCalledTimes(1);

    // A hook registered after cancellation fires immediately rather than
    // leaving a child process or fetch running.
    const late = vi.fn();
    handle.onCancel(late);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('invalidates the older request when a newer one begins', () => {
    const queue = queueAt(() => 'rev-1');
    const first = queue.begin({ revision: 'rev-1' });
    const firstAbort = vi.fn();
    first.onCancel(firstAbort);

    const second = queue.begin({ revision: 'rev-1' });

    expect(first.cancelled).toBe(true);
    expect(firstAbort).toHaveBeenCalledTimes(1);
    expect(queue.isCurrent(first)).toBe(false);
    expect(queue.isCurrent(second)).toBe(true);
    expect(first.commit(() => CUES)).toEqual({ status: 'cancelled', cues: [] });
    expect(second.commit(() => CUES)).toEqual({ status: 'current', cues: CUES });
  });

  it('cancel() targets only the newest request', () => {
    const queue = queueAt(() => 'rev-1');
    const first = queue.begin({ revision: 'rev-1' });
    const second = queue.begin({ revision: 'rev-1' });

    expect(queue.cancel()).toBe(true);

    expect(first.cancelled).toBe(true); // superseded by begin
    expect(second.cancelled).toBe(true);
    expect(queue.cancel()).toBe(false);
  });

  it('without a revision the result is current unless cancelled (main IPC gate)', () => {
    const queue = new CaptionPrepQueue();
    const handle = queue.begin();

    expect(handle.commit(() => CUES)).toEqual({ status: 'current', cues: CUES });
  });
});
