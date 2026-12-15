import { defineConfig } from "oxfmt";

export default defineConfig({
  // Recorded behaviour goldens and generated package output.
  ignorePatterns: ["packages/delegates/test-support/goldens/**", "**/dist/**"],
});
