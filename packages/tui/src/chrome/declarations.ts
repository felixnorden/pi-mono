/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
// Surface declarations: what each surface may show, in the order it gives
// things up. The declaration list is the single statement of a surface's
// fields, their legible floors and their degradation rules.
import type { FactId, SurfaceId } from "./facts.ts";
import { FACTS } from "./facts.ts";

export type Degradation = "drop" | "truncate" | "drop-then-truncate";

export interface SegmentDeclaration {
  /** Segment id, unique within a surface. */
  readonly id: string;
  readonly fact: FactId;
  /** Which declared line of the surface. */
  readonly line: number;
  /** Total order within the surface; the higher priority survives. */
  readonly priority: number;
  /** Legible floor. */
  readonly minWidth: number;
  readonly degradation: Degradation;
  /** Which end of the line the segment hugs. */
  readonly align: "left" | "right";
  /** The join text before this segment when its group already has one. */
  readonly separator: string;
}

export interface SurfaceDescriptor {
  readonly id: SurfaceId;
  readonly lifetime: "process" | "session" | "turn" | "frame";
  readonly lines: number;
  /** Wide-width ceiling = default-enabled fields on fitted lines. */
  readonly maxFields: number;
  /** Lines that are wrapped, never fitted, and never counted against `maxFields`. */
  readonly unfittedLines?: readonly number[];
}

export const SURFACES: Record<SurfaceId, SurfaceDescriptor> = {
  footer: { id: "footer", lifetime: "session", lines: 3, maxFields: 10, unfittedLines: [3] },
  header: { id: "header", lifetime: "process", lines: 1, maxFields: 1 },
  notify: { id: "notify", lifetime: "turn", lines: 1, maxFields: 3 },
  border: { id: "border", lifetime: "frame", lines: 1, maxFields: 3 },
};

export const DECLARATIONS: Record<SurfaceId, readonly SegmentDeclaration[]> = {
  footer: [
    {
      id: "contextOccupancy",
      fact: "contextOccupancy",
      line: 1,
      priority: 14,
      minWidth: 8,
      degradation: "drop",
      align: "right",
      separator: " ",
    },
    {
      id: "cwd",
      fact: "cwd",
      line: 1,
      priority: 13,
      minWidth: 8,
      degradation: "truncate",
      align: "left",
      separator: " ",
    },
    {
      id: "workTimer",
      fact: "workTimer",
      line: 1,
      priority: 12,
      minWidth: 4,
      degradation: "truncate",
      align: "left",
      separator: " ",
    },
    {
      id: "gitBranch",
      fact: "gitBranch",
      line: 1,
      priority: 11,
      minWidth: 6,
      degradation: "truncate",
      align: "left",
      separator: " ",
    },
    {
      id: "gitStatus",
      fact: "gitStatus",
      line: 1,
      priority: 10,
      minWidth: 8,
      degradation: "drop-then-truncate",
      align: "left",
      separator: " ",
    },
    {
      id: "modelIdentity",
      fact: "modelIdentity",
      line: 2,
      priority: 9,
      minWidth: 10,
      degradation: "truncate",
      align: "left",
      separator: " ",
    },
    {
      id: "tokenCounts",
      fact: "tokenCounts",
      line: 2,
      priority: 8,
      minWidth: 8,
      degradation: "truncate",
      align: "right",
      separator: " | ",
    },
    {
      id: "cost",
      fact: "cost",
      line: 2,
      priority: 7,
      minWidth: 6,
      degradation: "drop",
      align: "right",
      separator: " | ",
    },
    {
      id: "workSplit",
      fact: "workSplit",
      line: 1,
      priority: 6,
      minWidth: 6,
      degradation: "drop",
      align: "left",
      separator: " ",
    },
    {
      id: "thinking",
      fact: "thinking",
      line: 2,
      priority: 5,
      minWidth: 5,
      degradation: "drop",
      align: "left",
      separator: " · ",
    },
    {
      id: "gitCommit",
      fact: "gitCommit",
      line: 1,
      priority: 4,
      minWidth: 4,
      degradation: "drop",
      align: "left",
      separator: " ",
    },
    {
      id: "runtime",
      fact: "runtime",
      line: 1,
      priority: 3,
      minWidth: 4,
      degradation: "drop",
      align: "left",
      separator: " ",
    },
    {
      id: "extensionStatuses",
      fact: "extensionStatuses",
      line: 3,
      priority: 2,
      minWidth: 5,
      degradation: "drop",
      align: "left",
      separator: " ",
    },
  ],
  header: [
    {
      id: "version",
      fact: "version",
      line: 0,
      priority: 1,
      minWidth: 12,
      degradation: "drop",
      align: "left",
      separator: " ",
    },
  ],
  notify: [
    {
      id: "turnTps",
      fact: "turnTps",
      line: 1,
      priority: 9,
      minWidth: 8,
      degradation: "drop",
      align: "left",
      separator: " | ",
    },
    {
      id: "turnTtft",
      fact: "turnTtft",
      line: 1,
      priority: 8,
      minWidth: 8,
      degradation: "drop",
      align: "left",
      separator: " | ",
    },
    {
      id: "turnStalls",
      fact: "turnStalls",
      line: 1,
      priority: 7,
      minWidth: 8,
      degradation: "drop",
      align: "left",
      separator: " | ",
    },
    {
      id: "turnDuration",
      fact: "turnDuration",
      line: 1,
      priority: 6,
      minWidth: 4,
      degradation: "drop",
      align: "left",
      separator: " | ",
    },
    {
      id: "turnTokens",
      fact: "turnTokens",
      line: 1,
      priority: 5,
      minWidth: 6,
      degradation: "drop",
      align: "left",
      separator: " | ",
    },
    {
      id: "turnCostRate",
      fact: "turnCostRate",
      line: 1,
      priority: 4,
      minWidth: 6,
      degradation: "drop",
      align: "left",
      separator: " | ",
    },
  ],
  border: [
    {
      id: "editorStatus",
      fact: "workState",
      line: 0,
      priority: 3,
      minWidth: 4,
      degradation: "drop-then-truncate",
      align: "left",
      separator: " · ",
    },
    {
      id: "vimMode",
      fact: "vimMode",
      line: 0,
      priority: 2,
      minWidth: 1,
      degradation: "truncate",
      align: "left",
      separator: " · ",
    },
    {
      id: "scrollHint",
      fact: "scrollHint",
      line: 0,
      priority: 1,
      minWidth: 5,
      degradation: "drop",
      align: "left",
      separator: " · ",
    },
  ],
};

/** The narrow law's threshold: below it, each declared line keeps one field. */
export const NARROW_WIDTH = 40;

/** The per-line field cap a planner passes to the engine (`undefined` when wide). */
export function narrowCap(width: number): 1 | undefined {
  return width < NARROW_WIDTH ? 1 : undefined;
}

export function declarationsFor(surface: SurfaceId): readonly SegmentDeclaration[] {
  return DECLARATIONS[surface];
}

export function declaredFacts(surface: SurfaceId): readonly FactId[] {
  return declarationsFor(surface).map((declaration) => declaration.fact);
}

/** The surface's declared facts whose registry default is on, in declaration order. */
export function defaultEnabledFacts(surface: SurfaceId): readonly FactId[] {
  return declaredFacts(surface).filter((fact) => FACTS[fact].defaultEnabled);
}
