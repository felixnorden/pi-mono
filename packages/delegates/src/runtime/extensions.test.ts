import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Effect } from "effect";
import { throws } from "../../test-support/assertions.ts";
import type { AdmissionHost } from "../domain/orchestration/admission.ts";
import type { SkillsCatalogue } from "../domain/skills.ts";
import { WORKFLOW_SECTION_KEY, refusingSandbox } from "../domain/orchestration/workflow-section.ts";
import {
  CODING_EXTENSION,
  CODEMODE_EXTENSION,
  GATE_GUARD_EXTENSION,
  RUN_TASK_EXTENSION,
  RUNS_EXTENSION,
  SKILLS_EXTENSION,
  QUESTIONS_EXTENSION,
} from "../domain/names.ts";
import { createDelegatesRegistry, installRunTasks } from "./extensions.ts";

const skills: SkillsCatalogue["Service"] = {
  all: () => [],
  find: () => undefined,
  resolve: () => [],
  render: () => "",
  diagnostics: Effect.succeed([]),
  reload: Effect.succeed([]),
};

const admission: AdmissionHost = {
  inspect: () => Promise.reject(new Error("the install must not inspect the harness")),
  caps: () => ({ laneCap: 1, sessionCeiling: 1 }),
  pollMs: 10,
};

/** One installation over the refusing sandbox, so no worker starts. */
const install = () => {
  let tasks: ReturnType<typeof installRunTasks> | undefined;
  const installed = createDelegatesRegistry({ skills, sandbox: refusingSandbox() }, (registry) => {
    tasks = installRunTasks(registry, { admission, skills });
  });
  if (tasks === undefined) throw new Error("the run task install did not run");
  return { ...installed, tasks };
};

it("the registry installs the eight extensions in contract order", () => {
  const installed = EffectArray.map(
    install().registry.snapshot().installed(),
    (extension) => extension.name,
  );

  assert.deepStrictEqual(installed, [
    CODING_EXTENSION,
    SKILLS_EXTENSION,
    "tool-search",
    GATE_GUARD_EXTENSION,
    CODEMODE_EXTENSION,
    RUNS_EXTENSION,
    RUN_TASK_EXTENSION,
    QUESTIONS_EXTENSION,
  ]);
});

it("code mode is installed before the run tools that script it", () => {
  const installed = EffectArray.map(
    install().registry.snapshot().installed(),
    (extension) => extension.name,
  );

  assert.ok(installed.indexOf(CODEMODE_EXTENSION) < installed.indexOf(RUNS_EXTENSION));
});

it("the registry registers the run and fanout tasks themselves", () => {
  const { registry, tasks } = install();
  const registered = registry.snapshot().tasks();

  assert.ok(registered.includes(tasks.run));
  assert.ok(registered.includes(tasks.fanout));
});

it("the registry carries the skills and workflow sections", () => {
  const keys = EffectArray.map(
    install().registry.snapshot().sections(),
    (entry) => entry.section.key,
  );

  assert.ok(keys.includes(SKILLS_EXTENSION));
  assert.ok(keys.includes(WORKFLOW_SECTION_KEY));
});

it("the installation's sandbox names a failed start", () => {
  throws(
    () => install().sandbox.start("1", {} as never),
    /workflow sandbox: this runtime runs no script/,
  );
});
