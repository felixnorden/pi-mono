/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
// The budget engine: one total, deterministic function that fits a surface's
// declarations against a width. It measures text through a required injected
// measurer, so it knows nothing of pi, themes or `visibleWidth`.
import type { FactId } from "./facts.ts";
import type { SegmentDeclaration } from "./declarations.ts";

export type Action = "keep" | "truncate" | "drop";
export type DropReason = "width" | "unavailable";

export interface Decision {
  readonly id: string;
  readonly fact: FactId;
  readonly line: number;
  readonly action: Action;
  /** "" for a drop. */
  readonly text: string;
  /** The measured width of `text`. */
  readonly width: number;
  readonly align: "left" | "right";
  /** Precedes this decision when its group already has one. */
  readonly separator: string;
  /** The measured width of `separator`. */
  readonly separatorWidth: number;
  readonly reason?: DropReason;
}

export interface FitOptions {
  /** Required: production passes `visibleWidth`, tests pass a code-point counter. */
  readonly measure: (text: string) => number;
  /** Required: production passes `truncateToWidth`; tests pass a code-point cutter. */
  readonly truncate: (text: string, width: number, ellipsis: string) => string;
  /** Defaults to "...". */
  readonly ellipsis?: string;
  /** Narrow law: when set, no line keeps more than this many fields. */
  readonly maxPerLine?: number;
}

interface Live {
  readonly declaration: SegmentDeclaration;
  text: string;
  width: number;
  action: Action;
  reason?: DropReason;
}

const ELLIPSIS = "...";

/** The measured width of a group's separators and texts, first one bare. */
function groupWidth(entries: readonly Live[], measure: (text: string) => number): number {
  return entries.reduce(
    (total, entry, index) =>
      total + (index === 0 ? 0 : measure(entry.declaration.separator)) + entry.width,
    0,
  );
}

/** The width `composeLine` would produce for the live entries on one line. */
function composedWidth(entries: readonly Live[], measure: (text: string) => number): number {
  const left = entries.filter((entry) => entry.declaration.align === "left");
  const right = entries.filter((entry) => entry.declaration.align === "right");
  const groupJoin = left.length > 0 && right.length > 0 ? 1 : 0;
  return groupWidth(left, measure) + groupWidth(right, measure) + groupJoin;
}

const lowestPriority = (entries: readonly Live[]): Live =>
  entries.reduce((lowest, entry) =>
    entry.declaration.priority < lowest.declaration.priority ? entry : lowest,
  );

const toDecision = (entry: Live, measure: (text: string) => number): Decision => ({
  id: entry.declaration.id,
  fact: entry.declaration.fact,
  line: entry.declaration.line,
  action: entry.action,
  text: entry.text,
  width: entry.width,
  align: entry.declaration.align,
  separator: entry.declaration.separator,
  separatorWidth: measure(entry.declaration.separator),
  ...(entry.reason === undefined ? {} : { reason: entry.reason }),
});

export function fitSurface(
  declarations: readonly SegmentDeclaration[],
  resolved: readonly { readonly id: string; readonly text: string }[],
  availableWidth: number,
  options: FitOptions,
): readonly Decision[] {
  const measure = options.measure;
  const ellipsis = options.ellipsis ?? ELLIPSIS;
  const truncate = options.truncate;
  const resolvedById = new Map(resolved.map((entry) => [entry.id, entry.text]));

  // One decision per declaration, in declaration order. A resolved text that
  // cannot reach the declaration's legible floor is unavailable: the engine
  // drops a field rather than show it below its floor.
  const entries: Live[] = declarations.map((declaration) => {
    const text = resolvedById.get(declaration.id);
    if (text === undefined || text === "") {
      return {
        declaration,
        text: "",
        width: 0,
        action: "drop",
        reason: "unavailable",
      };
    }
    const textWidth = measure(text);
    if (textWidth < declaration.minWidth) {
      return { declaration, text: "", width: 0, action: "drop", reason: "unavailable" };
    }
    return { declaration, text, width: textWidth, action: "keep" };
  });

  if (availableWidth <= 0) {
    for (const entry of entries) {
      if (entry.reason === "unavailable") continue;
      entry.action = "drop";
      entry.text = "";
      entry.width = 0;
      entry.reason = "width";
    }
    return entries.map((entry) => toDecision(entry, measure));
  }

  const lines = [...new Set(declarations.map((declaration) => declaration.line))];
  for (const line of lines) {
    let live = entries.filter(
      (entry) => entry.declaration.line === line && entry.action !== "drop",
    );
    while (live.length > 0) {
      const total = composedWidth(live, measure);
      if (total <= availableWidth) break;

      // Yield the lowest priority first: a total order, so drops are monotone.
      // Only a truncatable degradation may shrink; a drop-only field vanishes
      // whole, even when its grant would clear the floor.
      const target = lowestPriority(live);
      const grant = availableWidth - (total - target.width);
      if (
        target.declaration.degradation !== "drop" &&
        grant >= target.declaration.minWidth &&
        grant < target.width
      ) {
        const truncated = truncate(target.text, grant, ellipsis);
        const truncatedWidth = measure(truncated);
        if (truncatedWidth >= target.declaration.minWidth && truncatedWidth < target.width) {
          target.text = truncated;
          target.width = truncatedWidth;
          target.action = "truncate";
          continue;
        }
      }
      target.action = "drop";
      target.text = "";
      target.width = 0;
      target.reason = "width";
      live = live.filter((entry) => entry !== target);
    }
  }

  // Narrow law: cap the kept fields per line, lowest priority yielding first.
  if (options.maxPerLine !== undefined) {
    for (const line of lines) {
      let kept = entries.filter(
        (entry) => entry.declaration.line === line && entry.action !== "drop",
      );
      while (kept.length > options.maxPerLine) {
        const target = lowestPriority(kept);
        target.action = "drop";
        target.text = "";
        target.width = 0;
        target.reason = "width";
        kept = kept.filter((entry) => entry !== target);
      }
    }
  }

  return entries.map((entry) => toDecision(entry, measure));
}

/** One aligned group: the first text bare, every later one after its separator. */
const joinGroup = (
  entries: readonly Decision[],
  paintSeparator: (separator: string) => string,
): string =>
  entries
    .map((entry, index) =>
      index === 0 ? entry.text : paintSeparator(entry.separator) + entry.text,
    )
    .join("");

/** One group's measured width, from each decision's measured text. */
const joinWidth = (entries: readonly Decision[]): number =>
  entries.reduce(
    (total, entry, index) => total + (index === 0 ? 0 : entry.separatorWidth) + entry.width,
    0,
  );

/**
 * Compose one line from fitted decisions: right-aligned decisions hug the end,
 * the rest the start, with one space between the groups. Kept decisions already
 * fit, so this pads only. `paintSeparator` styles the declaration separators
 * (the default is identity); the group gap between left and right stays plain.
 */
export function composeLine(
  decisions: readonly Decision[],
  width: number,
  paintSeparator: (separator: string) => string = (separator) => separator,
): string {
  const kept = decisions.filter((entry) => entry.action !== "drop");
  const left = kept.filter((entry) => entry.align === "left");
  const right = kept.filter((entry) => entry.align === "right");
  if (right.length === 0) return joinGroup(left, paintSeparator);
  if (left.length === 0) {
    return " ".repeat(Math.max(0, width - joinWidth(right))) + joinGroup(right, paintSeparator);
  }
  const pad = Math.max(1, width - joinWidth(left) - joinWidth(right));
  return joinGroup(left, paintSeparator) + " ".repeat(pad) + joinGroup(right, paintSeparator);
}
