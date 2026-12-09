#!/usr/bin/env bun
/**
 * Render a directory of Rex capture frames to PNG, in order, for the demo GIF.
 *
 *   bun scripts/media/frames.ts --in .work/media/frames --out .work/media/png \
 *     --cols 96 --rows 12:34 --scale 1
 */
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { at } from "../../packages/tracker/src/core/at.ts";
import { parseCount, parseRows, render } from "./render.ts";

const args = Bun.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const input = flag("in");
const output = flag("out");
const colsArg = flag("cols");
if (input === undefined || output === undefined || colsArg === undefined) {
  console.error(
    "usage: frames.ts --in capture-dir --out png-dir --cols N [--rows A:B] [--scale S]",
  );
  process.exit(2);
}
let cols: number;
let rows: { from: number; to: number } | undefined;
try {
  cols = parseCount(colsArg, "cols");
  rows = parseRows(flag("rows"));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const scale = Number(flag("scale") ?? "1");

mkdirSync(output, { recursive: true });
const frames = readdirSync(input)
  .filter((name) => name.endsWith(".html"))
  .sort();

let next = 0;
let done = 0;
const worker = async (): Promise<void> => {
  while (next < frames.length) {
    const index = next++;
    render({
      capture: join(input, at(frames, index)),
      out: join(output, `${String(index + 1).padStart(3, "0")}.png`),
      cols,
      scale,
      ...(rows === undefined ? {} : { rows }),
    });
    done += 1;
    if (done % 10 === 0) console.log(`${done}/${frames.length}`);
  }
};

await Promise.all([worker(), worker(), worker()]);
console.log(`rendered ${frames.length} frames to ${output}`);
