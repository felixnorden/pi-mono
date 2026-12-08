/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-record, effecttsgo/prefer-effect-string -- imports no Effect module, so the Effect-native form is unavailable */
// The chrome fact registry: every fact the chrome may show, with its
// user-visible quantity, its single owning surface, its fact-scoped config key
// and its default eligibility. This is the one identity domain every other
// chrome component references instead of ad-hoc strings.

export type SurfaceId = "footer" | "header" | "notify" | "border";

export type FactId =
  | "cwd"
  | "gitBranch"
  | "gitStatus"
  | "gitCommit"
  | "runtime"
  | "workTimer"
  | "workSplit"
  | "contextOccupancy"
  | "tokenCounts"
  | "cost"
  | "modelIdentity"
  | "thinking"
  | "extensionStatuses"
  | "workState"
  | "vimMode"
  | "scrollHint"
  | "version"
  | "turnTps"
  | "turnTtft"
  | "turnStalls"
  | "turnDuration"
  | "turnTokens"
  | "turnCostRate";

/** Every fact-scoped config key as a literal path: a typo is a type error, not a default. */
export type FactKey =
  | "footerSegments.cwd"
  | "footerSegments.gitBranch"
  | "footerSegments.gitStatus"
  | "footerSegments.gitCommit"
  | "footerSegments.runtime"
  | "footerSegments.context"
  | "footerSegments.tokens"
  | "footerSegments.cost"
  | "footerSegments.extensionStatuses"
  | "telemetry.tps"
  | "telemetry.ttft"
  | "telemetry.stalls"
  | "telemetry.duration"
  | "telemetry.tokens"
  | "telemetry.cost";

export interface FactRecord {
  readonly id: FactId;
  /** The user-visible quantity; two facts sharing a quantity collide in one frame. */
  readonly quantity: string;
  readonly owner: SurfaceId;
  /** Fact-scoped config key, verbatim from today's tui.json. Never renamed. */
  readonly key?: FactKey;
  readonly label?: string;
  readonly defaultEnabled: boolean;
}

/** Exhaustive by construction: a missing or extra fact is a type error. */
export const FACTS = {
  cwd: {
    id: "cwd",
    quantity: "cwd",
    owner: "footer",
    key: "footerSegments.cwd",
    label: "CWD",
    defaultEnabled: true,
  },
  gitBranch: {
    id: "gitBranch",
    quantity: "gitBranch",
    owner: "footer",
    key: "footerSegments.gitBranch",
    label: "Git branch",
    defaultEnabled: true,
  },
  gitStatus: {
    id: "gitStatus",
    quantity: "gitStatus",
    owner: "footer",
    key: "footerSegments.gitStatus",
    label: "Git status",
    defaultEnabled: true,
  },
  gitCommit: {
    id: "gitCommit",
    quantity: "gitCommit",
    owner: "footer",
    key: "footerSegments.gitCommit",
    label: "Git commit (detached)",
    defaultEnabled: false,
  },
  runtime: {
    id: "runtime",
    quantity: "runtime",
    owner: "footer",
    key: "footerSegments.runtime",
    label: "Runtime",
    defaultEnabled: false,
  },
  workTimer: {
    id: "workTimer",
    quantity: "duration",
    owner: "footer",
    defaultEnabled: true,
  },
  workSplit: {
    id: "workSplit",
    quantity: "workSplit",
    owner: "footer",
    defaultEnabled: true,
  },
  contextOccupancy: {
    id: "contextOccupancy",
    quantity: "tokens",
    owner: "footer",
    key: "footerSegments.context",
    label: "Context usage",
    defaultEnabled: true,
  },
  tokenCounts: {
    id: "tokenCounts",
    quantity: "tokens",
    owner: "footer",
    key: "footerSegments.tokens",
    label: "Tokens",
    defaultEnabled: true,
  },
  cost: {
    id: "cost",
    quantity: "cost",
    owner: "footer",
    key: "footerSegments.cost",
    label: "Cost",
    defaultEnabled: true,
  },
  modelIdentity: {
    id: "modelIdentity",
    quantity: "model",
    owner: "footer",
    defaultEnabled: true,
  },
  thinking: {
    id: "thinking",
    quantity: "thinking",
    owner: "footer",
    defaultEnabled: true,
  },
  extensionStatuses: {
    id: "extensionStatuses",
    quantity: "extensions",
    owner: "footer",
    key: "footerSegments.extensionStatuses",
    label: "Extension status line",
    defaultEnabled: true,
  },
  workState: {
    id: "workState",
    quantity: "workState",
    owner: "border",
    defaultEnabled: true,
  },
  vimMode: {
    id: "vimMode",
    quantity: "vimMode",
    owner: "border",
    defaultEnabled: true,
  },
  scrollHint: {
    id: "scrollHint",
    quantity: "scrollHint",
    owner: "border",
    defaultEnabled: true,
  },
  version: {
    id: "version",
    quantity: "version",
    owner: "header",
    defaultEnabled: true,
  },
  turnTps: {
    id: "turnTps",
    quantity: "tps",
    owner: "notify",
    key: "telemetry.tps",
    label: "TPS",
    defaultEnabled: true,
  },
  turnTtft: {
    id: "turnTtft",
    quantity: "ttft",
    owner: "notify",
    key: "telemetry.ttft",
    label: "TTFT",
    defaultEnabled: true,
  },
  turnDuration: {
    id: "turnDuration",
    quantity: "duration",
    owner: "notify",
    key: "telemetry.duration",
    label: "Total duration",
    defaultEnabled: false,
  },
  turnTokens: {
    id: "turnTokens",
    quantity: "tokens",
    owner: "notify",
    key: "telemetry.tokens",
    label: "Token counts",
    defaultEnabled: false,
  },
  turnStalls: {
    id: "turnStalls",
    quantity: "stalls",
    owner: "notify",
    key: "telemetry.stalls",
    label: "Stall details",
    defaultEnabled: true,
  },
  turnCostRate: {
    id: "turnCostRate",
    quantity: "cost",
    owner: "notify",
    key: "telemetry.cost",
    label: "Cost rate",
    defaultEnabled: false,
  },
} as const satisfies Record<FactId, FactRecord>;

/** The same registry widened for id lookups (the const form has no optional keys). */
const registry: Record<FactId, FactRecord> = FACTS;

/** The only place a duplicate user-visible quantity is legal. */
export const QUANTITY_EXCEPTIONS = [
  { quantity: "tokens", facts: ["contextOccupancy", "tokenCounts", "turnTokens"] },
  { quantity: "cost", facts: ["cost", "turnCostRate"] },
  { quantity: "duration", facts: ["workTimer", "turnDuration"] },
] as const satisfies readonly { quantity: string; facts: readonly FactId[] }[];

/** The facts a surface owns, in registry order. */
export function factsFor(surface: SurfaceId): readonly FactRecord[] {
  return Object.values(FACTS).filter((fact) => fact.owner === surface);
}

export function factQuantity(id: FactId): string {
  return registry[id].quantity;
}

export function factKey(id: FactId): FactKey | undefined {
  return registry[id].key;
}

export function factLabel(id: FactId): string | undefined {
  return registry[id].label;
}

/** The flag part of a literal `section.flag` key, derived at the type level. */
export type FlagOf<K extends FactKey> = K extends `${string}.${infer F}` ? F : never;

/** Cut a fact key's section prefix. The one place that does so. */
export function flagOf<K extends FactKey>(key: K): FlagOf<K> {
  return key.slice(key.indexOf(".") + 1) as FlagOf<K>;
}
