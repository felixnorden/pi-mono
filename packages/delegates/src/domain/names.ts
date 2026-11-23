/** Names the package and durable's registry agree on. */
export const CODING_EXTENSION = "coding-tools";
export const GATE_GUARD_EXTENSION = "gate-guard";
/** Internal extension that registers the run task definition. */
export const RUN_TASK_EXTENSION = "delegates-runs";
/** The extension that renders a child's declared skills. */
export const SKILLS_EXTENSION = "skills";
/** Durable's code mode tool; selected with a definition's `codemode: "runs"`. */
export const CODEMODE_EXTENSION = "codemode";
/** The script-only run tools; selected beside `codemode` and never offered to the model. */
export const RUNS_EXTENSION = "runs";

/** The `runs` namespace's eight tools, in declaration order. */
export const RUN_TOOL_NAMES = [
  "launch",
  "launch_many",
  "lane",
  "steer",
  "stop",
  "status",
  "ref",
  "gate",
] as const;
export type RunToolName = (typeof RUN_TOOL_NAMES)[number];
