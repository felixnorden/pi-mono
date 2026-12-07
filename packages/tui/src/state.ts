/* oxlint-disable effecttsgo/global-date -- imports no Effect module, so the Effect-native form is unavailable */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GitStatus } from "./commands/git-status.ts";
import type { RuntimeInfo } from "./runtime.ts";
import { ActivityTracker } from "./activity.ts";
import { formatProviderLabel } from "./utils.ts";

export interface FooterState {
  git: GitStatus;
  runtime: RuntimeInfo[];
  sessionStartEpoch: number;
  /** Frozen active-work total from the last finished run, as today. */
  lastDoneIn: number | undefined;
  /** Pure scripted-event state machine owning the run's time buckets. */
  tracker: ActivityTracker;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  latestCacheHitRate: number | undefined;
}

/** One session entry, as the usage fold reads it (role-tagged message entries). */
export type SessionEntry = ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number];

export interface UsageCache {
  readonly totals: (key: string, entries: readonly SessionEntry[]) => UsageTotals;
  readonly invalidate: () => void;
}

/** The pure fold over session entries (characterisation: `state.test.ts`). */
export const foldUsageTotals = (entries: readonly SessionEntry[]): UsageTotals => {
  const totals: UsageTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    latestCacheHitRate: undefined,
  };
  for (const entry of entries) {
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const u = entry.message.usage;
      if (u === undefined) continue;
      totals.input += u.input ?? 0;
      totals.output += u.output ?? 0;
      totals.cacheRead += u.cacheRead ?? 0;
      totals.cacheWrite += u.cacheWrite ?? 0;
      totals.cost += u.cost?.total ?? 0;
      const promptTokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      if (promptTokens > 0) {
        totals.latestCacheHitRate = ((u.cacheRead ?? 0) / promptTokens) * 100;
      }
    }
  }
  return totals;
};

/** One cache implementation shared by the service and the legacy plain adapter. */
export const createUsageCache = (): UsageCache => {
  let cached: { key: string; totals: UsageTotals } | undefined;
  return {
    totals: (key, entries) => {
      if (cached !== undefined && cached.key === key) return cached.totals;
      const totals = foldUsageTotals(entries);
      cached = { key, totals };
      return totals;
    },
    invalidate: () => {
      cached = undefined;
    },
  };
};

function entriesKey(ctx: ExtensionContext): string {
  const entries = ctx.sessionManager.getEntries();
  const last = entries.at(-1);
  return `${entries.length}:${last?.id ?? ""}:${last?.timestamp ?? ""}`;
}

/**
 * Plain-provider adapter over the same cache implementation (legacy, D13).
 * Plan 1's frozen provider calls this; it is the parity oracle for
 * `UsageTotalsService` and is deleted when that provider is retired.
 */
const plainUsageCache = createUsageCache();

export function getUsageTotals(ctx: ExtensionContext): UsageTotals {
  return plainUsageCache.totals(entriesKey(ctx), ctx.sessionManager.getEntries());
}

export function invalidateUsageCache(): void {
  plainUsageCache.invalidate();
}

export function createInitialState(): FooterState {
  return {
    git: GitStatus.empty(),
    runtime: [],
    sessionStartEpoch: Date.now(),
    lastDoneIn: undefined,
    tracker: new ActivityTracker(),
  };
}

export interface ModelMeta {
  provider: string;
  model: string;
  effort: string | undefined;
}

export function getModelMeta(ctx: ExtensionContext, getThinkingLevel: () => string): ModelMeta {
  const provider = formatProviderLabel(ctx.model?.provider);
  const model = ctx.model?.id ?? "no-model";
  const reasoning = ctx.model?.reasoning ?? false;
  const effort = reasoning ? getThinkingLevel() : undefined;
  return { provider, model, effort };
}
