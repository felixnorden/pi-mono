import { baseTestConfig } from "@ftrdotdev/pi-test-kit/vitest";
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    name: "tracker-evals",
    include: ["**/*.test.ts"],
    // This file is the root config of the `bun run test:evals` run, so the
    // reporter states here what the run selected. A project config would ignore
    // the key; a root config does not.
    reporters: ["verbose"],
    ...baseTestConfig,
    // The carve-out: the unit flip must not reach the evals. Stated after the
    // spread, exactly once — a duplicate key would be a lint error and, worse,
    // an invisible override.
    isolate: true,
  },
});
