/* oxlint-disable effecttsgo/async-function -- the tool call is a promise-shaped host API, and the helpers keep it as one */
import type { ToolExecutionApi, ToolExecutionResult, ToolPark } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Array as EffectArray, Option } from "effect";
import { GATE_GUARD_EXTENSION } from "../src/domain/names.ts";
import type { SessionRuntime } from "../src/runtime/session.ts";

/**
 * The three helpers a delegated tool call needs in a fixture: the guarded tool as
 * the child's registry holds it, the api the wrapper and the coding tools read, and
 * the text of a result in either shape. `src/child/graph.test.ts` and
 * `scripts/policy-check.ts` both drive a tool through them, so the double lives here
 * once.
 */

/** The one wrapper the delegated tools pass through, found by tool name. */
export const guardedToolOf = (runtime: SessionRuntime, name: string) => {
  const extension = runtime.registry.snapshot().extension(GATE_GUARD_EXTENSION);
  const tool = EffectArray.findFirst(extension?.tools ?? [], (entry) => entry.name === name);
  if (Option.isNone(tool)) throw new Error(`the child's registry carries no guarded ${name}`);
  return tool.value;
};

/** One tool call's api: the members a policy decision, a read, a rule match and bash use. */
export const callingApi = (cwd: string): ToolExecutionApi => {
  const streamed: string[] = [];
  return {
    conversationId: 1,
    env: new NodeExecutionEnv({ cwd }),
    output: (text: string) => {
      streamed.push(text);
    },
    // The harness keeps a retained window; a fixture keeps everything it streamed.
    retainedOutput: () => ({ text: EffectArray.join(streamed, ""), truncated: false }),
    diagnostic: () => {},
    snapshot: async () => ({ runId: "run-1", approval: { gates: [] } }),
  } as unknown as ToolExecutionApi;
};

/** A result's text: a bash result carries `structuredOutput`, a read carries `output` parts. */
export const resultText = (result: ToolExecutionResult | ToolPark): string => {
  const structured = (result as { readonly structuredOutput?: { readonly output?: unknown } })
    .structuredOutput;
  if (typeof structured?.output === "string") return structured.output;
  return "output" in result && result.output !== undefined
    ? EffectArray.join(
        EffectArray.map(result.output, (part: { readonly type: string; readonly text?: string }) =>
          part.type === "text" ? (part.text ?? "") : "",
        ),
        "",
      )
    : "";
};
