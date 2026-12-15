/* oxlint-disable effecttsgo/global-date, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-number, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
// Shared pure themed-string leaves for the widget render pipelines.
//
// Relocation, not redesign: the header leaves moved here verbatim from
// header.ts (Slice 1) and the footer leaves from footer.ts (Slice 3). Byte
// parity is gated by the frozen pixel tables in header.test.ts / footer.test.ts,
// so a moved-but-changed helper cannot ship.

import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { TuiConfig } from "../config.ts";
import type { IconGlyphs } from "../icons.ts";
import { resolveBarCells, runtimeSymbol } from "../icons.ts";
import type { GitStatus } from "../commands/git-status.ts";
import type { RuntimeInfo } from "../runtime.ts";
import type { ActivityTracker } from "../activity.ts";
import {
  fmtTokens,
  formatCost,
  formatDuration,
  isNonEmptyString,
  sanitizeStatus,
  stressColor,
  truncatePath,
} from "../utils.ts";
import type { UsageTotals } from "../state.ts";

// ---------------------------------------------------------------------------
// Header leaves (relocated verbatim from header.ts, Slice 1)
// ---------------------------------------------------------------------------

const LOGO_CELL = "███";

/** Static house logo: painted cells as "row,col" (1-based), blank elsewhere. */
const LOGO_CELLS = new Set(["3,2", "3,3", "3,4", "4,2", "4,4", "5,2", "5,3", "5,5", "6,2", "6,5"]);

/**
 * The house logo grid as painted lines: painted cells rendered with
 * `paint(LOGO_CELL)` and blank cells padded to the same width, cropped to
 * the logo's bounding box.
 */
export function renderLogo(paint: (text: string) => string): string[] {
  const grid: boolean[][] = [];
  let minX = 7;
  let maxX = 0;
  for (let y = 1; y <= 7; y++) {
    const row: boolean[] = [];
    for (let x = 1; x <= 8; x++) {
      const on = LOGO_CELLS.has(`${y},${x}`);
      if (on) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
      }
      row.push(on);
    }
    grid.push(row);
  }
  return grid.map((row) =>
    row
      .slice(minX - 1, maxX)
      .map((on) => (on ? paint(LOGO_CELL) : " ".repeat(LOGO_CELL.length)))
      .join(""),
  );
}

/**
 * A context-usage bar segment: `[▮▮▮▮▯▯▯▯]` (ascii) or `[████░░░░]`
 * (nerd) with the filled fraction colored by `stressColor`, framed by
 * dim brackets. The cells come from the icon table so a mode change is one
 * edit and the one-column law covers them.
 */
export function renderBar(
  theme: Theme,
  pct: number,
  barWidth: number,
  mode: TuiConfig["icons"]["mode"],
): string {
  const filled = Math.max(0, Math.min(barWidth, Math.round((pct / 100) * barWidth)));
  const empty = barWidth - filled;
  const color = stressColor(pct);
  const cells = resolveBarCells(mode);
  return (
    theme.fg("dim", "[") +
    theme.fg(color, cells.filled.repeat(filled)) +
    theme.fg("dim", cells.empty.repeat(empty)) +
    theme.fg("dim", "]")
  );
}

/**
 * The git branch segment: branch (or detached HEAD) and, when enabled, the
 * commit's untracked part. Each fact is its own leaf so the footer's
 * declarations can fit and drop them independently.
 */
export function renderGitBranchSegment(
  theme: Theme,
  git: GitStatus,
  glyphs: IconGlyphs,
  segments: TuiConfig["footerSegments"],
  maxBranchLen = 20,
): string {
  if (!segments.gitBranch) return "";
  if (isNonEmptyString(git.branch)) {
    return `${theme.fg("mdLink", glyphs.git)} ${theme.fg("mdLink", truncatePath(git.branch, maxBranchLen))}`;
  }
  if (git.commit?.detached ?? false) {
    return `${theme.fg("warning", glyphs.git)} ${theme.fg("warning", "HEAD")}`;
  }
  return "";
}

