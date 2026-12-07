/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/process-env -- imports no Effect module, so the Effect-native form is unavailable */
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

export { truncateToWidth, visibleWidth };

/**
 * True when a string carries text. Optional strings read from JSON, the
 * environment, and pi context are `string | undefined`, and the empty string
 * means the same thing: absent.
 */
export const isNonEmptyString = (value: string | undefined): value is string =>
  value !== undefined && value !== "";

/**
 * Strip ANSI, OSC, and APC terminal sequences from a themed string. Used for
 * plain-text comparisons and for measuring content without styling noise.
 */
export function stripAnsi(text: string): string {
  return stripTerminalSequences(text);
}

/**
 * Collapse a working directory inside the user's home to a `~`-relative
 * path (`/Users/x/dev` -> `~/dev`, the home itself -> `~`). Paths outside
 * the home (or with no home resolvable) render literally.
 */
export function formatCwd(cwd: string): string {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!isNonEmptyString(home)) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const rel = relative(resolvedHome, resolvedCwd);
  const insideHome =
    rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (!insideHome) return cwd;
  return rel === "" ? "~" : `~${sep}${rel}`;
}

/**
 * Truncate a path to `maxLen` visible columns while keeping the first
 * segment (e.g. `~`) and as many trailing segments as fit, joined by
 * `...` — e.g. `~/dev/.../packages/tui`.
 */
export function truncatePath(path: string, maxLen: number): string {
  if (visibleWidth(path) <= maxLen) return path;
  const ellipsis = "...";
  if (maxLen <= 3) return sliceByColumn(ellipsis, 0, maxLen, true);
  const sepChar = path.includes("/") ? "/" : "\\";
  const parts = path.split(/[\\/]/);
  if (parts.length <= 2) return sliceByColumn(path, 0, maxLen - 3, true) + ellipsis;
  // Keep first segment (e.g. ~) and as many trailing segments as fit.
  const tail: string[] = [];
  let tailLen = 0;
  for (let i = parts.length - 1; i >= 1; i--) {
    const seg = parts[i];
    if (seg === undefined) break;
    const segWidth = visibleWidth(seg);
    if (tailLen + segWidth + 4 > maxLen) break;
    tail.unshift(seg);
    tailLen += segWidth + 1;
  }
  const head = parts[0] ?? "";
  const result = `${head}${sepChar}${ellipsis}${sepChar}${tail.join(sepChar)}`;
  return visibleWidth(result) > maxLen
    ? sliceByColumn(result, 0, maxLen - 3, true) + ellipsis
    : result;
}

/**
 * Compact token-count formatting: plain digits below 1k, one decimal in
 * the 1k–10k band, whole `k` below 1M, then `M` (one decimal below 10M).
 */
export function fmtTokens(n: number): string {
  if (n < 1000) return n.toString();
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

/**
 * Cost display: the ascii cost glyph already is a `$`, so the currency
 * sign is appended only when the glyph does not carry it (nerd glyphs).
 */
export function formatCost(glyph: string, value: number, digits = 3): string {
  const currency = glyph.includes("$") ? "" : "$";
  return `${glyph} ${currency}${value.toFixed(digits)}`;
}

/**
 * Human duration formatting from milliseconds: `42s`, `5m 12s`, `2h 3m 4s`.
 * Negative inputs clamp to zero.
 */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${s}s`;
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  return `${h}h ${m}m ${s}s`;
}

/**
 * The `provider/model` label shown in the header and footer, or
 * `no-model` when no model is selected.
 */
export function formatModelLabel(
  model: { provider?: string; id?: string } | null | undefined,
): string {
  if (!isNonEmptyString(model?.id)) return "no-model";
  return isNonEmptyString(model.provider) ? `${model.provider}/${model.id}` : model.id;
}

/**
 * Capitalized provider display label; `Unknown` when absent.
 */
export function formatProviderLabel(provider: string | undefined): string {
  if (!isNonEmptyString(provider)) return "Unknown";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/**
 * Color token for a utilization percentage (accent under `warn`, warning
 * up to `danger`, error from there).
 */
export function stressColor(value: number, warn = 70, danger = 90): ThemeColor {
  if (value >= danger) return "error";
  if (value >= warn) return "warning";
  return "accent";
}

/**
 * Color token for a provider name (identity styling); `muted` for
 * unlisted providers.
 */
export function providerColor(provider: string): ThemeColor {
  switch (provider.toLowerCase()) {
    case "anthropic":
      return "accent";
    case "openai":
    case "openai-codex":
      return "success";
    case "google":
    case "google-vertex":
      return "warning";
    case "opencode":
    case "opencode-go":
      return "success";
    case "amazon-bedrock":
      return "thinkingHigh";
    case "github-copilot":
      return "mdLink";
    case "deepseek":
      return "thinkingLow";
    case "xai":
    case "groq":
      return "error";
    default:
      return "muted";
  }
}

/**
 * Color token for a thinking-effort label. The level is a plain string because
 * config may carry any value; unknown levels fall back to `thinkingMedium`.
 */
export function effortColor(level: string | undefined): ThemeColor {
  switch (level) {
    case "minimal":
      return "thinkingMinimal";
    case "low":
      return "thinkingLow";
    case "medium":
      return "thinkingMedium";
    case "high":
      return "thinkingHigh";
    case "xhigh":
      return "thinkingXhigh";
    case "max":
      return "thinkingXhigh";
    default:
      return "thinkingMedium";
  }
}

/**
 * True when a line is one of the editor's border rows: a pure dash run, or
 * a dash-framed `↑ n more`/`↓ n more` collapsed-messages hint.
 */
export function isEditorBorderLine(line: string): boolean {
  const plain = stripAnsi(line);
  if (/^─+$/.test(plain)) return true;
  if (/^─*\s*[↑↓]\s+\d+\s+more\s*─*$/.test(plain)) return true;
  return false;
}

/**
 * Index of the editor's bottom border (last border row); falls back to
 * the last line when none is found.
 */
export function findBottomBorderIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 1; i--) {
    const line = lines[i];
    if (line !== undefined && isEditorBorderLine(line)) return i;
  }
  return Math.max(0, lines.length - 1);
}

/**
 * Pad `text` to `width` columns, truncating with `ellipsis` when it
 * overflows. The returned string is exactly `width` terminal columns wide.
 */
export function padRight(text: string, width: number, ellipsis = ""): string {
  return truncateToWidth(text, width, ellipsis, true);
}

/**
 * Center `text` within `width` columns (left-biased on odd padding),
 * truncating with `...` when the text is wider than the width.
 */
export function center(text: string, width: number): string {
  if (width <= 0) return "";
  const w = visibleWidth(text);
  if (w >= width) return truncateToWidth(text, width, "...");
  return `${" ".repeat(Math.floor((width - w) / 2))}${text}`;
}

/**
 * Normalize an extension status text for footer display: strip ANSI and
 * control characters, collapse whitespace runs, trim.
 */
export function sanitizeStatus(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text)).replace(/ +/g, " ").trim();
}

/**
 * Human label for a thinking level: `thinking off` for "off", otherwise
 * `<level> effort`.
 */
export function formatThinkingLabel(level: string): string {
  if (level === "off") return "thinking off";
  return `${level} effort`;
}
