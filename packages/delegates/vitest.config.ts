import { baseTestConfig } from "@ftrdotdev/pi-test-kit/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "delegates",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "test-support/**/*.test.ts"],
    ...baseTestConfig,
  },
});
