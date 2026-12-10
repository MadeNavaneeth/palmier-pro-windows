/**
 * Nested title style patch (upstream PR #330) at the agent-tool boundary.
 *
 * Upstream replaced its flat text-style fields with one nested `style`
 * partial patch shared by add_texts, update_text and add_captions
 * (ToolExecutor+Texts.swift `parseTextStylePatch` / `applyTextStylePatch`,
 * ToolDefinitions.swift `textStyleProperties`). Windows keeps its flat
 * stored fields and flat tool fields untouched; this module converts the
 * nested patch onto those flat fields only, in the executor, so stored
 * project shape never changes because a caller used the nested spelling.
 *
 * Merge rule (mirrors upstream `applyTextStylePatch`): the patch is
 * partial - omitted properties keep the current value on update, or the
 * default on add. It never replaces the whole style. When a caller sends
 * both a flat field and its nested counterpart, the nested value wins
 * field by field (the flat fields keep working identically on their own).
 *
 * Supported fields are exactly the upstream fields Windows stores. Ranges
 * follow the Windows flat contract (pixels at project resolution) where
 * one exists; upstream-only fields with no Windows stored field
 * (widthScale, heightScale, italic, underline, strikethrough, overline,
 * background.center, background.cornerRadius, background.outline) are
 * absent from the strict schema and rejected as unknown keys rather than
 * silently dropped.
 */

import { z } from 'zod';

/** #RGB, #RRGGBB or #RRGGBBAA (upstream `parseColorHex` forms, Windows requires the leading #). */
const nestedHexColorSchema = z
  .string()
  .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, 'must be #RGB, #RRGGBB or #RRGGBBAA');

const nestedPairSchema = (min: number, max: number, label: string) =>
  z
    .object({
      x: z.number().finite().min(min).max(max).optional().describe(label + ' x.'),
      y: z.number().finite().min(min).max(max).optional().describe(label + ' y.'),
    })
    .strict();

export const titleStylePatchSchema = z
  .object({
    fontName: z.string().trim().min(1).optional()
      .describe('Font family name (upstream fontName). Maps to fontFamily.'),
    fontSize: z.number().finite().min(8).max(400).optional()
      .describe('Font size in pixels, same range as the flat fontSize field.'),
    bold: z.boolean().optional().describe('Bold text.'),
    tracking: z.number().finite().min(-20).max(100).optional()
      .describe('Letter tracking in canvas points at the 1080p reference height. 0 clears.'),
    lineSpacing: z.number().int().min(0).max(200).optional()
      .describe('Extra space between wrapped lines, in pixels. Same range as flat lineSpacing.'),
    fontCase: z.enum(['mixed', 'uppercase', 'lowercase']).optional()
      .describe('Display casing (upstream values). mixed maps to original, uppercase to upper, lowercase to lower.'),
    alignment: z.enum(['left', 'center', 'right']).optional()
      .describe('Horizontal alignment. Maps to the flat align field, anchor rules included.'),
    color: nestedHexColorSchema.optional()
      .describe('Text color as #RGB, #RRGGBB or #RRGGBBAA. Three-digit expands; stored lowercase.'),
    blur: z.number().int().min(0).max(64).optional()
      .describe('Gaussian blur on the text layer, in pixels (upstream blur). Same range as flat blurRadius. 0 clears.'),
    outline: z
      .object({
        enabled: z.boolean().optional().describe('Outline on/off. false removes the stroke width.'),
        color: nestedHexColorSchema.optional().describe('Outline color as #RGB, #RRGGBB or #RRGGBBAA.'),
        width: z.number().int().min(0).max(40).optional().describe('Stroke width in whole pixels. 0 removes the outline.'),
      })
      .strict()
      .optional()
      .describe('Text outline (Windows stroke). Omitted subfields keep current values.'),
    shadow: z
      .object({
        enabled: z.boolean().optional().describe('Drop shadow on/off. false clears (subfields survive).'),
        color: nestedHexColorSchema.optional()
          .describe('Shadow color as #RGB, #RRGGBB or #RRGGBBAA. Six-digit (or expanded three-digit) preserves the current opacity.'),
        opacity: z.number().finite().min(0).max(1).optional()
          .describe('Shadow opacity 0-1; applied after color, so it wins over a color alpha.'),
        offset: nestedPairSchema(-200, 200, 'Shadow offset in canvas points at the 1080p reference height.')
          .optional()
          .describe('Shadow offset as {x, y} in canvas points at the 1080p reference height. Each axis optional.'),
        blur: z.number().finite().min(0).max(100).optional()
          .describe('Shadow blur radius in canvas points at the 1080p reference height.'),
      })
      .strict()
      .optional()
      .describe('Drop shadow patch. Maps subfield by subfield onto the flat shadow fields.'),
    background: z
      .object({
        enabled: z.boolean().optional()
          .describe('Background box on/off. false removes the box color; true stamps the default black 60% box when none exists.'),
        color: nestedHexColorSchema.optional()
          .describe('Background box color as #RGB, #RRGGBB or #RRGGBBAA. Six-digit (or expanded three-digit) preserves the current box opacity.'),
        opacity: z.number().finite().min(0).max(1).optional()
          .describe('Background box opacity 0-1; applied after color, so it wins over a color alpha.'),
        padding: nestedPairSchema(0, 128, 'Background padding in pixels.')
          .optional()
          .describe('Background padding as {x, y}. Windows stores one symmetric padding, so x and y must match when both are set.'),
      })
      .strict()
      .refine(
        (bg) => bg.padding?.x === undefined || bg.padding?.y === undefined || bg.padding.x === bg.padding.y,
        { message: 'background.padding x and y must be equal: Windows background padding is a single symmetric value.' },
      )
      .optional()
      .describe('Background box patch. Maps onto backgroundColor/backgroundPadding.'),
  })
  .strict()
  .describe(
    'Partial nested style patch (upstream #330). Omitted properties keep '
    + 'existing values (updates) or defaults (new titles). Nested values win '
    + 'over any flat field for the same property. Unsupported upstream fields '
    + '(widthScale, heightScale, italic, underline, strikethrough, overline, '
    + 'background.center/cornerRadius/outline) are rejected.',
  );

