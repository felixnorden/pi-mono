#!/usr/bin/env bun
/** Dump the SVG for one capture, for debugging the cell renderer. */
import { readFileSync, writeFileSync } from "node:fs";
import { cardPage, captureToCard } from "./cellsvg.ts";

const [input, output, colsArg, rowsArg] = Bun.argv.slice(2);
if (input === undefined || output === undefined) {
  console.error("usage: debug-svg.ts CAPTURE OUT [COLS] [A:B]");
  process.exit(2);
}
const [from, to] = (rowsArg ?? "").split(":").map(Number);
const geometry = captureToCard(readFileSync(input, "utf8"), {
  cols: Number(colsArg ?? "96"),
  background: "#24273a",
  foreground: "#cad3f5",
  border: "#363a4f",
  ...(rowsArg === undefined ? {} : { rows: { from: from!, to: to ?? from! } }),
});
writeFileSync(output, geometry.svg);
writeFileSync(`${output}.html`, cardPage(geometry, 10));
console.log(
  `${geometry.width}x${geometry.height} paths=${(geometry.svg.match(/<path/g) ?? []).length} texts=${(geometry.svg.match(/<text/g) ?? []).length}`,
);
