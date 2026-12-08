import { expect, it } from "@effect/vitest";
/* oxlint-disable-next-line effecttsgo/node-builtin-import -- the test runs a child process outside the runtime graph */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";
import { Array as EffectArray } from "effect";

const KIT_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPOSITORY_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const UNIT_PROJECTS = ["delegates", "inquiry", "qrspi", "test-kit", "tracker", "tui"];

it("a root run that selects no project fails", () => {
  let status = 0;
  let output = "";
  try {
    output = execFileSync(
      "bunx",
      ["vitest", "run", "--config", "test-support/empty-projects.config.ts"],
      { cwd: KIT_DIR, encoding: "utf8", stdio: "pipe" },
    );
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    status = failed.status ?? 0;
    output = `${failed.stdout ?? ""}${failed.stderr ?? ""}`;
  }

  expect(status).not.toBe(0);
  expect(output).toMatch(/No projects were found/);
});

it("the root configuration names the six unit projects and nothing else", async () => {
  const vitest = await createVitest({ root: REPOSITORY_ROOT, watch: false });
  try {
    expect(EffectArray.map(vitest.projects, (project) => project.name).sort()).toEqual(
      UNIT_PROJECTS,
    );
    expect(EffectArray.map(vitest.projects, (project) => project.name)).not.toContain(
      "tracker-evals",
    );
    expect(vitest.config.passWithNoTests).toBe(false);
  } finally {
    await vitest.close();
  }
});

it("every project resolved the fragment, not the library defaults", async () => {
  const vitest = await createVitest({ root: REPOSITORY_ROOT, watch: false });
  try {
    for (const project of vitest.projects) {
      expect(project.config.restoreMocks).toBe(true);
      expect(project.config.unstubEnvs).toBe(true);
      expect(project.config.unstubGlobals).toBe(true);
      expect(project.config.isolate).toBe(false);
      expect(project.isRootProject()).toBe(false);
    }
  } finally {
    await vitest.close();
  }
});
