import {
  createRegistry,
  defineExtension,
  section,
  type Registry,
  type Task,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  CODEMODE_EXTENSION,
  GATE_GUARD_EXTENSION,
  QUESTIONS_EXTENSION,
  RUN_TASK_EXTENSION,
  SKILLS_EXTENSION,
} from "../domain/names.ts";
import { gatedTool } from "../domain/orchestration/gates.ts";
import { askTool } from "../domain/orchestration/requests.ts";
import { createRunsExtension, diagnosticSandbox } from "../domain/orchestration/workflow.ts";
import type { SkillsCatalogue } from "../domain/skills.ts";
import { ToolkitDoc } from "../domain/toolkit.ts";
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
import type { Ref } from "effect";
import type { HandleAccessor } from "../runtime/handle.ts";
import { SessionAccess } from "./access.ts";
import { CommitService } from "./commit.ts";
import { nullLogSink, type LogSink } from "./log.ts";
import type { SettleSignal } from "../domain/settlement.ts";
import { systemTimers, type Timers } from "./clock.ts";
import { Array as EffectArray } from "effect";
import { mcpTool, type McpHost, type McpPresence } from "./mcp.ts";

export interface RegistryDeps {
  /** Slice 10 adds the gate rules. */
  readonly gates?: readonly unknown[];
  /** The one catalogue the run task binds skill names against. */
  readonly skills: SkillsCatalogue["Service"];
  /**
   * The live session handle, read at tool-call time: the registry is built
   * before the graph fills it. Omitted by the read-only runtime, whose tools
   * fail loudly.
   */
  readonly session?: Ref.Ref<HandleAccessor | undefined>;
  /** Overrides the sandbox in tests; default one worker sandbox per runtime. */
  readonly sandbox?: CodemodeSandboxBase;
  /** The connected MCP servers; absent when the runtime opens none. */
  readonly mcp?: McpHost;
  /** The sink an MCP call writes a timeout to; default none. */
  readonly log?: LogSink;
  /** The timer source an MCP call bounds itself with; default `systemTimers`. */
  readonly timers?: Timers;
}

/** The child's task install: the one place a run task is created. */
export interface RunTaskDeps {
  readonly admission: AdmissionHost;
  readonly skills: SkillsCatalogue["Service"];
  /** The session the task phases commit through; the child passes its own. */
  readonly session?: Ref.Ref<HandleAccessor | undefined>;
  /** Lazy MCP presence for the run task's binder; absent in the viewer. */
  readonly mcpPresence?: () => McpPresence | undefined;
  /** The sink a task writes to; default none. */
  readonly log?: LogSink;
  /** The session's settle signal, emitted by every terminal run commit. */
  readonly settle?: SettleSignal;
}

export interface DelegatesTasks {
  readonly run: Task<RunInput, RunState, RunResult, Record<never, never>>;
  readonly fanout: Task<FanoutInput, FanoutState, RunResult, FanoutHooks>;
}

export interface DelegatesInstallation {
  readonly registry: Registry;
  readonly sandbox: CodemodeSandboxBase;
}

/** The one skills renderer: it reads the committed document, never a live copy. */
const skillsSection = (skills: SkillsCatalogue["Service"]) =>
  // oxlint-disable-next-line effecttsgo/async-function -- `PromptSection.render` returns a promise
  section("skills", async (input, context) => {
    const doc = await input.read.snapshot(ToolkitDoc, input.conversationId, context);
    const names = doc?.skills ?? [];
    if (names.length === 0) return undefined;
    const found = skills.resolve(names);
    if (found.length === 0) return undefined;
    const text = skills.render(found);
    return text === "" ? undefined : text;
  });

/** The durable extension set: `coding`, `skills`, the gate guard, code mode, the
 * run tools and the run tasks. Install order is a contract: code mode comes
 * before the run tools, which it exposes to scripts.
 */
export const createDelegatesRegistry = (
  deps: RegistryDeps,
  installTasks?: (registry: Registry) => void,
): DelegatesInstallation => {
  // Tools are built before the graph exists; this reads the session at call time.
  const access = SessionAccess.make(deps.session);
  const sandbox = diagnosticSandbox(deps.sandbox ?? new CodemodeSandbox());
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(
    defineExtension({ name: SKILLS_EXTENSION, sections: [skillsSection(deps.skills)] }),
  );
  for (const connection of deps.mcp?.connections ?? []) {
    registry.install(
      defineExtension({
        name: connection.extension,
        namespace: {
          name: connection.namespace,
          description: `MCP server ${connection.server}`,
        },
        tools: EffectArray.map(connection.tools, (tool) =>
          mcpTool(connection, tool, {
            log: deps.log ?? nullLogSink,
            timers: deps.timers ?? systemTimers,
            timeout: connection.timeout,
          }),
        ),
      }),
    );
  }
  // Installed always, so a child that selects it finds it; the binder adds it for a deferred tool.
  registry.install(createToolSearchExtension());
  registry.install(
    defineExtension({
      name: GATE_GUARD_EXTENSION,
      tools: EffectArray.map(CodingTools.tools ?? [], (tool) => gatedTool(tool, access)),
    }),
  );
  registry.install(
    defineExtension({
      ...createCodemodeExtension({ sandbox, models: false }),
      name: CODEMODE_EXTENSION,
    }),
  );
  registry.install(createRunsExtension(deps.session));
  // The child installs its tasks here, so the install order is the same in both graphs.
  installTasks?.(registry);
  registry.install(
    defineExtension({
      name: QUESTIONS_EXTENSION,
      tools: [askTool(deps.log ?? nullLogSink, access)],
    }),
  );
  return { registry, sandbox };
};

/**
 * The child's only task install: the run task (and, until the group coordinator
 * lands, the fanout task). The supervisor graph never calls this, so no host
 * path can execute a run.
 */
export const installRunTasks = (registry: Registry, deps: RunTaskDeps): DelegatesTasks => {
  const log = deps.log ?? nullLogSink;
  const access = SessionAccess.make(deps.session);
  const commitService = (): CommitService["Service"] => {
    const session = access.current()?.runtime;
    if (session === undefined) {
      throw new Error("The delegation runtime is not ready; start a session first.");
    }
    return CommitService.make(session.bridge);
  };
  const run = createRunTask(
    deps.admission,
    deps.skills,
    commitService,
    deps.mcpPresence ?? (() => undefined),
    log,
    deps.settle,
  );
  const fanout = createFanoutTask(deps.admission, run, commitService, deps.settle);
  registry.install(defineExtension({ name: RUN_TASK_EXTENSION, tasks: [run, fanout] }));
  return { run, fanout };
};
