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
// - `effect-fn-opportunity` fails instead of warns: a reusable function that
//   returns `Effect.gen` where `Effect.fn` is due is a lost span, and the repo
//   has no legitimate case (see `docs/effect-conventions.md`)
// - `./oxlint-plugins/effect-conventions.ts` holds the rules the presets cannot
//   express: an `{ ok: true } | { ok: false }` union is `Result` (error), and
//   the layer name, the root namespace import and the constructor object are
//   warnings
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
  jsPlugins: ["./oxlint-plugins/effect-conventions.ts"],
  ignorePatterns: [".worktrees/**", "**/dist/**"],
  rules: {
    "typescript/unbound-method": "error",
    // A `!` or a cast the compiler already knows to be true hides a narrower
    // type that a guard or a decode can keep. Both hold off only in tests, where
    // a fixture the test just built makes the assertion readable.
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/no-non-null-assertion": "error",
    "effect-conventions/no-ok-union": "error",
    "effect-conventions/layer-naming": "warn",
    "effect-conventions/no-deep-effect-import": "warn",
    "effect-conventions/match-over-switch": "warn",
    "effecttsgo/effect-fn-opportunity": "error",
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
      // The constructor-object rule starts in the tracker, where the convention
      // was written; the other packages adopt it with their own cleanup.
      files: ["packages/tracker/src/**/*.ts"],
      rules: {
        "effect-conventions/union-constructor": "warn",
      },
    },
    {
      // One exemption, three rules, every test file: a test may dispatch on a
      // fixture with a switch, and it may assert on a fixture it just built with
      // `!`. The rules protect the production branch and the production guard.
      files: ["**/*.test.ts"],
      rules: {
        "effect-conventions/match-over-switch": "off",
        "typescript/no-unnecessary-type-assertion": "off",
        "typescript/no-non-null-assertion": "off",
      },
    },
  ],
});
