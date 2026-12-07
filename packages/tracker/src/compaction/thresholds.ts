import { Option } from "effect";
import type { SmartCompactionSettings } from "./settings.ts";

/**
 * Where the run's context sits, judged from the host's token count and the
 * model's window only. The reported percentage is never read: it rounds, and a
 * rounded value cannot be compared with a token floor.
 */
export type UsageBand = "unknown" | "below-floor" | "between" | "at-or-above-nudge";

/** The host's usage reading, narrowed to the two fields the decision uses. */
export interface ContextUsageReading {
  readonly tokens: number | null;
  readonly contextWindow: number;
}

/** The token counts the band compares against, for one known window. */
export interface ResolvedThresholds {
  /** The smaller of the token cap and the window fraction. */
  readonly floor: number;
  /** The smaller of the token cap and the window fraction, for the warning band. */
  readonly nudge: number;
  /** True when the warning threshold sits below the floor, which reads as unknown. */
  readonly inverted: boolean;
}

/**
 * Resolve the two thresholds for one window. Each threshold is the smaller of
 * its token cap and its fraction of the window, so a large window never lifts a
 * token cap and a small window lowers both.
 *
 * An unknown window has no thresholds at all: `None` is the only way to say
 * that, so no caller can read a floor of zero by mistake.
 */
export const resolveThresholds = (
  values: SmartCompactionSettings,
  contextWindow: number,
): Option.Option<ResolvedThresholds> => {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return Option.none();
  const floor = Math.min(values.minContextTokens, values.minContextFraction * contextWindow);
  const nudge = Math.min(values.nudgeContextTokens, values.nudgeContextFraction * contextWindow);
  return Option.some({ floor, nudge, inverted: nudge < floor });
};

/**
 * Place a usage reading in one band. An unknown window, an inverted threshold
 * pair, or a null token count reads as `"unknown"`: nothing compacts and
 * nothing nudges, because neither number can be trusted.
 */
export const bandOf = (usage: ContextUsageReading, values: SmartCompactionSettings): UsageBand =>
  Option.match(resolveThresholds(values, usage.contextWindow), {
    onNone: () => "unknown",
    onSome: ({ floor, nudge, inverted }) => {
      if (inverted) return "unknown";
      if (usage.tokens === null || !Number.isFinite(usage.tokens)) return "unknown";
      if (usage.tokens < floor) return "below-floor";
      return usage.tokens >= nudge ? "at-or-above-nudge" : "between";
    },
  });
