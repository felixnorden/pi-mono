import { defineConfig } from "oxfmt";

export default defineConfig({
  // Recorded behaviour goldens: byte equality is the assertion, so the formatter must not reflow them.
  ignorePatterns: ["packages/delegates/test-support/goldens/**"],
});