/** The detached commit's short hash and tag, or `""` when not detached. */
export function renderGitCommitSegment(
  theme: Theme,
  git: GitStatus,
  segments: TuiConfig["footerSegments"],
): string {
  if (!segments.gitCommit || git.commit === null) return "";
  if (!(git.commit.detached ?? false) || git.commit.oid === null || git.commit.oid === "")
    return "";
  const shortHash = git.commit.oid.slice(0, 7);
  const tag = git.commit.tag !== null && git.commit.tag !== "" ? ` ${git.commit.tag}` : "";
  return theme.fg("dim", `${shortHash}${tag}`);
}

/**
 * The git status block: the bracketed counts (`[!3 A2 ?1 S1 ^v2/1]`), each
 * count gated by its `footerSegments` flag. Returns `""` when empty.
 */
export function renderGitStatusSegment(
  theme: Theme,
  git: GitStatus,
  glyphs: IconGlyphs,
  segments: TuiConfig["footerSegments"],
): string {
  if (!segments.gitStatus) return "";
  const statusIcons: string[] = [];
  const addStatus = (count: number, glyph: string, color: ThemeColor) => {
    if (count > 0) statusIcons.push(theme.fg(color, `${glyph}${count}`));
  };
  addStatus(git.conflicted, glyphs.conflicted, "error");
  addStatus(git.deleted, glyphs.deleted, "error");
  addStatus(git.modified, glyphs.modified, "warning");
  addStatus(git.renamed, glyphs.renamed, "warning");
  addStatus(git.staged, glyphs.staged, "success");
  addStatus(git.untracked, glyphs.untracked, "muted");
  addStatus(git.stashed, glyphs.stashed, "muted");

  if (git.ahead > 0 && git.behind > 0) {
    statusIcons.push(theme.fg("warning", `${glyphs.diverged}${git.ahead}/${git.behind}`));
  } else if (git.ahead > 0) {
    statusIcons.push(theme.fg("success", `${glyphs.ahead}${git.ahead}`));
    statusIcons.push(theme.fg("warning", `${glyphs.behind}${git.behind}`));
  }

  const statusBlock = statusIcons.join(" ");
  if (statusBlock === "") return "";
  return `${theme.fg("dim", "[")}${statusBlock}${theme.fg("dim", "]")}`;
}

/**
 * The runtime footer segment: one symbol (ascii or nerd per the icon mode)
 * per matching runtime, each with its version when known. Multiple runtimes
 * are joined with a dim separator. Returns `""` for no runtime.
 */
export function renderRuntimeSegment(
  theme: Theme,
  runtimes: readonly RuntimeInfo[],
  iconMode: TuiConfig["icons"]["mode"],
): string {
  return runtimes
    .map((runtime) => {
      const symbol = theme.fg("success", runtimeSymbol(runtime.name, iconMode));
      const version = isNonEmptyString(runtime.version) ? theme.fg("muted", runtime.version) : "";
      return [symbol, version].filter(Boolean).join(" ");
    })
    .join(theme.fg("dim", " · "));
}

/**
 * The timer segment's two packable parts: the atomic total (priority 2 in
 * the footer packing) and the inference/tool split (priority 1, so it
 * yields before the total on narrow widths). `split` is `""` while
 * waiting or when both buckets are zero.
 */
export interface TimerSegmentParts {
  total: string;
  split: string;
}

/** `~ 2s > 1s`-style split from the two non-zero buckets, or `""`. */
function renderSplit(theme: Theme, glyphs: IconGlyphs, inference: number, tool: number): string {
  const buckets: string[] = [];
  if (inference > 0) {
    buckets.push(
      `${theme.fg("dim", glyphs.inference)} ${theme.fg("accent", formatDuration(inference))}`,
    );
  }
  if (tool > 0) {
    buckets.push(`${theme.fg("dim", glyphs.tool)} ${theme.fg("accent", formatDuration(tool))}`);
  }
  return buckets.join(" ");
}

/**
 * The working/done timer footer segment, or `undefined` when neither
 * timer state is set. The working read calls `Date.now()` only while a
 * timer is active; pass `now` to freeze the clock in deterministic tests.
 *
 * The segment reads the ActivityTracker, which charges every instant of
 * the open run to one of four exclusive buckets. While a blocking
 * `ctx.ui` prompt is open it reports `waiting` (no split) instead of
 * counting toward `working`. A finished run's `lastDoneIn` is the active
 * work time (total minus waits) and its frozen inference/tool split is
 * rendered next to it until the next run starts.
 */
