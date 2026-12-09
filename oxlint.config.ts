import { defineConfig } from "oxlint";
import {
  antipattern,
  correctness,
  effectNative,
  recommended,
  style,
} from "@effect/tsgo/oxlint-presets";

// Team presets, shared by every workspace package:
// - style, correctness and antipattern add the Effect rules that `recommended`
//   leaves out. Together the four presets hold 126 distinct `effecttsgo` rules;
//   124 report, because `missing-pipeable-signature` is switched off below.
// - `effectNative` adds the 28 rules that keep Effect code off the platform
//   directly. One of them, `abort-controller-in-effect`, is already in
//   `recommended`. All 28 are on and none reports on this tree; 10 never did:
//   `abort-controller-in-effect`, `crypto-random-uuid`,
//   `crypto-random-uuid-in-effect`, `global-fetch`, `global-fetch-in-effect`,
//   `global-random`, `global-random-in-effect`, `global-timers-in-effect`,
//   `promise-all-in-effect`, `promise-race-in-effect`.
// - every `effecttsgo` rule reports, except `missing-pipeable-signature`, which
//   is switched off below for the reason stated there. A rule that stops at a
//   path sits in `overrides`, with its reason beside it: a path with no Effect
//   dependency, the pi host's Promise boundary, and the released Promise ports
//   under `packages/delegates` (`docs/handoffs/effect-port-services.md`).
// - a package with no Effect dependency cannot satisfy those rules. `packages/qrspi`
//   and the repository tooling (`**/scripts/**`, `**/*.mjs`) switch the whole set
//   off in an override; a single file that imports no Effect module switches it
//   off in its own header, which is a disable comment and not an override.
// - `recommended` must stay last: oxlint applies a later `extends` entry over an
//   earlier one, and only `recommended` marks its 13 correctness rules as error.
//   Moving it earlier downgrades those rules to warning.
// - correctness rules from the presets fail the lint run, style rules warn
// - `effect-fn-opportunity` fails instead of warns: a reusable function that
//   returns `Effect.gen` where `Effect.fn` is due is a lost span, and the repo
//   has no legitimate case (see `docs/effect-conventions.md`)
// - `./oxlint-plugins/effect-conventions.ts` holds the rules the presets cannot
//   express: an `{ ok: true } | { ok: false }` union is `Result` (error), and
//   the layer name, the root namespace import, the constructor object and a
//   direct read of a `…ByIndex` array are warnings
// - TypeScript unbound methods fail, because they usually hide a lost `this`
// - a type assertion the compiler already knows to be true, and a non-null
//   assertion, fail: both hide a narrower type that a guard or a decode can keep
//
// This config is the only owner of the Effect diagnostics. The
// `@effect/language-service` plugin in `tsconfig.json` runs with `diagnostics:
// false`, as the upstream Oxlint Setup guide recommends when the Effect Oxlint
// plugin is enabled, and keeps only its refactors, quickinfo and Effect.fn
// rewrites.

// Every rule `effectNative` holds. A path with no Effect dependency switches the
// whole set off rather than one rule at a time: there is no Effect API for it to
// migrate to, and listing the 28 rules at each such path would drift.
const effectNativeOff = {
  "effecttsgo/abort-controller-in-effect": "off",
  "effecttsgo/async-function": "off",
  "effecttsgo/crypto-random-uuid": "off",
  "effecttsgo/crypto-random-uuid-in-effect": "off",
  "effecttsgo/extends-native-error": "off",
  "effecttsgo/global-console": "off",
  "effecttsgo/global-console-in-effect": "off",
  "effecttsgo/global-date": "off",
  "effecttsgo/global-date-in-effect": "off",
  "effecttsgo/global-fetch": "off",
  "effecttsgo/global-fetch-in-effect": "off",
  "effecttsgo/global-json": "off",
  "effecttsgo/global-json-in-effect": "off",
  "effecttsgo/global-random": "off",
  "effecttsgo/global-random-in-effect": "off",
  "effecttsgo/global-timers": "off",
  "effecttsgo/global-timers-in-effect": "off",
  "effecttsgo/instance-of-schema": "off",
  "effecttsgo/new-promise": "off",
  "effecttsgo/node-builtin-import": "off",
  "effecttsgo/prefer-effect-array": "off",
  "effecttsgo/prefer-effect-record": "off",
  "effecttsgo/prefer-effect-string": "off",
  "effecttsgo/process-env": "off",
  "effecttsgo/process-env-in-effect": "off",
  "effecttsgo/promise-all-in-effect": "off",
  "effecttsgo/promise-race-in-effect": "off",
  "effecttsgo/schema-sync": "off",
} as const;

export default defineConfig({
  extends: [style, correctness, antipattern, effectNative, recommended],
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
    "effect-conventions/by-index-read": "warn",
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
    {
      // qrspi declares no `effect` dependency, so no Effect API is available.
      files: ["packages/qrspi/**"],
      rules: { ...effectNativeOff },
    },
    {
      // Repository tooling runs outside any Effect runtime. `**/scripts/**`
      // rather than `scripts/**`: the guarded tree also lives at
      // `packages/delegates/scripts/`.
      files: ["**/scripts/**", "**/*.mjs"],
      rules: { ...effectNativeOff },
    },
    {
      // The pi host calls these modules through a Promise API, and the repo
      // accepts a Promise boundary there (see `docs/effect-conventions.md`,
      // "Retry on the `Clock`"). Only the two Promise-shaped rules stop here:
      // the data-helper rules still apply, because nothing about the host makes
      // `String.includes` unavoidable.
      // The two extension entry points and the tool implementation sit outside
      // `src/extension/`, but they are the same `pi.on` and `execute` callbacks.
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
    {
      // The whole delegates domain is the Promise side of one port boundary.
      // Its ports are released third-party interfaces that resolve promises:
      // `Harness.commit(change: (tx: Tx) => T | Promise<T>)`, `Tx`'s methods,
      // and `ToolRegistration.execute()` in `@earendil-works/pi-durable`.
      // `runtime/session.ts` mirrors them on purpose and bridges with
      // `Effect.runPromise`, so the Effects live inside the port and the domain
      // drives them with `await`, as the extension does.
      //
      // An `Effect.fn` here would wrap every port call in `Effect.tryPromise`
      // without gaining an error channel or an interruption the released APIs
      // accept. The proper boundary is a service per port, noted in
      // `docs/handoffs/effect-port-services.md`.
      //
      // Only `async-function` stops at these paths. `new-promise` still applies:
      // a hand-built promise is a choice, a port's promise is not.
      files: [
        "packages/delegates/src/domain/orchestration/gates.ts",
        "packages/delegates/src/domain/orchestration/requests.ts",
        "packages/delegates/src/domain/orchestration/fanout.ts",
        "packages/delegates/src/domain/orchestration/launch.ts",
        "packages/delegates/src/domain/orchestration/control.ts",
        "packages/delegates/src/domain/orchestration/workflow.ts",
        "packages/delegates/src/domain/run-records.ts",
        "packages/delegates/src/domain/settlement.ts",
        "packages/delegates/src/domain/toolkit.ts",
        "packages/delegates/src/domain/toolkit.test.ts",
        "packages/delegates/src/domain/orchestration/workflow-section.test.ts",
        "packages/delegates/src/runtime/**",
        "packages/delegates/src/layers.ts",
        "packages/delegates/test-support/**",
      ],
      rules: { "effecttsgo/async-function": "off" },
    },
  ],
});
