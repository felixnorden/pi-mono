/** Names the package and durable's registry agree on. */
export const CODING_EXTENSION = "coding-tools";
/**
 * The wrapper over the coding tools: a call may be refused by the path policy
 * before it ever parks on a gate, and a gated call parks until a decision.
 */
export const GATE_GUARD_EXTENSION = "gate-guard";
/** Internal extension that registers the run task definition. */
export const RUN_TASK_EXTENSION = "delegates-runs";
/** The extension that renders a child's declared skills. */
export const SKILLS_EXTENSION = "skills";
/** The extension that installs `ask`, so a child may put a question to the user. */
export const QUESTIONS_EXTENSION = "questions";
/** Durable's code mode tool; selected with a definition's `codemode: "runs"`. */
export const CODEMODE_EXTENSION = "codemode";
/** The script-only run tools; selected beside `codemode` and never offered to the model. */
export const RUNS_EXTENSION = "runs";
/**
 * Durable's tool-search extension; it installs `tool_search`, which loads a deferred tool into the
 * model's offer. A definition selects the extension, never the tool name.
 */
export const TOOL_SEARCH_EXTENSION = "tool-search";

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

/** The `questions` extension's tools, in declaration order. */
export const ASK_TOOL_NAMES = ["ask"] as const;
export type AskToolName = (typeof ASK_TOOL_NAMES)[number];
