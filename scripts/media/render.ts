#!/usr/bin/env bun
/**
 * Render a Rex terminal capture to a PNG card.
 *
 * The capture carries the screen's text and colors; `cellsvg.ts` turns it into
 * an SVG grid where box-drawing glyphs are geometry. Chrome rasterizes that SVG
 * at 2×, so the result keeps the real font while the frames stay joined.
 *
 * Usage:
 *   bun scripts/media/render.ts --in cap.html --out docs/images/pi-tui.png \
 *     --cols 110 --rows 1:26
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardPage, captureToCard } from "./cellsvg.ts";

const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export interface RenderOptions {
  readonly capture: string;
  readonly out: string;
  /** Screen columns of the capture. Sets the card width. */
  readonly cols: number;
  /** 1-based inclusive screen row range. Default: every row. */
  readonly rows?: { readonly from: number; readonly to: number };
  /** 1-based inclusive screen column range. Default: every column. */
  readonly columns?: { readonly from: number; readonly to: number };
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly lineHeight?: number;
  readonly padding?: number;
  readonly radius?: number;
  readonly background?: string;
  readonly foreground?: string;
  readonly border?: string;
  readonly scale?: number;
  /** Drop the card styling and render the raw screen. */
  readonly bare?: boolean;
}

export interface RenderedImage {
  readonly path: string;
  readonly width: number;
  readonly height: number;
}

export const DEFAULTS = {
  fontFamily: "DankMono Nerd Font",
  fontSize: 14,
  lineHeight: 1.25,
  padding: 18,
  radius: 10,
  // Catppuccin macchiato base: the pi theme paints widgets on mantle, so the
  // card must use base or the widget tint disappears.
  background: "#24273a",
  foreground: "#cad3f5",
  border: "#363a4f",
  scale: 2,
} as const;

/** Render one capture to a PNG card. */
export function render(options: RenderOptions): RenderedImage {
  if (!Number.isInteger(options.cols) || options.cols <= 0) {
    throw new Error(`cols must be a positive whole number, got ${options.cols}`);
  }
  const scale = options.scale ?? DEFAULTS.scale;
  const geometry = captureToCard(readFileSync(options.capture, "utf8"), {
    cols: options.cols,
    fontFamily: options.fontFamily ?? DEFAULTS.fontFamily,
    fontSize: options.fontSize ?? DEFAULTS.fontSize,
    lineHeight: options.lineHeight ?? DEFAULTS.lineHeight,
    padding: options.bare === true ? 0 : (options.padding ?? DEFAULTS.padding),
    radius: options.bare === true ? 0 : (options.radius ?? DEFAULTS.radius),
    background: options.background ?? DEFAULTS.background,
    foreground: options.foreground ?? DEFAULTS.foreground,
    border: options.bare === true ? "transparent" : (options.border ?? DEFAULTS.border),
    ...(options.rows === undefined ? {} : { rows: options.rows }),
    ...(options.columns === undefined ? {} : { columns: options.columns }),
  });

  const dir = mkdtempSync(join(tmpdir(), "pi-media-"));
  try {
    const pagePath = join(dir, "card.html");
    const rawPath = join(dir, "raw.png");
    writeFileSync(pagePath, cardPage(geometry, 0));

    // Two spare pixels absorb Chrome's rounding, then the trim removes them.
    const windowWidth = Math.ceil(geometry.width * scale) + 2;
    const windowHeight = Math.ceil(geometry.height * scale) + 2;
    const chrome = Bun.spawnSync(
      [
        CHROME,
        "--headless",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-sandbox",
        `--force-device-scale-factor=${scale}`,
        "--default-background-color=00000000",
        `--window-size=${windowWidth},${windowHeight}`,
        `--screenshot=${rawPath}`,
        `file://${pagePath}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    // Chrome sometimes exits non-zero after writing the screenshot (its
    // teardown watchdog). The file is the result that matters.
    const wrote = existsSync(rawPath) && statSync(rawPath).size > 0;
    if (!wrote) {
      throw new Error(`chrome failed: ${chrome.stderr.toString().slice(-500)}`);
    }

    // Trim the transparent margin, then restore a small one so the rounded
    // corners and border never sit flush with the image edge.
    const margin = options.bare === true ? 0 : 20;
    const magick = Bun.spawnSync(
      [
        "magick",
        rawPath,
        "-trim",
        "+repage",
        ...(margin === 0 ? [] : ["-bordercolor", "none", "-border", String(margin)]),
        options.out,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (magick.exitCode !== 0) throw new Error(`magick failed: ${magick.stderr.toString()}`);

    const identify = Bun.spawnSync(["magick", "identify", "-format", "%w %h", options.out], {
      stdout: "pipe",
    });
    const measured = identify.stdout.toString().trim().split(" ").map(Number);
    const width = measured[0];
    const height = measured[1];
    if (width === undefined || height === undefined) {
      throw new Error(`magick identify returned no size for ${options.out}`);
    }
    return { path: options.out, width, height };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function number(value: string | undefined, fallback: number): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Parse `A:B` (or `A`) into a 1-based inclusive range. */
export function parseRange(value: string | undefined): { from: number; to: number } | undefined {
  if (value === undefined) return undefined;
  const [from, to] = value.split(":").map(Number);
  if (from === undefined || !Number.isInteger(from) || from < 1) {
    throw new Error(`range starts at 1 or later: ${value}`);
  }
  const end = to === undefined || !Number.isFinite(to) ? from : to;
  if (!Number.isInteger(end) || end < from)
    throw new Error(`range ends before it starts: ${value}`);
  return { from, to: end };
}

/** Parse a positive whole number, or name the flag and value that failed. */
export function parseCount(value: string | undefined, name: string): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} needs a positive whole number, got ${value ?? "nothing"}`);
  }
  return parsed;
}

/** Parse `A:B` (or `A`) into a row range, or undefined for the whole screen. */
export const parseRows = parseRange;

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args[index + 1];
  };
  const capture = flag("in");
  const out = flag("out");
  const cols = flag("cols");
  if (capture === undefined || out === undefined || cols === undefined) {
    console.error(
      "usage: render.ts --in capture.html --out image.png --cols N [--rows A:B] [--scale 2]",
    );
    process.exit(2);
  }
  let image: RenderedImage;
  try {
    const rows = parseRows(flag("rows"));
    const columns = parseRange(flag("columns"));
    image = render({
      capture,
      out,
      cols: parseCount(cols, "cols"),
      fontSize: number(flag("font-size"), DEFAULTS.fontSize),
      lineHeight: number(flag("line-height"), DEFAULTS.lineHeight),
      scale: number(flag("scale"), DEFAULTS.scale),
      background: flag("background") ?? DEFAULTS.background,
      bare: args.includes("--bare"),
      ...(rows === undefined ? {} : { rows }),
      ...(columns === undefined ? {} : { columns }),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  console.log(JSON.stringify(image));
}
