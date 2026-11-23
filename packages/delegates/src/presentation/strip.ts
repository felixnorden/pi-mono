import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { defineComponent, makeBorderedBox } from "@ftrdotdev/pi-tui";
import { isLiveStatus } from "./inspector.ts";
import { DEFAULT_INSPECT_SHORTCUT } from "./shortcut.ts";
import type { InspectorRow, InspectorSnapshot } from "./snapshot.ts";
import { childLine, countersLine } from "./wording.ts";

export const STRIP_KEY = "delegates-inspector";
/** Content lines the render must not exceed: counters plus at most two child lines. */
export const STRIP_MAX_CONTENT_LINES = 3;
export const STRIP_CHILD_LINES = 2;
/** The strip sits above the editor, where the tracker widget sits. */
export const STRIP_PLACEMENT = "aboveEditor" as const;

/** Visible only while live work or a pending gate exists: terminal rows do not keep it alive. */
export const stripVisible = (snapshot: InspectorSnapshot): boolean =>
  snapshot.counts.running +
    snapshot.counts.queued +
    snapshot.counts.waiting +
    snapshot.counts.gates >
  0;

/** Oldest first, running before waiting; queued children last. */
const childOrder = (row: InspectorRow): number =>
  row.status === "running" ? 0 : row.status === "waiting" ? 1 : 2;

/**
 * One to three content lines, never more and never blank. The candidates are
 * the live rows in reverse projection order (the projection is newest first),
 * so a newly launched child never evicts the oldest.
 */
export const stripLines = (
  snapshot: InspectorSnapshot,
  shortcut = DEFAULT_INSPECT_SHORTCUT,
): string[] => {
  if (!stripVisible(snapshot)) return [];
  const live = snapshot.rows
    .filter((row) => row.childCount === 0 && isLiveStatus(row.status))
    .reverse()
    .map((row, index) => ({ row, index }))
    .sort((left, right) => childOrder(left.row) - childOrder(right.row) || left.index - right.index)
    .map((entry) => entry.row);
  const named = live.slice(0, STRIP_CHILD_LINES);
  const overflow = Math.max(0, live.length - STRIP_CHILD_LINES);
  const lines = [
    countersLine(snapshot.counts, shortcut),
    ...named.map((row, index) => childLine(row, index === named.length - 1 ? overflow : 0)),
  ];
  return lines.filter((line) => line.length > 0).slice(0, STRIP_MAX_CONTENT_LINES);
};

/**
 * The widget component: house box labelled `Delegates`, `cache: false`
 * because the lines change with every publication.
 */
export const makeDelegatesStrip = (options: {
  readonly getSnapshot: () => InspectorSnapshot;
  readonly theme: Theme;
  readonly shortcut?: string;
}): Component => {
  const box = makeBorderedBox(
    {
      render: () => stripLines(options.getSnapshot(), options.shortcut),
      invalidate: () => {},
    },
    options.theme,
    { label: "Delegates", color: "border", cache: false },
  );
  return defineComponent({
    render: (width: number) => (stripVisible(options.getSnapshot()) ? box.render(width) : []),
    invalidate: () => box.invalidate(),
  });
};
