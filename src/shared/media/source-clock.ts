/**
 * Source-clock arithmetic for synchronization (public GPL upstream #269/#354).
 *
 * A clock is a raw, non-negative source frame count and its exact rate, not a
 * project-frame offset or a rounded MediaAsset.fps. Reading verified source
 * metadata, selecting linked clips and moving them safely are separate tasks.
 * No midnight wrap, capture-date inference or interchange fallback is applied.
 */
export interface SourceClockRate {
  /** Exact source timecode frames per second (e.g. 30000/1001). */
  readonly numerator: number;
  readonly denominator: number;
}

export interface SourceClock {
  readonly frameCount: number;
  readonly rate: SourceClockRate;
  readonly dropFrame: boolean;
}

function nonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validRate(rate: SourceClockRate): boolean {
  return !!rate
    && Number.isSafeInteger(rate.numerator) && rate.numerator > 0
    && Number.isSafeInteger(rate.denominator) && rate.denominator > 0;
}

function rateEquals(rate: SourceClockRate, numerator: number, denominator: number): boolean {
  return BigInt(rate.numerator) * BigInt(denominator)
    === BigInt(rate.denominator) * BigInt(numerator);
}

function dropCount(rate: SourceClockRate): number {
  if (rateEquals(rate, 30000, 1001)) return 2;
  if (rateEquals(rate, 60000, 1001)) return 4;
  return 0;
}

/** Raw frame counts already account for skipped drop-frame labels. */
export function sourceClockFromFrameCount(
  frameCount: number,
  rate: SourceClockRate,
  dropFrame: boolean,
): SourceClock | null {
  if (!nonNegativeInteger(frameCount) || !validRate(rate) || typeof dropFrame !== 'boolean') return null;
  if (dropFrame && dropCount(rate) === 0) return null;
  return {
    frameCount,
    rate: { numerator: rate.numerator, denominator: rate.denominator },
    dropFrame,
  };
}

/**
 * The display quanta is exact for integral and standard 1000/1001 rates.
 * Refuse ambiguous label rates (including rounded decimal NTSC rates) rather
 * than guess. Raw frame-count metadata can use other exact rational rates.
 */
function nominalRate(rate: SourceClockRate): bigint | null {
  const numerator = BigInt(rate.numerator);
  const denominator = BigInt(rate.denominator);
  if (numerator % denominator === 0n) return numerator / denominator;
  const scaled = numerator * 1001n;
  const base = denominator * 1000n;
  return scaled % base === 0n ? scaled / base : null;
}

/**
 * Convert a supplied SMPTE label and independently known exact timecode rate
 * to a source clock. The label alone does not establish that a file has a
 * verified source clock. Non-tenth-minute skipped DF labels are invalid.
 */
export function sourceClockFromLabel(label: string, rate: SourceClockRate): SourceClock | null {
  if (typeof label !== 'string' || !validRate(rate)) return null;
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)([:;])(\d{2,})$/.exec(label);
  if (!match || match[0] !== label) return null;
  const [, hh, mm, ss, separator, ff] = match;
  const hours = Number(hh);
  const minutes = Number(mm);
  const seconds = Number(ss);
  const frames = Number(ff);
  const nominal = nominalRate(rate);
  if (nominal === null || !nonNegativeInteger(hours) || !nonNegativeInteger(frames)
      || BigInt(frames) >= nominal) return null;

  const dropFrame = separator === ';';
  const skipped = dropFrame ? dropCount(rate) : 0;
  if (dropFrame && (skipped === 0 || (minutes % 10 !== 0 && seconds === 0 && frames < skipped))) {
    return null;
  }
  const totalMinutes = BigInt(hours) * 60n + BigInt(minutes);
  const count = (totalMinutes * 60n + BigInt(seconds)) * nominal + BigInt(frames)
    - BigInt(skipped) * (totalMinutes - totalMinutes / 10n);
  if (count < 0n || count > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return sourceClockFromFrameCount(Number(count), rate, dropFrame);
}

function validClock(clock: SourceClock): boolean {
  return !!clock && nonNegativeInteger(clock.frameCount) && validRate(clock.rate)
    && typeof clock.dropFrame === 'boolean' && (!clock.dropFrame || dropCount(clock.rate) > 0);
}

/** Seconds from the source's clock origin using the exact fractional rate. */
export function sourceClockSeconds(clock: SourceClock): number | null {
  if (!validClock(clock)) return null;
  return Number(BigInt(clock.frameCount) * BigInt(clock.rate.denominator)) / clock.rate.numerator;
}

export interface SourceClockAlignment {
  referenceClock: SourceClock;
  targetClock: SourceClock;
  referenceStartFrame: number;
  /** Both trim offsets and the timeline position use project frames. */
  referenceInPoint: number;
  targetInPoint: number;
  /** Positive, effective constant reference clip speed (1 = normal). */
  referenceSpeed: number;
  projectFps: number;
}

/**
 * The project stores fps and speed as numbers. Use their serialized decimal
 * values without guessing a different rational rate (e.g. 29.97 is NOT
 * silently promoted to 30000/1001). Intermediate ratios avoid half-frame ties
 * slipping across the rounding boundary through floating-point arithmetic.
 */
function decimalRatio(value: number): [bigint, bigint] {
  const [mantissa, exponent = '0'] = value.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const scale = fraction.length - Number(exponent);
  return scale >= 0 ? [digits, 10n ** BigInt(scale)] : [digits * 10n ** BigInt(-scale), 1n];
}

/**
 * Raw target start that aligns its first visible source instant with the
 * reference. This can be negative: the later placement planner, not this
 * function, must shift the whole linked group and validate overlaps/locks.
 * Returns null for invalid metadata or an unrepresentable timeline position.
 */
export function sourceClockAlignedStart({
  referenceClock, targetClock, referenceStartFrame, referenceInPoint,
  targetInPoint, referenceSpeed, projectFps,
}: SourceClockAlignment): number | null {
  if (!validClock(referenceClock) || !validClock(targetClock)
      || !nonNegativeInteger(referenceStartFrame) || !nonNegativeInteger(referenceInPoint)
      || !nonNegativeInteger(targetInPoint) || !Number.isFinite(referenceSpeed)
      || referenceSpeed < 0.0001 || !Number.isFinite(projectFps) || projectFps <= 0) return null;

  // Keep (targetClock - referenceClock) * projectFps plus project-frame
  // trims, divided by referenceSpeed, as one rational until final rounding.
  const refNum = BigInt(referenceClock.frameCount) * BigInt(referenceClock.rate.denominator);
  const refDen = BigInt(referenceClock.rate.numerator);
  const targetNum = BigInt(targetClock.frameCount) * BigInt(targetClock.rate.denominator);
  const targetDen = BigInt(targetClock.rate.numerator);
  const [fpsNum, fpsDen] = decimalRatio(projectFps);
  const [speedNum, speedDen] = decimalRatio(referenceSpeed);
  const lagDen = targetDen * refDen * fpsDen;
  const lagNum = (targetNum * refDen - refNum * targetDen) * fpsNum
    + BigInt(targetInPoint - referenceInPoint) * lagDen;
  const rawDen = lagDen * speedNum;
  const rawNum = BigInt(referenceStartFrame) * rawDen + lagNum * speedDen;

  // One rounding, with signed half-frame ties away from zero (as in Swift).
  const magnitude = rawNum < 0n ? -rawNum : rawNum;
  const rounded = (2n * magnitude + rawDen) / (2n * rawDen);
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(rawNum < 0n ? -rounded : rounded);
}
