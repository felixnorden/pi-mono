import { defineConfig } from "oxlint";
import { recommended } from "@effect/tsgo/oxlint-presets";

// Team preset, shared by every workspace package:
// - correctness rules from @effect/tsgo/recommended fail the lint run
// - style rules warn
// - TypeScript unbound methods fail, because they usually hide a lost `this`
export default defineConfig({
  extends: [recommended],
  ignorePatterns: [".worktrees/**", "**/dist/**"],
  rules: {
    "typescript/unbound-method": "error",
  },
});
