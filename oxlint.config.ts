import { defineConfig } from "oxlint";
import { recommended } from "@effect/tsgo/oxlint-presets";

// Team preset, shared by every workspace package:
// - correctness rules from @effect/tsgo/recommended fail the lint run
// - style rules warn
// - TypeScript unbound methods fail, because they usually hide a lost `this`
// - a type assertion the compiler already knows to be true, and a non-null
//   assertion, fail: both hide a narrower type that a guard or a decode can keep
export default defineConfig({
  extends: [recommended],
  ignorePatterns: [".worktrees/**", "**/dist/**"],
  rules: {
    "typescript/unbound-method": "error",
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
