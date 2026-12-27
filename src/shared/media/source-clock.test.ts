import { describe, expect, it } from 'vitest';
import {
  sourceClockAlignedStart, sourceClockFromFrameCount, sourceClockFromLabel, sourceClockSeconds,
  type SourceClock, type SourceClockAlignment,
} from './source-clock';

const fps25 = { numerator: 25, denominator: 1 };
const ntsc = { numerator: 30000, denominator: 1001 };
const ntsc60 = { numerator: 60000, denominator: 1001 };
const raw = (frameCount: number, rate = fps25, drop = false) =>
  sourceClockFromFrameCount(frameCount, rate, drop)!;
const align = (changes: Partial<SourceClockAlignment> = {}) => sourceClockAlignedStart({
  referenceClock: raw(0), targetClock: raw(0), referenceStartFrame: 0,
  referenceInPoint: 0, targetInPoint: 0, referenceSpeed: 1, projectFps: 25, ...changes,
});

describe('source-clock arithmetic', () => {
  it('uses an exact rational source rate, not the display quanta', () => {
    expect(sourceClockSeconds(raw(250, { numerator: 50, denominator: 1 }))).toBe(5);
    expect(sourceClockSeconds(raw(30000, ntsc, true))).toBe(1001);
    expect(sourceClockFromLabel('00:10:00:00', { numerator: 12800, denominator: 512 })?.frameCount)
      .toBe(15000);
    expect(sourceClockSeconds(raw(17982, ntsc, true))).toBeCloseTo(599.9994, 8);
    const film = sourceClockFromLabel('00:10:00:00', { numerator: 24000, denominator: 1001 })!;
    expect(film.frameCount).toBe(14400);
    expect(sourceClockSeconds(film)).toBeCloseTo(600.6, 8);
    const ndf = sourceClockFromLabel('00:10:00:00', ntsc)!;
    expect(ndf.frameCount).toBe(18000);
    expect(sourceClockSeconds(ndf)).toBeCloseTo(600.6, 8);
  });

  it('counts 29.97 drop-frame labels once, including minute/ten-minute/hour boundaries', () => {
    const examples = [
      ['00:00:00;00', 0], ['00:00:59;29', 1799], ['00:01:00;02', 1800],
      ['00:09:59;29', 17981], ['00:10:00;00', 17982], ['01:00:00;00', 107892],
    ] as const;
    for (const [label, frame] of examples) {
      const clock = sourceClockFromLabel(label, ntsc)!;
      expect(clock.frameCount).toBe(frame);
      expect(clock.dropFrame).toBe(true);
      expect(sourceClockSeconds(clock)).toBe(sourceClockSeconds(raw(frame, ntsc, true)));
    }
    expect(sourceClockFromLabel('01:00:00;00', { numerator: 60000, denominator: 2002 })?.frameCount)
      .toBe(107892);
  });

  it('counts 59.94 drop-frame labels using four skipped labels', () => {
    expect(sourceClockFromLabel('00:00:59;59', ntsc60)?.frameCount).toBe(3599);
    expect(sourceClockFromLabel('00:01:00;04', ntsc60)?.frameCount).toBe(3600);
    expect(sourceClockFromLabel('00:10:00;00', ntsc60)?.frameCount).toBe(35964);
  });

  it('refuses malformed, skipped, overflowing and ambiguous timecode labels', () => {
    for (const label of [
      '00:01:00;00', '00:01:00;01', '00:00:00;30', '00:60:00;01', '1:00:00;00',
      '00:00:60;00', '00:00:00;0', '00:00:00;00\n', '-01:00:00;00',
      '9007199254740991:00:00;00', '9007199254740992:00:00;00',
    ]) expect(sourceClockFromLabel(label, ntsc)).toBeNull();
    for (const label of ['00:01:00;02', '00:01:00;03', '00:00:00;60']) {
      expect(sourceClockFromLabel(label, ntsc60)).toBeNull();
    }
    expect(sourceClockFromLabel('00:00:00;00', fps25)).toBeNull();
    expect(sourceClockFromLabel('00:00:00;00', { numerator: 2997, denominator: 100 })).toBeNull();
    expect(sourceClockFromLabel('00:00:00:00', { numerator: 2997, denominator: 100 })).toBeNull();
    expect(sourceClockFromLabel('00:00:00:25', fps25)).toBeNull();
    expect(sourceClockFromLabel('00:00:00:00', { numerator: 0, denominator: 1 })).toBeNull();
    expect(sourceClockFromLabel('00:00:01:00', { numerator: 1, denominator: 2 })).toBeNull();
  });

  it('rejects invalid raw clocks and does not infer drop counting from a rounded rate', () => {
    for (const frame of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(sourceClockFromFrameCount(frame, ntsc, false)).toBeNull();
    }
    for (const rate of [
      { numerator: 0, denominator: 1 }, { numerator: 30, denominator: 0 },
      { numerator: 30.5, denominator: 1 }, { numerator: Infinity, denominator: 1 },
      { numerator: 1, denominator: -1 }, { numerator: Number.MAX_SAFE_INTEGER + 1, denominator: 1 },
    ]) expect(sourceClockFromFrameCount(1, rate, false)).toBeNull();
    expect(sourceClockFromFrameCount(1, { numerator: 30, denominator: 1 }, true)).toBeNull();
    expect(sourceClockFromFrameCount(1, { numerator: 2997, denominator: 100 }, true)).toBeNull();
    expect(sourceClockSeconds(raw(5, { numerator: 5, denominator: 2 }))).toBe(2);
    expect(sourceClockSeconds({ frameCount: -1, rate: fps25, dropFrame: false })).toBeNull();
    const suppliedRate = { ...ntsc };
    const clock = raw(30000, suppliedRate);
    suppliedRate.numerator = 30;
    expect(sourceClockSeconds(clock)).toBe(1001);
  });

  it('aligns equal and differing clocks, project-frame trim offsets, and constant reference speed', () => {
    expect(align({ referenceStartFrame: 120, referenceClock: raw(90000), targetClock: raw(90000) }))
      .toBe(120);
    expect(align({ referenceClock: raw(1000), targetClock: raw(1250) })).toBe(250);
    expect(align({ referenceStartFrame: 100, referenceInPoint: 50 })).toBe(50);
    expect(align({ referenceInPoint: 50, targetInPoint: 30 })).toBe(-20);
    expect(align({ referenceSpeed: 2, targetClock: raw(250) })).toBe(125);
    expect(align({ referenceStartFrame: 100, referenceSpeed: 0.5, referenceInPoint: 10,
      targetInPoint: 20, targetClock: raw(50, { numerator: 50, denominator: 1 }) })).toBe(170);
  });

  it('keeps mixed-rate sources and fractional NTSC drift aligned', () => {
    expect(align({ referenceClock: raw(250), targetClock: raw(500, { numerator: 50, denominator: 1 }) }))
      .toBe(0);
    expect(align({ projectFps: 30, referenceClock: raw(0), targetClock: raw(18000, ntsc) }))
      .toBe(18018);
    expect(align({ projectFps: 30, targetClock: raw(17982, ntsc, true) })).toBe(18000);
    expect(align({ referenceClock: raw(Number.MAX_SAFE_INTEGER - 1, ntsc),
      targetClock: raw(Number.MAX_SAFE_INTEGER, ntsc), projectFps: 30 })).toBe(1);
  });

  it('returns signed raw placement and rounds only after combining trim and speed', () => {
    expect(align({ referenceClock: raw(100), targetClock: raw(0) })).toBe(-100);
    expect(align({ targetClock: raw(1, { numerator: 60, denominator: 1 }), projectFps: 30 }))
      .toBe(1);
    expect(align({ referenceClock: raw(1, { numerator: 60, denominator: 1 }), projectFps: 30 }))
      .toBe(-1);
    expect(align({ referenceStartFrame: 1, referenceClock: raw(1, { numerator: 60, denominator: 1 }),
      projectFps: 30 })).toBe(1);
    // 1/60 s at 30 fps = 0.5 frame; /2 speed = 0.25. Prematurely
    // rounding the lag to 1 would give 1 instead of 0.
    expect(align({ targetClock: raw(1, { numerator: 60, denominator: 1 }),
      projectFps: 30, referenceSpeed: 2 })).toBe(0);
    // (29 / 25) * 25 / 2 is exactly 14.5, but separate floating point
    // operations produce 14.499999999999998. Signed ties must still round up.
    expect(align({ targetClock: raw(29), referenceSpeed: 2 })).toBe(15);
    expect(align({ referenceClock: raw(29), referenceSpeed: 2 })).toBe(-15);
    expect(align({ referenceStartFrame: 29, referenceClock: raw(29), referenceSpeed: 2 })).toBe(15);
    expect(align({ referenceStartFrame: Number.MAX_SAFE_INTEGER - 1,
      targetClock: raw(1, { numerator: 60, denominator: 1 }), projectFps: 30 }))
      .toBe(Number.MAX_SAFE_INTEGER);
  });

  it('uses the actual project decimal fps and speed, including numeric exponent notation', () => {
    expect(align({ targetClock: raw(1, { numerator: 2, denominator: 1 }),
      projectFps: 2.5, referenceSpeed: 0.5 })).toBe(3);
    expect(align({ targetClock: raw(30000, ntsc), projectFps: 29.97 })).toBe(30000);
    expect(align({ targetClock: raw(1), projectFps: 1e-7, referenceSpeed: 1e-4 })).toBe(0);
    expect(align({ targetClock: raw(5), projectFps: 1e21, referenceSpeed: 1e20 })).toBe(2);
    expect(align({ targetClock: raw(1), projectFps: 1e21 })).toBeNull();
  });

  it('refuses invalid alignment inputs without inventing a placement', () => {
    for (const changes of [
      { projectFps: 0 }, { projectFps: Infinity }, { referenceSpeed: NaN },
      { referenceSpeed: 0 }, { referenceSpeed: -1 }, { referenceSpeed: 0.00001 },
      { referenceStartFrame: -1 }, { referenceInPoint: 0.5 }, { targetInPoint: -1 },
      { referenceStartFrame: Number.MAX_SAFE_INTEGER, targetInPoint: 1 },
      { targetClock: { frameCount: 1, rate: fps25, dropFrame: true } as SourceClock },
    ]) expect(align(changes)).toBeNull();
  });
});
