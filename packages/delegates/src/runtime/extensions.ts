import {
  createRegistry,
  defineExtension,
  type Registry,
  type Task,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { GATE_GUARD_EXTENSION, RUN_TASK_EXTENSION } from "../domain/names.ts";
import { gatedTool } from "../domain/orchestration/gates.ts";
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
  /** Slice 10 adds the gate rules; Slice 12 adds the skills catalogue. */
  readonly gates?: readonly unknown[];
}

export interface DelegatesTasks {
  readonly run: Task<RunInput, RunState, RunResult, Record<never, never>>;
  readonly fanout: Task<FanoutInput, FanoutState, RunResult, FanoutHooks>;
}

/** The durable extension set: `coding` and the internal run-task registration. */
export const createDelegatesRegistry = (
  deps: RegistryDeps,
): { readonly registry: Registry; readonly tasks: DelegatesTasks } => {
  const run = createRunTask(deps.admission);
  const fanout = createFanoutTask(deps.admission, run);
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(
    defineExtension({
      name: GATE_GUARD_EXTENSION,
      tools: (CodingTools.tools ?? []).map((tool) => gatedTool(tool as never)),
    }),
  );
  registry.install(defineExtension({ name: RUN_TASK_EXTENSION, tasks: [run, fanout] }));
  return { registry, tasks: { run, fanout } };
};
