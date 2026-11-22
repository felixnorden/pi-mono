import {
  createRegistry,
  defineExtension,
  section,
  type Registry,
  type Task,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { GATE_GUARD_EXTENSION, RUN_TASK_EXTENSION, SKILLS_EXTENSION } from "../domain/names.ts";
import { gatedTool } from "../domain/orchestration/gates.ts";
import { ToolkitDoc } from "../domain/toolkit.ts";
import type { SkillsService } from "../domain/skills.ts";
import {
  createRunTask,
  type RunInput,
  type RunResult,
  type RunState,
} from "../domain/run-records.ts";
import {
  createFanoutTask,
  type FanoutHooks,
  type FanoutInput,
  type FanoutState,
} from "../domain/orchestration/fanout.ts";
import type { AdmissionHost } from "../domain/orchestration/admission.ts";

export interface RegistryDeps {
  readonly admission: AdmissionHost;
  /** Slice 10 adds the gate rules. */
  readonly gates?: readonly unknown[];
  /** The one catalogue the run task binds skill names against. */
  readonly skills: SkillsService;
}

export interface DelegatesTasks {
  readonly run: Task<RunInput, RunState, RunResult, Record<never, never>>;
  readonly fanout: Task<FanoutInput, FanoutState, RunResult, FanoutHooks>;
}

/** The one skills renderer: it reads the committed document, never a live copy. */
const skillsSection = (skills: SkillsService) =>
  section("skills", async (input, context) => {
    const doc = await input.read.snapshot(ToolkitDoc, input.conversationId, context);
    const names = doc?.skills ?? [];
    if (names.length === 0) return undefined;
    const found = skills.resolve(names);
    if (found.length === 0) return undefined;
    const text = skills.render(found);
    return text === "" ? undefined : text;
  });

/** The durable extension set: `coding`, `skills`, the gate guard and the run tasks. */
export const createDelegatesRegistry = (
  deps: RegistryDeps,
): { readonly registry: Registry; readonly tasks: DelegatesTasks } => {
  const run = createRunTask(deps.admission, deps.skills);
  const fanout = createFanoutTask(deps.admission, run);
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(
    defineExtension({ name: SKILLS_EXTENSION, sections: [skillsSection(deps.skills)] }),
  );
  registry.install(
    defineExtension({
      name: GATE_GUARD_EXTENSION,
      tools: (CodingTools.tools ?? []).map((tool) => gatedTool(tool as never)),
    }),
  );
  registry.install(defineExtension({ name: RUN_TASK_EXTENSION, tasks: [run, fanout] }));
  return { registry, tasks: { run, fanout } };
};
