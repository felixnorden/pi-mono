import { Context, Effect, Layer } from "effect";
import { SessionLifecycleService } from "./session-lifecycle.ts";
import { createUsageCache, type SessionEntry, type UsageTotals } from "./state.ts";

/** The service body, independent of how the generation was supplied. */
const makeService = (
  getEntries: () => readonly SessionEntry[],
  getGeneration: () => number,
): UsageTotalsService["Service"] => {
  const cache = createUsageCache();
  return UsageTotalsService.of({
    totals: () => {
      const entries = getEntries();
      const last = entries.at(-1);
      return cache.totals(
        `${getGeneration()}:${entries.length}:${last?.id ?? ""}:${last?.timestamp ?? ""}`,
        entries,
      );
    },
    invalidate: cache.invalidate,
    reset: cache.invalidate,
  });
};

/**
 * The usage cache as service state, keyed by the session generation so a new
 * session can never be served the previous session's totals (D4). Every
 * member is synchronous: the footer render reads `totals()` per frame.
 */
export class UsageTotalsService extends Context.Service<
  UsageTotalsService,
  {
    readonly totals: () => UsageTotals;
    /** The three in-session invalidation triggers (message_end, session_compact, session_tree). */
    readonly invalidate: () => void;
    /** Session boundary (session_start only, D5): drop the cached fold. */
    readonly reset: () => void;
  }
>()("@ftrdotdev/pi-tui/usage-totals-service/UsageTotalsService") {
  /** Production layer: the generation is the lifecycle counter, resolved as a dependency (D4). */
  static layer(
    getEntries: () => readonly SessionEntry[],
  ): Layer.Layer<UsageTotalsService, never, SessionLifecycleService> {
    return Layer.effect(
      UsageTotalsService,
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycleService;
        return makeService(getEntries, () => lifecycle.currentGeneration());
      }),
    );
  }

  /** Test layer: both getters injected, no lifecycle requirement. */
  static readonly layerTest = (
    getEntries: () => readonly SessionEntry[],
    getGeneration: () => number,
  ): Layer.Layer<UsageTotalsService> =>
    Layer.sync(UsageTotalsService, () => makeService(getEntries, getGeneration));
}
