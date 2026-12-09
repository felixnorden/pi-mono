/**
 * Cell-grid SVG for a Rex terminal capture.
 *
 * A Rex capture is one styled `<div>` per row segment inside a
 * `white-space: pre` wrapper, so the screen is recoverable as a grid of styled
 * cells. Rendering that grid as SVG gives two things an HTML card cannot:
 *
 * - box-drawing glyphs become exact geometry, so vertical rails join across
 *   rows with no anti-aliased seam;
 * - every column sits on a fixed pitch, so text and frames cannot drift.
 *
 * Text stays text: each run of cells with one style is a `<text>` element whose
 * `textLength` pins it to its cell span. Chrome rasterizes the SVG, so Nerd
 * Font fallback still works.
 */
import { at } from "../../packages/tracker/src/core/at.ts";

export interface CaptureStyle {
  readonly fg: string;
  readonly bg: string | null;
  readonly bold: boolean;
  readonly italic: boolean;
  /** Rex paints reverse video (the block cursor) as `filter: invert(100%)`. */
  readonly inverse: boolean;
}

export interface Cell {
  /** The character the cell shows; empty for the second half of a wide glyph. */
  readonly char: string;
  readonly style: CaptureStyle;
  /** Columns the glyph covers: 2 for a wide glyph, 1 otherwise. */
  readonly span: number;
}

export type Screen = readonly (readonly Cell[])[];

export interface CardOptions {
  readonly cols: number;
  /** 1-based inclusive column range. Default: every column. */
  readonly columns?: { readonly from: number; readonly to: number };
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly lineHeight?: number;
  readonly padding?: number;
  readonly radius?: number;
  readonly background: string;
  readonly foreground: string;
  readonly border: string;
}

const DEFAULTS = {
  fontFamily: "DankMono Nerd Font",
  fontSize: 14,
  lineHeight: 1.25,
  padding: 18,
  radius: 10,
} as const;

// ---------------------------------------------------------------------------
// Capture parsing
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

/** Split a capture into screen rows, dropping the wrapper `<div>`. */
export function captureRows(capture: string): string[] {
  const body = capture.replace(/^\s*<div[^>]*>/, "").replace(/<\/div>\s*$/, "");
  return body.split("\n");
}

export function sliceRows(rows: readonly string[], range?: { from: number; to: number }): string[] {
  if (range === undefined) return [...rows];
  const from = Math.max(1, range.from);
  const to = Math.min(rows.length, range.to);
  if (to < from) {
    throw new Error(`empty row range ${range.from}:${range.to} over ${rows.length} rows`);
  }
  return rows.slice(from - 1, to);
}

function rgbToHex(value: string): string {
  const numbers = value.match(/\d+/g)?.map(Number) ?? [];
  const [r, g, b] = numbers;
  if (r === undefined || g === undefined || b === undefined) return value;
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

function parseStyle(declarations: string, base: CaptureStyle): CaptureStyle {
  let fg = base.fg;
  let bg = base.bg;
  let bold = base.bold;
  let italic = base.italic;
  let inverse = false;
  for (const declaration of declarations.split(";")) {
    const [rawName, ...rest] = declaration.split(":");
    const name = rawName?.trim();
    const value = rest.join(":").trim();
    if (name === undefined || value.length === 0) continue;
    if (name === "color" && value.startsWith("rgb")) fg = rgbToHex(value);
    else if (name === "background-color" && value.startsWith("rgb")) bg = rgbToHex(value);
    else if (name === "font-weight" && value === "bold") bold = true;
    else if (name === "font-style" && value === "italic") italic = true;
    else if (name === "filter" && value.includes("invert(100%)")) inverse = true;
  }
  return { fg, bg, bold, italic, inverse };
}

/** One row of HTML into styled runs, in reading order. */
function parseSegments(line: string, base: CaptureStyle): { text: string; style: CaptureStyle }[] {
  const segments: { text: string; style: CaptureStyle }[] = [];
  const pattern = /<div style="([^"]*)">([\s\S]*?)<\/div>/g;
  let cursor = 0;
  for (const match of line.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      segments.push({ text: decodeEntities(line.slice(cursor, index)), style: base });
    }
    segments.push({
      text: decodeEntities(match[2] ?? ""),
      style: parseStyle(match[1] ?? "", base),
    });
    cursor = index + match[0].length;
  }
  if (cursor < line.length)
    segments.push({ text: decodeEntities(line.slice(cursor)), style: base });
  return segments;
}

