import { defineConfig } from "oxlint";
import { antipattern, correctness, recommended, style } from "@effect/tsgo/oxlint-presets";

// Team presets, shared by every workspace package:
// - style, correctness and antipattern add the Effect rules that `recommended`
//   leaves out. Together the four presets hold 125 distinct `effecttsgo` rules
//   and every one is switched on; 124 report, because
//   `missing-pipeable-signature` is switched off below. The 27 rules that only
//   `effect-native` adds stay off (async-function, global-console/date/fetch/
//   json/random/timers, new-promise, node-builtin-import,
//   prefer-effect-array/record/string, process-env, and their `-in-effect`
//   variants), because this repo follows the platform directly in its host
//   adapters.
// - `recommended` must stay last: oxlint applies a later `extends` entry over an
//   earlier one, and only `recommended` marks its 13 correctness rules as error.
//   Moving it earlier downgrades those rules to warning.
// - correctness rules from the presets fail the lint run, style rules warn
// - TypeScript unbound methods fail, because they usually hide a lost `this`
// - a type assertion the compiler already knows to be true, and a non-null
//   assertion, fail: both hide a narrower type that a guard or a decode can keep
//
// This config is the only owner of the Effect diagnostics. The
// `@effect/language-service` plugin in `tsconfig.json` runs with `diagnostics:
// false`, as the upstream Oxlint Setup guide recommends when the Effect Oxlint
// plugin is enabled, and keeps only its refactors, quickinfo and Effect.fn
// rewrites.
export default defineConfig({
  extends: [style, correctness, antipattern, recommended],
  ignorePatterns: [".worktrees/**", "**/dist/**"],
  rules: {
    "typescript/unbound-method": "error",
    // Every export here is an application helper called directly, not a
    // pipe-oriented library API. Converting the 243 exports to annotated
    // `Function.dual` wrappers was tried and reverted: `dual` rejects arity 1,
    // and any helper with an optional parameter resolves a short data-first
    // call as data-last, so call sites such as `readDelegatesConfig(dir)` would
    // return a function at runtime. The rule also has no allow-list option.
    "effecttsgo/missing-pipeable-signature": "off",
  },
  overrides: [
    {
      // Delegates opted into both rules first; other packages adopt them separately.
      files: ["packages/delegates/src/**/*.ts"],
      rules: {
        "typescript/no-unnecessary-type-assertion": "error",
        "typescript/no-non-null-assertion": "error",
      },
    },
    {
      // Tests assert on fixtures they just built; `!` keeps the assertion readable.
      files: ["packages/delegates/src/**/*.test.ts"],
      rules: {
        "typescript/no-unnecessary-type-assertion": "off",
        "typescript/no-non-null-assertion": "off",
      },
    },
  ],
});
