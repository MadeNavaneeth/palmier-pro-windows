import { describe, expect, it } from 'vitest';
import { titleEditStartStyle, titleStyleWrites } from './title-edit';

/** The pixel string startTitleEdit seeds for a start ratio at a project height. */
function seededFontSize(sizeRatio: number, settingsHeight: number): string {
  return String(Math.round(sizeRatio * settingsHeight));
}

describe('titleEditStartStyle', () => {
  it('falls back to the renderer defaults when the style fields are absent', () => {
    expect(titleEditStartStyle({})).toEqual({ sizeRatio: 0.09, color: '#ffffff' });
  });

  it('seeds a footage title from its matte color (upstream #530)', () => {
    expect(titleEditStartStyle({ titleFillMode: 'footage', titleColor: '#00ff00' }).color).toBe('#00ff00');
    expect(titleEditStartStyle({ titleFillMode: 'footage' }).color).toBe('#000000');
    expect(titleEditStartStyle({ titleFillMode: 'inverted' }).color).toBe('#ffffff');
  });

  it('uses the clip fields when they are present', () => {
    expect(titleEditStartStyle({ titleSizeRatio: 0.06, titleColor: '#ffcc00' }))
      .toEqual({ sizeRatio: 0.06, color: '#ffcc00' });
  });
});

describe('titleStyleWrites', () => {
  it('writes nothing for untouched seeded values at 1080p', () => {
    const start = titleEditStartStyle({});
    const writes = titleStyleWrites(start, seededFontSize(start.sizeRatio, 1080), start.color, 1080);
    expect(writes).toEqual({});
  });

  it('does not treat pixel rounding at a small project height as a resize', () => {
    // 320x240 project, no titleSizeRatio: the seed is round(0.09 * 240) = 22,
    // and 22 / 240 differs from 0.09 by more than the plain 0.001 tolerance.
    // Committing text alone must not write an explicit ratio or a resize step.
    const start = titleEditStartStyle({});
    expect(seededFontSize(start.sizeRatio, 240)).toBe('22');
    const writes = titleStyleWrites(start, '22', start.color, 240);
    expect(writes).toEqual({});
  });

  it('still writes a genuine one-pixel resize at a small project height', () => {
    const start = titleEditStartStyle({});
    const writes = titleStyleWrites(start, '23', start.color, 240);
    expect(writes.sizeRatio).toBeCloseTo(23 / 240, 10);
    expect(writes.color).toBeUndefined();
  });

  it('never writes back the seeded color, so a concurrent change survives commit', () => {
    // The editor opened on a white title; a concurrent change to #ff0000 then
    // lands on the clip. The seeded input is still the start color, so the
    // commit writes no color at all instead of restoring white over it.
    const start = titleEditStartStyle({ titleColor: '#ffffff' });
    const writes = titleStyleWrites(start, seededFontSize(start.sizeRatio, 1080), '#ffffff', 1080);
    expect(writes.color).toBeUndefined();
    expect(writes).toEqual({});
  });

  it('writes a size the user actually changed', () => {
    const start = titleEditStartStyle({});
    const writes = titleStyleWrites(start, '108', start.color, 1080);
    expect(writes.sizeRatio).toBeCloseTo(0.1, 10);
  });

  it('writes a color the user actually changed', () => {
    const start = titleEditStartStyle({ titleColor: '#ffffff' });
    const writes = titleStyleWrites(start, seededFontSize(start.sizeRatio, 1080), '#ff0000', 1080);
    expect(writes.color).toBe('#ff0000');
    expect(writes.sizeRatio).toBeUndefined();
  });

  it('ignores sub-tolerance size nudges and invalid inputs', () => {
    const start = titleEditStartStyle({});
    expect(titleStyleWrites(start, '97.5', start.color, 1080)).toEqual({});
    expect(titleStyleWrites(start, '', '', 1080)).toEqual({});
    expect(titleStyleWrites(start, 'abc', 'red', 1080)).toEqual({});
    expect(titleStyleWrites(start, seededFontSize(start.sizeRatio, 1080), '#fff', 1080)).toEqual({});
  });
});
