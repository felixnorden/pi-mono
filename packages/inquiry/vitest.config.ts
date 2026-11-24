import { baseTestConfig } from "@ftrdotdev/pi-test-kit/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { name: "inquiry", include: ["src/**/*.test.ts"], ...baseTestConfig },
});
