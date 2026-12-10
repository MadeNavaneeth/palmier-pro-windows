import { DEFAULT_TITLE_STYLE, titleFootageMatteColor } from '../../../shared/editor/title';

/** Effective title style captured when an inline title edit starts. */
export interface TitleEditStartStyle {
  sizeRatio: number;
  color: string;
}

/**
 * The style an inline edit starts from: the clip's own fields, falling
 * back to the same defaults the renderers use for absent fields, so a
 * title whose style fields are unset still seeds concrete values.
 */
export function titleEditStartStyle(clip: {
  titleSizeRatio?: number;
  titleColor?: string;
  titleFillMode?: string;
}): TitleEditStartStyle {
  return {
    sizeRatio: clip.titleSizeRatio ?? DEFAULT_TITLE_STYLE.sizeRatio,
    // Footage titles seed from the matte (upstream #530: text color is
    // the matte, black when none is stored), solid titles from the
    // text color default.
    color: clip.titleFillMode === 'footage'
      ? titleFootageMatteColor(clip)
      : clip.titleColor ?? DEFAULT_TITLE_STYLE.colorHex,
  };
}

export interface TitleStyleWrites {
  sizeRatio?: number;
  color?: string;
}

/**
 * Decide which style fields an inline title commit writes back. Only
 * fields the user actually changed since the edit started are written:
 * comparing against the edit-start snapshot (not the live clip) means a
 * concurrent change that lands while the editor is open is never
 * clobbered by the seeded values, and the seeded size's pixel rounding
 * is never mistaken for a resize. The size tolerance is at least half
 * a pixel at the project height, because the seed is the start ratio
 * rounded to whole pixels -- at small project heights that rounding
 * alone exceeds the plain 0.001 ratio tolerance.
 */
export function titleStyleWrites(
  start: TitleEditStartStyle,
  fontSizeInput: string,
  colorInput: string,
  settingsHeight: number,
): TitleStyleWrites {
  const writes: TitleStyleWrites = {};
  const ratio = parseFloat(fontSizeInput) / settingsHeight;
  const tolerance = Math.max(0.001, 0.5 / settingsHeight);
  if (Number.isFinite(ratio) && ratio > 0 && Math.abs(ratio - start.sizeRatio) > tolerance) {
    writes.sizeRatio = ratio;
  }
  if (/^#[0-9a-fA-F]{6}$/.test(colorInput) && colorInput !== start.color) {
    writes.color = colorInput;
  }
  return writes;
}