/** Combining marks and variation selectors add to the previous cell. */
function isZeroWidth(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0xfe0e ||
    code === 0xfe0f
  );
}

const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
];

function cellSpan(char: string): number {
  if (isZeroWidth(char)) return 0;
  const code = char.codePointAt(0) ?? 0;
  return WIDE_RANGES.some(([from, to]) => code >= from && code <= to) ? 2 : 1;
}

/** Parse a capture into a screen grid, padded to `cols` columns. */
export function parseScreen(
  rows: readonly string[],
  cols: number,
  foreground: string,
  columns?: { readonly from: number; readonly to: number },
): Screen {
  const base: CaptureStyle = {
    fg: foreground,
    bg: null,
    bold: false,
    italic: false,
    inverse: false,
  };
  return rows.map((line, rowIndex) => {
    const cells: Cell[] = [];
    for (const segment of parseSegments(line, base)) {
      for (const char of segment.text) {
        if (isZeroWidth(char) && cells.length > 0) {
          const previous = at(cells, cells.length - 1);
          cells[cells.length - 1] = { ...previous, char: previous.char + char };
          continue;
        }
        const span = cellSpan(char);
        if (span === 0) continue;
        cells.push({ char, style: segment.style, span });
        if (span === 2) cells.push({ char: "", style: segment.style, span: 1 });
      }
    }
    if (cells.length > cols) {
      throw new Error(
        `row ${rowIndex + 1} is ${cells.length} columns wide, expected at most ${cols}`,
      );
    }
    while (cells.length < cols) cells.push({ char: " ", style: base, span: 1 });
    if (columns === undefined) return cells;
    return cells.slice(columns.from - 1, columns.to);
  });
}

// ---------------------------------------------------------------------------
// Box-drawing geometry
// ---------------------------------------------------------------------------

type Point = readonly [number, number];
/** Two points draw a line; three points draw a quadratic. */
type Stroke = readonly Point[];

/**
 * Box glyphs as strokes in unit cell space. Every stroke starts and ends on a
 * cell edge or the cell centre, so neighbours join with no seam. The set covers
 * the rounded house frame (`╭ ╮ ╰ ╯ ─ │`), the square corners and junctions a
 * row list draws (`┌ ┐ └ ┘ ├ ┤ ┬ ┴ ┼`), and the partial rails (`╵ ╶ ╷ ╴`).
 */
