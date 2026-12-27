import { describe, expect, it } from 'vitest';
import { MAX_FRAME } from '../utils/safe-number';
import { planSlip, type SlipTarget } from './slip';

function target(overrides: Partial<SlipTarget> = {}): SlipTarget {
  return {
    clipId: 'a', inPoint: 50, outPoint: 150, durationFrames: 100,
    sourceDuration: 1000, ...overrides,
  };
}

describe('planSlip', () => {
  it.each([
    [10, 40, 140],
    [-20, 70, 170],
  ])('moves both bounds for delta %i', (delta, inPoint, outPoint) => {
    expect(planSlip([target()], delta)).toEqual({
      status: 'ready', deltaFrames: delta, windows: [{ clipId: 'a', inPoint, outPoint }],
    });
  });

  it('floors headroom in timeline frames at speed 2', () => {
    expect(planSlip([target({ inPoint: 5, outPoint: 205, speed: 2 })], 99)).toEqual({
      status: 'ready', deltaFrames: 2, windows: [{ clipId: 'a', inPoint: 1, outPoint: 201 }],
    });
    expect(planSlip([target({ inPoint: 797, outPoint: 997, speed: 2 })], -99)).toEqual({
      status: 'ready', deltaFrames: -1, windows: [{ clipId: 'a', inPoint: 799, outPoint: 999 }],
    });
  });

  it('rounds positive and negative half-frame shifts symmetrically', () => {
    const slow = target({ speed: 0.5, outPoint: 100 });
    expect(planSlip([slow], 1)).toEqual({
      status: 'ready', deltaFrames: 1, windows: [{ clipId: 'a', inPoint: 49, outPoint: 99 }],
    });
    expect(planSlip([slow], -1)).toEqual({
      status: 'ready', deltaFrames: -1, windows: [{ clipId: 'a', inPoint: 51, outPoint: 101 }],
    });
  });

  it('uses the tightest linked bounds and maps each target at its own speed', () => {
    const first = target({ inPoint: 20, outPoint: 120 });
    const second = target({ clipId: 'b', speed: 2, inPoint: 5, outPoint: 205 });
    expect(planSlip([first, second], 50)).toEqual({
      status: 'ready', deltaFrames: 2, windows: [
        { clipId: 'a', inPoint: 18, outPoint: 118 },
        { clipId: 'b', inPoint: 1, outPoint: 201 },
      ],
    });
    expect(planSlip([
      target({ inPoint: 899, outPoint: 999 }),
      target({ clipId: 'b', speed: 2, inPoint: 794, outPoint: 994 }),
    ], -50)).toEqual({
      status: 'ready', deltaFrames: -1, windows: [
        { clipId: 'a', inPoint: 900, outPoint: 1000 },
        { clipId: 'b', inPoint: 796, outPoint: 996 },
      ],
    });
  });

  it('preserves an existing positive source span, including fractional-speed slices', () => {
    expect(planSlip([target({ inPoint: 40, outPoint: 42, durationFrames: 3, speed: 0.5 })], -1))
      .toEqual({ status: 'ready', deltaFrames: -1, windows: [{ clipId: 'a', inPoint: 41, outPoint: 43 }] });
  });

  it('distinguishes no movement, no room and sub-frame movement', () => {
    expect(planSlip([target()], 0)).toEqual({ status: 'noop', reason: 'zero-delta', deltaFrames: 0 });
    expect(planSlip([target({ inPoint: 0, outPoint: 100 })], 10))
      .toEqual({ status: 'noop', reason: 'source-limit', deltaFrames: 0 });
    expect(planSlip([target({ speed: 0.25, outPoint: 75 })], -1))
      .toEqual({ status: 'noop', reason: 'sub-frame', deltaFrames: -1 });
  });

  it.each([NaN, Infinity, -Infinity, 0.5, MAX_FRAME + 1])('refuses invalid delta %s', (delta) => {
    expect(planSlip([target()], delta)).toEqual({ status: 'refused', reason: 'invalid-delta' });
  });

  it('refuses unavailable/malformed bounds and duplicate ids before planning', () => {
    expect(planSlip([target({ sourceDuration: 0 })], 1))
      .toEqual({ status: 'refused', reason: 'source-unavailable', clipId: 'a' });
    expect(planSlip([target({ outPoint: 1001 })], 1))
      .toEqual({ status: 'refused', reason: 'invalid-source-window', clipId: 'a' });
    expect(planSlip([target(), target()], 1))
      .toEqual({ status: 'refused', reason: 'duplicate-target', clipId: 'a' });
  });
  it('bounds the visible source clock even if a stored source span is shorter', () => {
    expect(planSlip([target({
      inPoint: 50, outPoint: 60, durationFrames: 100, speed: 2, sourceDuration: 300,
    })], -100)).toEqual({
      status: 'ready', deltaFrames: -25, windows: [{ clipId: 'a', inPoint: 100, outPoint: 110 }],
    });
  });

  it('does not move a fractional-speed clip onto the exclusive source end', () => {
    const slow = target({ inPoint: 10, outPoint: 11, durationFrames: 5, speed: 0.25, sourceDuration: 12 });
    expect(planSlip([slow], -4)).toEqual({ status: 'noop', reason: 'source-limit', deltaFrames: 0 });
    expect(planSlip([{ ...slow, sourceDuration: 11 }], -1))
      .toEqual({ status: 'refused', reason: 'invalid-source-window', clipId: 'a' });
  });

  it('handles extreme positive speeds without creating invalid coordinates', () => {
    expect(planSlip([target({ durationFrames: 2, speed: Number.MAX_VALUE })], 1))
      .toEqual({ status: 'refused', reason: 'invalid-source-window', clipId: 'a' });
    expect(planSlip([target({ speed: Number.MIN_VALUE })], MAX_FRAME))
      .toEqual({ status: 'noop', reason: 'sub-frame', deltaFrames: MAX_FRAME });
  });

  it('guards the mapped exclusive end despite floating-point rounding', () => {
    const slow = target({
      inPoint: 10, outPoint: 11, durationFrames: 5, speed: 0.24999999999999997, sourceDuration: 12,
    });
    expect(planSlip([slow], -5)).toEqual({ status: 'noop', reason: 'source-limit', deltaFrames: 0 });
    expect(planSlip([{ ...slow, inPoint: 11, outPoint: 12 }], 1))
      .toEqual({ status: 'refused', reason: 'invalid-source-window', clipId: 'a' });
  });

});
