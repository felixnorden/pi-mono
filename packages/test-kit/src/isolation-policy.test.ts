import { expect, it } from "@effect/vitest";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TRACKER_ROOT = fileURLToPath(new URL("../../tracker", import.meta.url));
const EVAL_CONFIG = fileURLToPath(new URL("../../tracker/evals/vitest.config.ts", import.meta.url));

it("every unit project resolves without per-file isolation", async () => {
  const vitest = await createVitest({ root: REPOSITORY_ROOT, watch: false });
  try {
    expect(vitest.projects).toHaveLength(6);
    for (const project of vitest.projects) {
      expect(project.config.isolate).toBe(false);
    }
  } finally {
    await vitest.close();
  }
});

it("the eval project keeps per-file isolation", async () => {
  const vitest = await createVitest({ root: TRACKER_ROOT, config: EVAL_CONFIG, watch: false });
  try {
    const project = vitest.projects.at(0);
    expect(project?.config.name).toBe("tracker-evals");
    expect(project?.config.isolate).toBe(true);
  } finally {
    await vitest.close();
  }
});