const BOX_STROKES: Record<string, readonly Stroke[]> = {
  "\u2500": [
    [
      [0, 0.5],
      [1, 0.5],
    ],
  ], // ─
  "\u2502": [
    [
      [0.5, 0],
      [0.5, 1],
    ],
  ], // │
  "\u256d": [
    [
      [1, 0.5],
      [0.75, 0.5],
    ],
    [
      [0.75, 0.5],
      [0.5, 0.5],
      [0.5, 0.75],
    ],
    [
      [0.5, 0.75],
      [0.5, 1],
    ],
  ], // ╭ arms right and down
  "\u256e": [
    [
      [0, 0.5],
      [0.25, 0.5],
    ],
    [
      [0.25, 0.5],
      [0.5, 0.5],
      [0.5, 0.75],
    ],
    [
      [0.5, 0.75],
      [0.5, 1],
    ],
  ], // ╮ arms left and down
  "\u2570": [
    [
      [1, 0.5],
      [0.75, 0.5],
    ],
    [
      [0.75, 0.5],
      [0.5, 0.5],
      [0.5, 0.25],
    ],
    [
      [0.5, 0.25],
      [0.5, 0],
    ],
  ], // ╰ arms right and up
  "\u256f": [
    [
      [0, 0.5],
      [0.25, 0.5],
    ],
    [
      [0.25, 0.5],
      [0.5, 0.5],
      [0.5, 0.25],
    ],
    [
      [0.5, 0.25],
      [0.5, 0],
    ],
  ], // ╯ arms left and up
  "\u2514": [
    [
      [1, 0.5],
      [0.5, 0.5],
    ],
    [
      [0.5, 0.5],
      [0.5, 0],
    ],
  ], // └ arms right and up
  "\u2518": [
    [
      [0, 0.5],
      [0.5, 0.5],
    ],
    [
      [0.5, 0.5],
      [0.5, 0],
    ],
  ], // ┘ arms left and up
  "\u250c": [
    [
      [1, 0.5],
      [0.5, 0.5],
    ],
    [
      [0.5, 0.5],
      [0.5, 1],
    ],
  ], // ┌ arms right and down
  "\u2510": [
    [
      [0, 0.5],
      [0.5, 0.5],
    ],
    [
      [0.5, 0.5],
      [0.5, 1],
    ],
  ], // ┐ arms left and down
  "\u251c": [
    [
      [0.5, 0],
      [0.5, 1],
    ],
    [
      [0.5, 0.5],
      [1, 0.5],
    ],
  ], // ├
  "\u2524": [
    [
      [0.5, 0],
      [0.5, 1],
    ],
    [
      [0, 0.5],
      [0.5, 0.5],
    ],
  ], // ┤
  "\u252c": [
    [
      [0, 0.5],
      [1, 0.5],
    ],
    [
      [0.5, 0.5],
      [0.5, 1],
    ],
  ], // ┬
  "\u2534": [
    [
      [0, 0.5],
      [1, 0.5],
    ],
    [
      [0.5, 0],
      [0.5, 0.5],
    ],
  ], // ┴
  "\u253c": [
    [
      [0, 0.5],
      [1, 0.5],
    ],
    [
      [0.5, 0],
      [0.5, 1],
    ],
  ], // ┼
  "\u2575": [
    [
      [0.5, 0],
      [0.5, 0.5],
    ],
  ], // ╵
  "\u2576": [
    [
      [0, 0.5],
      [0.5, 0.5],
    ],
  ], // ╶
  "\u2577": [
    [
      [0.5, 0.5],
      [0.5, 1],
    ],
  ], // ╷
  "\u2574": [
    [
      [0.5, 0.5],
      [1, 0.5],
    ],
  ], // ╴
};

const isBoxGlyph = (char: string): boolean => Object.hasOwn(BOX_STROKES, char);

/** SVG path for one box glyph inside its cell. */
export function glyphPath(
  glyph: string,
  x: number,
  y: number,
  width: number,
  height: number,
): string | undefined {
  const definition = BOX_STROKES[glyph];
  if (definition === undefined) return undefined;
  const at = (point: Point | undefined): string =>
    point === undefined
      ? ""
      : `${(x + point[0] * width).toFixed(2)} ${(y + point[1] * height).toFixed(2)}`;
  return definition
    .map(([from, second, third]) =>
      third === undefined
        ? `M ${at(from)} L ${at(second)}`
        : `M ${at(from)} Q ${at(second)} ${at(third)}`,
    )
    .join(" ");
}

// ---------------------------------------------------------------------------
// SVG output
// ---------------------------------------------------------------------------

const escapeXml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface CardGeometry {
  readonly width: number;
  readonly height: number;
  readonly svg: string;
}

