import { expect, it } from "@effect/vitest";
import { withVitest } from "@ftrdotdev/pi-test-kit/node";
import { Effect } from "effect";
import { fileURLToPath } from "node:url";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TRACKER_ROOT = fileURLToPath(new URL("../../tracker", import.meta.url));
const EVAL_CONFIG = fileURLToPath(new URL("../../tracker/evals/vitest.config.ts", import.meta.url));

it.effect("every unit project resolves without per-file isolation", () =>
  withVitest({ root: REPOSITORY_ROOT, watch: false }, (vitest) =>
    Effect.sync(() => {
      expect(vitest.projects).toHaveLength(6);
      for (const project of vitest.projects) {
        expect(project.config.isolate).toBe(false);
      }
    }),
  ),
);

it.effect("the eval project keeps per-file isolation", () =>
  withVitest({ root: TRACKER_ROOT, config: EVAL_CONFIG, watch: false }, (vitest) =>
    Effect.sync(() => {
      const project = vitest.projects.at(0);
      expect(project?.config.name).toBe("tracker-evals");
      expect(project?.config.isolate).toBe(true);
    }),
  ),
);