export type TitleStylePatch = z.infer<typeof titleStylePatchSchema>;

/** The flat title fields the nested patch maps onto (tool-boundary shape). */
export interface TitleStyleFlatFields {
  fontSize?: number;
  color?: string;
  bold?: boolean;
  fontFamily?: string;
  align?: 'left' | 'center' | 'right';
  backgroundPadding?: number;
  lineSpacing?: number;
  fontCase?: 'original' | 'upper' | 'lower';
  tracking?: number;
  shadowEnabled?: boolean;
  shadowColor?: string;
  shadowOpacity?: number;
  shadowOffsetX?: number;
  shadowOffsetY?: number;
  shadowBlur?: number;
  blurRadius?: number;
}

/** True when the patch carries at least one leaf value (upstream `hasAnyField`). */
export function hasTitleStylePatchFields(patch: TitleStylePatch | undefined): boolean {
  if (!patch) return false;
  const hasPair = (pair?: { x?: number; y?: number }) => pair?.x !== undefined || pair?.y !== undefined;
  return patch.fontName !== undefined
    || patch.fontSize !== undefined
    || patch.bold !== undefined
    || patch.tracking !== undefined
    || patch.lineSpacing !== undefined
    || patch.fontCase !== undefined
    || patch.alignment !== undefined
    || patch.color !== undefined
    || patch.blur !== undefined
    || patch.outline?.enabled !== undefined || patch.outline?.color !== undefined || patch.outline?.width !== undefined
    || patch.shadow?.enabled !== undefined || patch.shadow?.color !== undefined || patch.shadow?.opacity !== undefined
    || hasPair(patch.shadow?.offset) || patch.shadow?.blur !== undefined
    || patch.background?.enabled !== undefined || patch.background?.color !== undefined || patch.background?.opacity !== undefined
    || hasPair(patch.background?.padding);
}

/**
 * Normalize a validated nested hex color: expand #RGB, lowercase the rest.
 * Six- and eight-digit forms keep their digits (alpha handling is the
 * caller's, mirroring upstream `ParsedTextColorPatch.includesOpacity`).
 */
