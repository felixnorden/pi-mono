import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      enabled: false,
      // Deliberate: no thresholds, no gate. A report only. Adding a threshold is
      // a separate decision with its own design, not a knob left half-turned here.
      include: ["packages/*/src/**/*.ts", "packages/*/index.ts"],
      exclude: [
        "**/*.test.ts",
        "**/test-support/**",
        "**/test-fixtures/**",
        "packages/tracker/evals/**",
        "packages/qrspi/test/**",
        ".worktrees/**",
      ],
    },
    reporters: ["verbose"],
    passWithNoTests: false,
    projects: [
      "./packages/delegates/vitest.config.ts",
      "./packages/test-kit/vitest.config.ts",
      "./packages/tui/vitest.config.ts",
      "./packages/inquiry/vitest.config.ts",
      "./packages/tracker/vitest.config.ts",
      "./packages/qrspi/vitest.config.ts",
    ],
  },
});
