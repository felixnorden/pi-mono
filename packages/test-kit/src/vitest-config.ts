import type { UserWorkspaceConfig } from "vitest/config";

/**
 * The workspace harness: the settings that must be identical in every package.
 *
 * A package config spreads this object and adds only what it could not express
 * without knowing its own directory — its name and its test-bearing roots. If
 * two packages differed on a key in here, it would be a bug; that is the test
 * for whether a key belongs here or in the package config.
 *
 * This module imports nothing but types: it carries no runner machinery, no
 * Effect value and no filesystem assumption, so a config may import it without
 * pulling test code into the config's own module graph.
 */
export const baseTestConfig = {
  pool: "forks",
  isolate: false,
  restoreMocks: true,
  unstubEnvs: true,
  unstubGlobals: true,
  exclude: ["**/node_modules/**", "**/.git/**", "**/.worktrees/**"],
} satisfies NonNullable<UserWorkspaceConfig["test"]>;

export { FALLBACK_RUNS, PROPERTY_RUNS, SHUFFLE_SEEDS } from "./run-policy.ts";
