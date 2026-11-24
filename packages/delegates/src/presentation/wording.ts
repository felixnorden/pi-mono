import { isTerminalStatus, type LaneView, type RunStatus } from "../domain/view.ts";
import type { RunMode } from "../domain/run-records.ts";
import { DEFAULT_INSPECT_SHORTCUT } from "./shortcut.ts";
import type { GateRow, InspectorRow, InspectorSnapshot } from "./snapshot.ts";

/**
 * Every string a surface renders is a constant here, so the slices assert
 * exact text and the manual gates confirm instead of choosing. `tools.ts` and
 * `commands.ts` share the lane, row and omitted formatters, so their text and
 * the surfaces cannot drift.
 */

/** Elapsed age: `12s`, `1m 12s`, `1h 05m`. */
export const formatElapsed = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1_000));
  if (total < 60) return `${total}s`;
  if (total < 3_600) {
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
};

/** `running 2 · queued 1 · waiting 1 · gates 1 — ctrl+space`; `queued` appears only when non-zero. */
export const countersLine = (
  counts: InspectorSnapshot["counts"],
  shortcut = DEFAULT_INSPECT_SHORTCUT,
): string => {
  const parts = [`running ${counts.running}`];
  if (counts.queued > 0) parts.push(`queued ${counts.queued}`);
  parts.push(`waiting ${counts.waiting}`, `gates ${counts.gates}`);
  return `${parts.join(" · ")} — ${shortcut}`;
};

const activityDetail = (row: InspectorRow): string => {
  if (row.durationMs !== null) return `took ${formatElapsed(row.durationMs)}`;
  if (isTerminalStatus(row.status)) return row.status;
  if (row.tool !== null) return row.tool;
  if (row.idleMs !== null) return `${formatElapsed(row.idleMs)} ago`;
  return row.status;
};

/**
 * `deployer · bash` for a live row; `deployer · took 12s` for a
 * finished one, with the `+3 more` suffix on the last child line.
 */
export const childLine = (row: InspectorRow, overflow: number): string =>
  `${row.label} · ${activityDetail(row)}` + (overflow > 0 ? ` · +${overflow} more` : "");

/** One-line row summary for the overlay: definition, status, child count, tool, age or fixed duration. */
export const rowLine = (row: InspectorRow): string => {
  const detail =
    row.durationMs !== null
      ? ` · took ${formatElapsed(row.durationMs)}`
      : isTerminalStatus(row.status)
        ? ""
        : row.tool !== null
          ? ` · ${row.tool}`
          : row.idleMs !== null
            ? ` · ${formatElapsed(row.idleMs)} ago`
            : "";
  const children =
    row.childCount > 0 ? ` · ${row.childCount} ${row.childCount === 1 ? "child" : "children"}` : "";
  const gates = row.gates.length > 0 ? ` · gate ${row.gates.join(", ")}` : "";
  return `${row.label} · ${row.status}${children}${detail}${gates}`;
};

/** `definition · mode · status`, with the mode dropped for a single run. */
export const runStatusLine = (run: {
  readonly definition: string;
  readonly mode: RunMode;
  readonly status: RunStatus;
}): string =>
  [run.definition, ...(run.mode === "single" ? [] : [run.mode]), run.status].join(" · ");

/** `coding: running 1, queued 0, answered 2` — the same function `tools.ts` renders. */
export const laneLine = (lane: LaneView): string =>
  `${lane.name}: running ${lane.running}, queued ${lane.queued}, answered ${lane.answered}`;

/** `5 older runs not shown.` — the sentence the status tool already prints. */
export const omittedLine = (omitted: number): string => `${omitted} older runs not shown.`;

/** `Runs` — the overlay's first section header. */
export const RUNS_HEADER = "Runs";
/** `Gates` — the overlay's second section header. */
export const GATES_HEADER = "Gates";
/** The overlay's key line, pinned so the footer never drifts. */
export const OVERLAY_FOOTER = "enter/i inspect · s stop · a approve · d deny · esc close";

/** `gate deploy · run r1 · 1 child · 40s` — one gate row, before expansion. */
export const gateRowLine = (gate: GateRow): string => {
  const children =
    gate.childRunIds.length === 1
      ? " · 1 child"
      : gate.childRunIds.length > 1
        ? ` · ${gate.childRunIds.length} children`
        : "";
  return `gate ${gate.gate} · run ${gate.runId}${children} · ${formatElapsed(gate.idleMs)}`;
};

/** `gate deploy · run r1 · lane coding · bash · 40s` — the gate expansion block. */
export const gateDetailLine = (gate: GateRow): string => {
  const children = gate.childRunIds.length === 0 ? "" : ` · child ${gate.childRunIds.join(", ")}`;
  return `gate ${gate.gate} · run ${gate.runId} · lane ${gate.lane} · ${gate.tool ?? "unknown"}${children} · ${formatElapsed(gate.idleMs)}`;
};

export interface GateNotice {
  readonly id: string;
  readonly runId: string;
  readonly gate: string;
  readonly childRunIds: readonly string[];
}

/** `gate deploy on run r1 · child r1#1:child:0 waits for approval` — one alert line. */
export const gateNotice = (gate: GateNotice): string => {
  const children =
    gate.childRunIds.length === 1
      ? ` · child ${gate.childRunIds[0]}`
      : gate.childRunIds.length > 1
        ? ` · ${gate.childRunIds.length} children`
        : "";
  return `gate ${gate.gate} on run ${gate.runId}${children} waits for approval`;
};

/** The injected agent message: ask the user, never decide a gate on their behalf. */
export const gateAgentMessage = (gate: GateNotice, shortcut: string): string =>
  `${gateNotice(gate)}. Tell the user and wait for their decision; do not approve or deny it yourself. ` +
  `The inspector shortcut is ${shortcut}.`;