export function renderTimerSegment(
  theme: Theme,
  tracker: ActivityTracker,
  lastDoneIn: number | undefined,
  glyphs: IconGlyphs,
  now: number = Date.now(),
): TimerSegmentParts | undefined {
  if (tracker.isRunOpen()) {
    if (tracker.isWaiting()) {
      return {
        total: `${theme.fg("warning", glyphs.working)} ${theme.fg("warning", formatDuration(tracker.waitingMs(now)))}`,
        split: "",
      };
    }
    const active = tracker.breakdown(now);
    return {
      total: `${theme.fg("accent", glyphs.working)} ${theme.fg("accent", formatDuration(active.total - active.wait))}`,
      split: renderSplit(theme, glyphs, active.inference, active.tool),
    };
  }
  if (lastDoneIn !== undefined) {
    const done = tracker.breakdown(now);
    return {
      total: `${theme.fg("success", glyphs.done)} ${theme.fg("text", formatDuration(lastDoneIn))}`,
      split: renderSplit(theme, glyphs, done.inference, done.tool),
    };
  }
  return undefined;
}

/**
 * The context-usage footer segment: the context glyph and `tokens/window`.
 * Returns `""` when the window is unknown (empty session) so the caller drops
 * it. The percentage and bar are deliberately omitted: the ratio is the fact.
 */
export function renderContextBar(
  theme: Theme,
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>,
  glyphs: IconGlyphs,
): string {
  const contextWindow = contextUsage?.contextWindow ?? 0;
  const contextTokens = contextUsage?.tokens;
  const contextPct = contextUsage?.percent ?? 0;

  // populated instead of collapsing everything left in an empty session.
  if (contextWindow <= 0) return "";

  const tokenText =
    contextTokens === null || contextTokens === undefined ? "—" : fmtTokens(contextTokens);
  return `${theme.fg(stressColor(contextPct), glyphs.context)} ${theme.fg("text", tokenText)}${theme.fg("dim", "/")}${theme.fg("text", fmtTokens(contextWindow))}`;
}

/**
 * Token totals (`↑ 2.4k | ↓ 800`), gated by the `tokens` flag. `""` when off.
 */
export function renderTokenCountsSegment(
  theme: Theme,
  totals: UsageTotals,
  glyphs: IconGlyphs,
  segments: TuiConfig["footerSegments"],
): string {
  if (!segments.tokens) return "";
  const stats = [
    theme.fg("accent", `${glyphs.input} ${fmtTokens(totals.input)}`),
    theme.fg("success", `${glyphs.output} ${fmtTokens(totals.output)}`),
  ];
  return stats.join(` ${theme.fg("dim", "|")} `);
}

/** The session cost (`$ 0.084`), gated by the `cost` flag. `""` when off. */
export function renderCostSegment(
  theme: Theme,
  totals: UsageTotals,
  glyphs: IconGlyphs,
  segments: TuiConfig["footerSegments"],
): string {
  if (!segments.cost) return "";
  return theme.fg("warning", formatCost(glyphs.cost, totals.cost));
}

/**
 * Extension status lines (sorted by key, sanitized, wrapped to `width`),
 * prefixed with the extensions glyph. Returns `[]` when there are no
 * non-empty statuses.
 */
export function renderExtensionStatusLines(
  theme: Theme,
  extensionStatuses: ReadonlyMap<string, string>,
  glyphs: IconGlyphs,
  width: number,
): string[] {
  const statuses = Array.from(extensionStatuses.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, text]) => sanitizeStatus(text))
    .filter((text) => text.length > 0);
  if (statuses.length === 0) return [];

  const separator = ` ${theme.fg("dim", "|")} `;
  const statusText = statuses.map((status) => theme.fg("muted", status)).join(separator);
  const line = `${theme.fg("mdLink", glyphs.extensions)} ${statusText}`;
  return wrapTextWithAnsi(line, width);
}
