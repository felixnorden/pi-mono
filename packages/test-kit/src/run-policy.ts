/**
 * Run policy for the workspace's property tests.
 *
 * Every property passes one of these constants explicitly at its call site, so
 * the budget is visible in review: `it.prop(name, arbs, fn, { arbitrary: { runs:
 * PROPERTY_RUNS } })`. There is no options object, no environment variable and
 * no per-file default.
 *
 * - No seed is pinned. A failure is reproduced from the replay token in its
 *   report, which names the seed and the size directly.
 * - An exhausted property reports its seed instead of passing silently, so a
 *   generator that discards too much is visible rather than vacuous.
 * - The run ladder is fixed. When a package's suite exceeds its time budget,
 *   the whole package may take the pre-authorized `FALLBACK_RUNS` once, with
 *   the reason recorded. After that the order is: a cheaper construction at the
 *   same runs, the design's named property drop, and only then a recorded
 *   ceiling raise. No property ships below 25 runs.
 */

/** The run count used by every property test in the workspace. */
export const PROPERTY_RUNS = 50;

/** The only permitted override: pre-authorized once per package, with a reason. */
export const FALLBACK_RUNS = 25;

/**
 * The seeds the shuffle run uses, in order. A fourth is a plan change, not a
 * knob: the script states three invocations and this list is the only place a
 * seed is written down.
 */
export const SHUFFLE_SEEDS = [4242, 90210, 7] as const;