/** Build the card SVG for a parsed screen. */
export function buildCard(screen: Screen, options: CardOptions): CardGeometry {
  const fontFamily = options.fontFamily ?? DEFAULTS.fontFamily;
  const fontSize = options.fontSize ?? DEFAULTS.fontSize;
  const lineHeight = options.lineHeight ?? DEFAULTS.lineHeight;
  const padding = options.padding ?? DEFAULTS.padding;
  const radius = options.radius ?? DEFAULTS.radius;
  // Advance width of the capture font at 1px. Measured, not guessed: Chrome
  // lays out the whole card on this pitch, so a font that advances differently
  // would shift every column.
  const cellWidth = Math.round(fontSize * 0.5501 * 1000) / 1000;
  const cellHeight = Math.round(fontSize * lineHeight * 100) / 100;
  const rows = screen.length;
  const width = Math.round(padding * 2 + options.cols * cellWidth);
  const height = Math.round(padding * 2 + rows * cellHeight);
  const strokeWidth = Math.max(1, Math.round(cellWidth * 0.09));
  const baseline = cellHeight / 2 + fontSize * 0.35;
  const originX = padding;
  const originY = padding;
  const cellX = (column: number): number => originX + column * cellWidth;
  const cellY = (row: number): number => originY + row * cellHeight;

  const backgrounds: string[] = [];
  for (const [rowIndex, row] of screen.entries()) {
    let runStart = -1;
    let runColor: string | null = null;
    const flush = (end: number) => {
      if (runStart < 0 || runColor === null) return;
      backgrounds.push(
        `<rect x="${cellX(runStart).toFixed(2)}" y="${cellY(rowIndex).toFixed(2)}" ` +
          `width="${((end - runStart) * cellWidth).toFixed(2)}" height="${cellHeight.toFixed(2)}" ` +
          `fill="${runColor}"/>`,
      );
    };
    for (const [index, cell] of row.entries()) {
      const color = cell.style.bg ?? (cell.style.inverse ? cell.style.fg : null);
      if (color !== runColor) {
        flush(index);
        runStart = index;
        runColor = color;
      }
    }
    flush(row.length);
  }

  const strokes: string[] = [];
  const texts: string[] = [];
  for (const [rowIndex, row] of screen.entries()) {
    const y = cellY(rowIndex);
    let index = 0;
    while (index < row.length) {
      const cell = at(row, index);
      if (cell.char === "") {
        index += 1;
        continue;
      }
      if (cell.span === 1 && isBoxGlyph(cell.char)) {
        const path = glyphPath(cell.char, cellX(index), y, cellWidth, cellHeight);
        if (path !== undefined) {
          strokes.push(
            `<path d="${path}" fill="none" stroke="${cell.style.fg}" ` +
              `stroke-width="${strokeWidth}" stroke-linecap="butt"/>`,
          );
          index += 1;
          continue;
        }
      }
      if (cell.span === 2) {
        texts.push(
          textElement(cell.char, cellX(index), y + baseline, 2 * cellWidth, cell.style, options),
        );
        index += 2;
        continue;
      }
      const start = index;
      let text = "";
      while (index < row.length) {
        const next = at(row, index);
        if (
          next.style !== cell.style ||
          next.span !== 1 ||
          next.char === "" ||
          isBoxGlyph(next.char)
        ) {
          break;
        }
        text += next.char;
        index += 1;
      }
      if (text.length === 0) {
        index = start + 1;
        continue;
      }
      texts.push(
        textElement(
          text,
          cellX(start),
          y + baseline,
          (index - start) * cellWidth,
          cell.style,
          options,
        ),
      );
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<defs><clipPath id="card"><rect x="0" y="0" width="${width}" height="${height}" rx="${radius}"/></clipPath></defs>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="${radius}" fill="${options.background}" stroke="${options.border}"/>
<g clip-path="url(#card)" shape-rendering="crispEdges">${backgrounds.join("")}</g>
<g clip-path="url(#card)" shape-rendering="geometricPrecision">${strokes.join("")}</g>
<g clip-path="url(#card)" style="font-family:'${fontFamily}';font-size:${fontSize}px" shape-rendering="geometricPrecision">${texts.join("")}</g>
</svg>`;

  return { width, height, svg };
}

function textElement(
  text: string,
  x: number,
  y: number,
  length: number,
  style: CaptureStyle,
  options: CardOptions,
): string {
  const fill = style.inverse ? (style.bg ?? options.background) : style.fg;
  const parts = [
    `x="${x.toFixed(2)}"`,
    `y="${y.toFixed(2)}"`,
    `fill="${fill}"`,
    `textLength="${length.toFixed(2)}"`,
    `lengthAdjust="spacingAndGlyphs"`,
    style.bold ? `font-weight="700"` : "",
    style.italic ? `font-style="italic"` : "",
  ];
  return `<text xml:space="preserve" ${parts.filter((part) => part.length > 0).join(" ")}>${escapeXml(text)}</text>`;
}

/** Capture HTML to a card: parse, slice, and build the SVG. */
export function captureToCard(
  capture: string,
  options: CardOptions & { readonly rows?: { from: number; to: number } },
): CardGeometry {
  const rows = sliceRows(captureRows(capture), options.rows);
  const screen = parseScreen(rows, options.cols, options.foreground, options.columns);
  const cols =
    options.columns === undefined ? options.cols : options.columns.to - options.columns.from + 1;
  return buildCard(screen, { ...options, cols });
}

/** An HTML page that shows the card at a fixed size, for Chrome screenshots. */
export function cardPage(geometry: CardGeometry, margin: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent}
body{display:inline-block;padding:${margin}px}
</style></head><body>${geometry.svg}</body></html>`;
}
