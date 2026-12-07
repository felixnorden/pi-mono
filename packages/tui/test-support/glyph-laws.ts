/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record -- imports no Effect module, so the Effect-native form is unavailable */
/**
 * The ascii glyph laws as data, so the slice-7 test and the slice-11 final
 * cross-check assert the same rules instead of duplicating them.
 *
 * They live outside `src/` because the package ships `src` wholesale.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { ASCII_BAR_CELLS, ASCII_GLYPHS } from "../src/icons.ts";

export interface GlyphEntry {
  readonly slot: string;
  readonly value: string;
}

/** Every ascii glyph slot plus the two bar cells. */
export const asciiGlyphEntries = (): readonly GlyphEntry[] => [
  ...Object.entries(ASCII_GLYPHS).map(([slot, value]) => ({ slot, value })),
  { slot: "barFilled", value: ASCII_BAR_CELLS.filled },
  { slot: "barEmpty", value: ASCII_BAR_CELLS.empty },
];

/** No two slots may share a value; a report names both offenders. */
export function glyphCollisions(): readonly string[] {
  const violations: string[] = [];
  const seen = new Map<string, string>();
  for (const { slot, value } of asciiGlyphEntries()) {
    const previous = seen.get(value);
    if (previous !== undefined) {
      violations.push(`ascii glyph collision: ${previous}="${value}" and ${slot}="${value}"`);
    } else {
      seen.set(value, slot);
    }
  }
  return violations;
}

/** Every value must be exactly one terminal column and one code point. */
export function glyphWidthViolations(): readonly string[] {
  const violations: string[] = [];
  for (const { slot, value } of asciiGlyphEntries()) {
    if (visibleWidth(value) !== 1) violations.push(`${slot}: "${value}" is not one column`);
    if (Array.from(value).length !== 1)
      violations.push(`${slot}: "${value}" is not one code point`);
  }
  return violations;
}

/** No value may be a letter stand-in, except the three vim labels. */
const VIM_SLOTS = new Set(["vimNormal", "vimVisual", "vimInsert"]);

export function glyphLetterViolations(): readonly string[] {
  return asciiGlyphEntries()
    .filter(({ slot, value }) => !VIM_SLOTS.has(slot) && /\p{L}/u.test(value))
    .map(({ slot, value }) => `${slot}: "${value}" is a letter stand-in`);
}
