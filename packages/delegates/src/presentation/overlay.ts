import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
  makeBorderedBox,
  makeRowList,
  type RowList,
  type SelectableRow,
  type VimRouter,
} from "@ftrdotdev/pi-tui";
import type { InspectorRow, InspectorSnapshot } from "./snapshot.ts";
import {
  GATES_HEADER,
  OVERLAY_FOOTER,
  RUNS_HEADER,
  formatElapsed,
  gateDetailLine,
  gateRowLine,
  laneLine,
  omittedLine,
  rowLine,
} from "./wording.ts";

/** Pinned geometry: the same shape the tui settings overlay ships, so the house has one floating box. */
export const OVERLAY_OPTIONS = {
  width: "60%",
  minWidth: 44,
  maxHeight: "80%",
  anchor: "center",
  margin: 1,
} as const;

/** Row lines the overlay may paint; the list scrolls to keep the cursor inside. */
export const OVERLAY_MAX_LINES = 12;

export type OverlayVerb = "primary" | "inspect" | "stop" | "approve" | "deny";

export interface DelegatesOverlayOptions {
  readonly getSnapshot: () => InspectorSnapshot;
  readonly theme: Theme;
  /** Optional; the router self-gates on the shared vim toggle. */
  readonly router?: VimRouter["Service"];
  readonly requestRender: () => void;
  /** Slice 9 fills this in; Slice 8 proves the keymap and the close path. */
  readonly onAction?: (rowId: string, verb: OverlayVerb) => void;
  readonly onClose: () => void;
  /** Registered with the activation so teardown can close the overlay without the host's help. */
  readonly registerClose?: (close: () => void) => () => void;
  readonly statusLine?: () => string | null;
}

/**
 * Rows are `child:<runId>` / `run:<runId>` for runs and `gate:<runId>:<gate>`
 * for gates, oldest gate first. A detail block is emitted under the expanded
 * row so the list's cursor and cache need no new concept.
 */
export const detailLines = (row: InspectorRow): string[] => [
  `definition ${row.label} · lane ${row.lane} · status ${row.status}`,
  `conversation ${row.conversationId ?? "none"} · gates ${row.gates.join(", ") || "none"}`,
  `diagnostic ${row.diagnostic ?? "none"} · age ${row.idleMs === null ? "none" : formatElapsed(row.idleMs)}`,
];

export const rowsOf = (
  snapshot: InspectorSnapshot,
  expandedId?: string,
): readonly SelectableRow[] => [
  ...snapshot.rows.map((row) => ({
    id: row.id,
    header: RUNS_HEADER,
    lines: [rowLine(row), ...(row.id === expandedId ? detailLines(row) : [])],
  })),
  ...[...snapshot.gates]
    .sort((left, right) => right.idleMs - left.idleMs)
    .map((gate) => ({
      id: gate.id,
      header: GATES_HEADER,
      lines: [gateRowLine(gate), ...(gate.id === expandedId ? [gateDetailLine(gate)] : [])],
    })),
];

/**
 * The overlay body: the row list, one lane line per lane, the omitted line,
 * the last action's status line, then the pinned footer. Framed by the house
 * box with the `Delegates` label, so the floating surface is one box.
 */
export const makeDelegatesOverlay = (
  options: DelegatesOverlayOptions,
): {
  readonly render: (width: number) => readonly string[];
  readonly invalidate: () => void;
  readonly handleInput: (data: string) => void;
  readonly selectedId: () => string | undefined;
} => {
  let unregisterClose: (() => void) | undefined;
  let closed = false;
  let expandedId: string | undefined;
  const snapshot = (): InspectorSnapshot => options.getSnapshot();

  const list: RowList = makeRowList({
    rows: () => rowsOf(snapshot(), expandedId),
    theme: options.theme,
    ...(options.router === undefined ? {} : { router: options.router }),
    maxLines: OVERLAY_MAX_LINES,
    requestRender: options.requestRender,
    onActivate: (id) => {
      const current = snapshot();
      const verb: OverlayVerb = current.gates.some((gate) => gate.id === id) ? "approve" : "stop";
      options.onAction?.(id, verb);
    },
  });

  const close = (): void => {
    if (closed) return;
    closed = true;
    unregisterClose?.();
    unregisterClose = undefined;
    options.onClose();
  };
  unregisterClose = options.registerClose?.(close);

  const content = {
    render: (width: number): string[] => {
      const current = snapshot();
      if (
        expandedId !== undefined &&
        !current.rows.some((row) => row.id === expandedId) &&
        !current.gates.some((gate) => gate.id === expandedId)
      ) {
        expandedId = undefined;
        list.invalidate();
      }
      const lines = [...list.render(width)];
      for (const lane of current.lanes) lines.push(truncateToWidth(laneLine(lane), width));
      if (current.omitted > 0) lines.push(truncateToWidth(omittedLine(current.omitted), width));
      const status = options.statusLine?.();
      if (status !== null && status !== undefined) lines.push(truncateToWidth(status, width));
      lines.push(truncateToWidth(OVERLAY_FOOTER, width));
      return lines;
    },
    invalidate: (): void => list.invalidate(),
  };

  const box = makeBorderedBox(content, options.theme, {
    label: "Delegates",
    color: "border",
    cache: false,
  });

  const activate = (verb: OverlayVerb): void => {
    const id = list.selectedId();
    if (id !== undefined) options.onAction?.(id, verb);
  };

  const toggleExpanded = (): void => {
    const id = list.selectedId();
    if (id === undefined) return;
    expandedId = expandedId === id ? undefined : id;
    list.invalidate();
    options.requestRender();
  };

  const handleInput = (data: string): void => {
    if (matchesKey(data, Key.escape)) {
      close();
      return;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down) || matchesKey(data, Key.enter)) {
      list.handleInput(data);
      return;
    }
    const intent = options.router?.decodeNavigation(data);
    if (intent?.kind === "move" && (intent.dir === "up" || intent.dir === "down")) {
      list.handleInput(data);
      return;
    }
    if (matchesKey(data, "i")) {
      toggleExpanded();
      return;
    }
    if (matchesKey(data, "s")) {
      activate("stop");
      return;
    }
    if (matchesKey(data, "a")) {
      activate("approve");
      return;
    }
    if (matchesKey(data, "d")) activate("deny");
  };

  return {
    render: (width) => box.render(width),
    invalidate: () => box.invalidate(),
    handleInput,
    selectedId: () => list.selectedId(),
  };
};
