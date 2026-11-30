#!/usr/bin/env bun
/** Dump the SVG for one capture, for debugging the cell renderer. */
import { readFileSync, writeFileSync } from "node:fs";
import { cardPage, captureToCard } from "./cellsvg.ts";
import { DEFAULTS, parseCount, parseRange } from "./render.ts";

const [input, output, colsArg, rowsArg] = Bun.argv.slice(2);
if (input === undefined || output === undefined) {
  console.error("usage: debug-svg.ts CAPTURE OUT [COLS] [A:B]");
  process.exit(2);
}
let cols: number;
let rows: { from: number; to: number } | undefined;
try {
  cols = parseCount(colsArg ?? "96", "cols");
  rows = parseRange(rowsArg);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const geometry = captureToCard(readFileSync(input, "utf8"), {
  cols,
  fontFamily: DEFAULTS.fontFamily,
  fontSize: DEFAULTS.fontSize,
  lineHeight: DEFAULTS.lineHeight,
  background: DEFAULTS.background,
  foreground: DEFAULTS.foreground,
  border: DEFAULTS.border,
  ...(rows === undefined ? {} : { rows }),
});
writeFileSync(output, geometry.svg);
writeFileSync(`${output}.html`, cardPage(geometry, 10));
console.log(
  `${geometry.width}x${geometry.height} paths=${(geometry.svg.match(/<path/g) ?? []).length} texts=${(geometry.svg.match(/<text/g) ?? []).length}`,
);
