import { baseTestConfig } from "@ftrdotdev/pi-test-kit/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { name: "qrspi", include: ["test/**/*.test.ts"], ...baseTestConfig },
});
