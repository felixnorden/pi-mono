import type { LaneView } from "../domain/view.ts";
import type { GateRow, InspectorRow, InspectorSnapshot } from "./snapshot.ts";

/**
 * Every string a surface renders is a constant here, so the slices assert
 * exact text and the manual gates confirm instead of choosing. `tools.ts`
 * imports the lane and omitted formatters, so the tool text and the surfaces
 * cannot drift.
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

/** `running 2 · queued 1 · waiting 1 · gates 1 — alt+i`; `queued` appears only when non-zero. */
export const countersLine = (counts: InspectorSnapshot["counts"]): string => {
  const parts = [`running ${counts.running}`];
  if (counts.queued > 0) parts.push(`queued ${counts.queued}`);
  parts.push(`waiting ${counts.waiting}`, `gates ${counts.gates}`);
  return `${parts.join(" · ")} — alt+i`;
};

const activityDetail = (row: InspectorRow): string => {
  if (row.tool !== null) return row.tool;
  if (row.idleMs !== null) return `${formatElapsed(row.idleMs)} ago`;
  return row.status;
};

/**
 * `deployer · bash`, `deployer · 1m 12s ago`, with the `+3 more` suffix on the
 * last child line.
 */
export const childLine = (row: InspectorRow, overflow: number): string =>
  `${row.label} · ${activityDetail(row)}` + (overflow > 0 ? ` · +${overflow} more` : "");

/** One-line row summary for the overlay: definition, status, tool or age. */
export const rowLine = (row: InspectorRow): string => {
  const detail =
    row.tool !== null
      ? ` · ${row.tool}`
      : row.idleMs !== null
        ? ` · ${formatElapsed(row.idleMs)} ago`
        : "";
  const gates = row.gates.length > 0 ? ` · gate ${row.gates.join(", ")}` : "";
  return `${row.label} · ${row.status}${detail}${gates}`;
};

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
export const OVERLAY_FOOTER = "enter act · i inspect · s stop · a approve · d deny · esc close";

/** `gate deploy · run r1 · 40s` — one gate row, before expansion. */
export const gateRowLine = (gate: GateRow): string =>
  `gate ${gate.gate} · run ${gate.runId} · ${formatElapsed(gate.idleMs)}`;

/** `gate deploy · run r1 · lane coding · bash · 40s` — the gate expansion block. */
export const gateDetailLine = (gate: GateRow): string =>
  `gate ${gate.gate} · run ${gate.runId} · lane ${gate.lane} · ${gate.tool ?? "unknown"} · ${formatElapsed(gate.idleMs)}`;