export function normalizeTitleStyleHexColor(color: string): string {
  const digits = color.trim().replace(/^#/, '').toLowerCase();
  if (digits.length === 3) {
    return '#' + [...digits].map((d) => d + d).join('');
  }
  return '#' + digits;
}

function mapFontCase(value: TitleStylePatch['fontCase']): TitleStyleFlatFields['fontCase'] {
  if (value === 'mixed') return 'original';
  if (value === 'uppercase') return 'upper';
  if (value === 'lowercase') return 'lower';
  return undefined;
}

/**
 * Merge a nested patch over the flat fields, field by field. With no
 * patch the flat object is returned unchanged (identical behaviour for
 * existing flat-only callers); with a patch its values win. Background
 * enabled/color/opacity and outline stay in the returned `style` for the
 * executor to apply against the clip draft, because their alpha/presence
 * rules depend on the stored values.
 */
export function mergeTitleStylePatch(
  flat: TitleStyleFlatFields,
  style: TitleStylePatch | undefined,
): TitleStyleFlatFields {
  if (!style) return flat;
  const padding = style.background?.padding;
  return {
    fontSize: style.fontSize ?? flat.fontSize,
    color: style.color !== undefined ? normalizeTitleStyleHexColor(style.color) : flat.color,
    bold: style.bold ?? flat.bold,
    fontFamily: style.fontName ?? flat.fontFamily,
    align: style.alignment ?? flat.align,
    backgroundPadding: padding?.x ?? padding?.y ?? flat.backgroundPadding,
    lineSpacing: style.lineSpacing ?? flat.lineSpacing,
    fontCase: mapFontCase(style.fontCase) ?? flat.fontCase,
    tracking: style.tracking ?? flat.tracking,
    shadowEnabled: style.shadow?.enabled ?? flat.shadowEnabled,
    shadowColor: style.shadow?.color !== undefined
      ? normalizeTitleStyleHexColor(style.shadow.color)
      : flat.shadowColor,
    shadowOpacity: style.shadow?.opacity ?? flat.shadowOpacity,
    shadowOffsetX: style.shadow?.offset?.x ?? flat.shadowOffsetX,
    shadowOffsetY: style.shadow?.offset?.y ?? flat.shadowOffsetY,
    shadowBlur: style.shadow?.blur ?? flat.shadowBlur,
    blurRadius: style.blur ?? flat.blurRadius,
  };
}

/** Mutable background-box fields, as written by the nested patch. */
export interface TitleStyleBackgroundFields {
  titleBackgroundColor?: string;
}

/** Upstream Background default color: black at 60% opacity. */
const TITLE_BACKGROUND_DEFAULT_COLOR = '#00000099';

function backgroundAlphaOf(color: string | undefined): string {
  return color !== undefined && /^#[0-9a-fA-F]{8}$/.test(color) ? color.slice(7).toLowerCase() : '99';
}

/**
 * Apply the nested background patch to a clip draft. Upstream keeps
 * `enabled` separate from the stored color; Windows has no such flag - a
 * stored backgroundColor IS the box - so this converts at the boundary:
 * enabled false clears the box (color/opacity in the same patch are
 * ignored, the win is total), enabled true stamps the upstream default
 * box when none exists, a six-digit color preserves the current alpha
 * (default 99), an eight-digit color replaces it, and a separate opacity
 * wins over either. Opacity alone materializes the default black at that
 * opacity, because in the Windows flat contract a stored box color is
 * what makes the box visible at all.
 */
export function applyTitleStyleBackgroundPatch(
  draft: TitleStyleBackgroundFields,
  background: NonNullable<TitleStylePatch['background']>,
): void {
  if (background.enabled === false) {
    delete draft.titleBackgroundColor;
    return;
  }
  if (background.color !== undefined) {
    const hex = normalizeTitleStyleHexColor(background.color);
    draft.titleBackgroundColor = hex.length === 9
      ? hex
      : hex + backgroundAlphaOf(draft.titleBackgroundColor);
  } else if (background.enabled === true && draft.titleBackgroundColor === undefined) {
    draft.titleBackgroundColor = TITLE_BACKGROUND_DEFAULT_COLOR;
  }
  if (background.opacity !== undefined) {
    const alpha = Math.round(background.opacity * 255).toString(16).padStart(2, '0');
    const base = draft.titleBackgroundColor !== undefined && /^#[0-9a-fA-F]{8}$/.test(draft.titleBackgroundColor)
      ? draft.titleBackgroundColor.slice(0, 7).toLowerCase()
      : '#000000';
    draft.titleBackgroundColor = base + alpha;
  }
}

/** Mutable outline (stroke) fields, as written by the nested patch. */
export interface TitleStyleOutlineFields {
  titleStrokeWidth?: number;
  titleStrokeColor?: string;
}

/** Upstream Outline defaults: black, width 4 (preserved on enable). */
const TITLE_OUTLINE_DEFAULT_COLOR = '#000000';
const TITLE_OUTLINE_DEFAULT_WIDTH = 4;

/**
 * Apply the nested outline patch to a clip draft. Windows renders a
 * stroke only when width > 0 and a color is stored, so enabled is
 * converted onto width presence: false removes the width (the color is
 * kept, exactly as disabling a shadow keeps its subfields), true stamps
 * the upstream defaults (width 4, black) for whichever part is missing,
 * and width 0 removes the outline. A positive width with no color stamps
 * the upstream default black, as upstream's default border color would.
 */
export function applyTitleStyleOutlinePatch(
  draft: TitleStyleOutlineFields,
  outline: NonNullable<TitleStylePatch['outline']>,
): void {
  if (outline.enabled === false) {
    delete draft.titleStrokeWidth;
    return;
  }
  if (outline.color !== undefined) {
    draft.titleStrokeColor = normalizeTitleStyleHexColor(outline.color);
  }
  // Enable defaults first (only for parts the patch does not set), so an
  // explicit width - including 0, which removes the outline - always wins
  // over the enabled default instead of being restored to 4 afterwards.
  if (outline.enabled === true) {
    if (outline.width === undefined && draft.titleStrokeWidth === undefined) {
      draft.titleStrokeWidth = TITLE_OUTLINE_DEFAULT_WIDTH;
    }
    if (draft.titleStrokeColor === undefined) draft.titleStrokeColor = TITLE_OUTLINE_DEFAULT_COLOR;
  }
  if (outline.width !== undefined) {
    if (outline.width === 0) delete draft.titleStrokeWidth;
    else draft.titleStrokeWidth = outline.width;
  }
  if (outline.width !== undefined && outline.width > 0 && draft.titleStrokeColor === undefined) {
    draft.titleStrokeColor = TITLE_OUTLINE_DEFAULT_COLOR;
  }
}
