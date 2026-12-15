import { defineConfig } from "oxlint";
import { effectNativeOff, ignorePatterns, recommended } from "@ftrdotdev/effect-conventions/oxlint";

// The shared conventions extend the five @effect/tsgo presets with the ten
// package rules. `recommended` is the preset; the gate denies warnings, so every
// finding fails the run.
//
// `ignorePatterns` belongs in the root config because Oxlint does not merge it
// through `extends`. `.worktrees/**` is a repository-only addition: worktree
// checkouts are full copies of the tree.
//
// Repository-only overrides:
// - `packages/qrspi/**` declares no `effect` dependency, so no Effect API is
//   available; the whole `effectNative` set is off.
// - `**/scripts/**` and `**/*.mjs` run outside any Effect runtime, so the
//   `effectNative` set is off there too.
// - the pi host calls the listed modules through a Promise API, and the repo
//   accepts a Promise boundary there (see `docs/effect-conventions.md`).

export default defineConfig({
  extends: [recommended],
  ignorePatterns: [...ignorePatterns, ".worktrees/**"],
  overrides: [
    {
      files: ["packages/qrspi/**"],
      rules: { ...effectNativeOff },
    },
    {
      files: ["**/scripts/**", "**/*.mjs"],
      rules: { ...effectNativeOff },
    },
    {
      files: [
        "packages/*/src/extension/**",
        "packages/tracker/src/index.ts",
        "packages/tui/src/index.ts",
        "packages/tui/src/ui/preview.ts",
      ],
      rules: {
        "effecttsgo/async-function": "off",
        "effecttsgo/new-promise": "off",
      },
    },
  ],
});
