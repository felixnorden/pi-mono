import { baseTestConfig } from "./src/vitest-config.ts";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "test-kit",
    include: ["src/**/*.test.ts"],
    ...baseTestConfig,
  },
});
