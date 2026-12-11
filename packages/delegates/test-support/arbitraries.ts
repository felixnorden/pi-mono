import { textFrom } from "@ftrdotdev/pi-test-kit";
import { Array as EffectArray, Arbitrary, Schema, String as EffectString } from "effect";
import type { AgentDefinition } from "../src/domain/definitions.ts";
import { ApprovalRule } from "../src/domain/toolkit.ts";
import type { SingleRequest } from "../src/domain/orchestration/launch.ts";

const ALNUM = EffectString.split("abcdefghijklmnopqrstuvwxyz0123456789-_", "");

/** A session id: enough shape to prove session scoping, never a path. */
export const sessionIdArbitrary = textFrom(ALNUM, { minLength: 1, maxLength: 24 });

/** A generation token: the spawn identity's own marker, never a credential. */
export const generationTokenArbitrary = textFrom(ALNUM, { minLength: 1, maxLength: 16 });

const agentSchema = Schema.String.check(Schema.isMaxLength(12));
const taskSchema = Schema.String.check(Schema.isMaxLength(40));

/** A launch request with the real `SingleRequest` type. */
export const singleRequestArbitrary: Arbitrary.Arbitrary<SingleRequest> = Arbitrary.map(
  Arbitrary.schema(Schema.Struct({ agent: agentSchema, task: taskSchema })),
  ({ agent, task }) => ({ kind: "single" as const, agent, task }),
);

export const approvalRuleArbitrary: Arbitrary.Arbitrary<ApprovalRule> =
  Arbitrary.schema(ApprovalRule);

const TOOL_NAMES = ["read", "bash", "write", "edit", "grep"] as const;

const pairSchema = Schema.Struct({
  name: agentSchema,
  role: agentSchema,
  extensions: Schema.Array(agentSchema),
  tools: Schema.Array(Schema.Literals(TOOL_NAMES)),
  rules: Schema.Array(ApprovalRule),
  inlineRole: agentSchema,
  inlineTools: Schema.Array(Schema.Literals(TOOL_NAMES)),
});

export const presetListArbitrary: Arbitrary.Arbitrary<readonly AgentDefinition[]> = Arbitrary.map(
  Arbitrary.schema(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMaxLength(10)),
        role: Schema.String.check(Schema.isMaxLength(12)),
        tools: Schema.Array(Schema.Literals(TOOL_NAMES)),
      }),
    ).check(Schema.isMaxLength(8)),
  ),
  (entries) =>
    EffectArray.map(entries, ({ name, role, tools }) => ({
      name,
      role,
      prompt: { role },
      tools: [...new Set(tools)],
      extensions: [],
      approval: { gates: [] },
    })),
);

export const definitionPairArbitrary: Arbitrary.Arbitrary<{
  readonly registered: AgentDefinition;
  readonly inline: AgentDefinition;
}> = Arbitrary.map(
  Arbitrary.schema(pairSchema),
  ({ name, role, extensions, tools, rules, inlineRole, inlineTools }) => ({
    registered: {
      name,
      role,
      prompt: { role },
      tools: [...new Set(tools)],
      extensions: [...new Set(extensions)],
      approval: { gates: rules },
    },
    inline: {
      name,
      role: inlineRole,
      prompt: { role: inlineRole },
      tools: [...new Set(inlineTools)],
      extensions: [],
      approval: { gates: [] },
    },
  }),
);

const taskStateSchema = Schema.Struct({
  status: Schema.Literals(["pending", "running", "waiting", "sleeping", "completing", "terminal"]),
  signals: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  outcome: Schema.Literals([
    "none",
    "completed_answered",
    "completed_failed",
    "completed_denied",
    "completed_stopped",
    "aborted",
    "failed",
    "faulted",
    "orphaned",
  ]),
});
export const taskStateArbitrary = Arbitrary.schema(taskStateSchema);
export type TaskStateSample = typeof taskStateSchema.Type;

const dispositionSchema = Schema.Literals([
  "accepted",
  "changes_requested",
  "rejected",
  "inconclusive",
]);
export const dispositionArbitrary = Arbitrary.schema(dispositionSchema);
export const noteArbitrary = Arbitrary.schema(Schema.String.check(Schema.isMaxLength(20)));
export const dispositionsArbitrary = Arbitrary.schema(
  Schema.Array(dispositionSchema).check(Schema.isMaxLength(5)).check(Schema.isMinLength(1)),
);
export const freeTextArbitrary = Arbitrary.schema(Schema.String.check(Schema.isMaxLength(30)));

export const attemptListArbitrary = Arbitrary.schema(
  Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))).check(
    Schema.isMaxLength(8),
  ),
);

const gateTools = Schema.Literals(["bash", "read", "write"]);
export const ruleListArbitrary = Arbitrary.schema(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tools: Schema.Array(gateTools),
      match: Schema.optional(Schema.String),
    }),
  ).check(Schema.isMaxLength(3)),
);
export const ruleCallArbitrary = Arbitrary.schema(
  Schema.Struct({ tool: gateTools, command: Schema.String }),
);

export const capArbitrary = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
);
