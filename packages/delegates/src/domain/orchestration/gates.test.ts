/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/global-timers -- these waits run on real timers because they wait on a Promise-shaped host double, never on the test Clock */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  Array as EffectArray,
  DateTime,
  Effect,
  Option,
  Record as EffectRecord,
  Ref,
  Schema,
  String as EffectString,
} from "effect";
import { join, makeTempDir, realPath, writeText } from "../../../test-support/platform.ts";
import { rejects } from "../../../test-support/assertions.ts";
import { ruleCallArbitrary, ruleListArbitrary } from "../../../test-support/arbitraries.ts";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "../definitions.ts";
import { CODING_EXTENSION } from "../names.ts";
import { launch, type HostDefaults } from "./launch.ts";
import { control } from "./control.ts";
import {
  DAY_MS,
  decideGate,
  GateAlreadyDecided,
  GateDoc,
  GateIndexDoc,
  gateKey,
  gateRecords,
  gatedTool,
  guardedTool,
  matchRule,
  pendingGates,
  type GateRecord,
} from "./gates.ts";
import { RunDoc } from "../run-records.ts";
import { viewRun } from "../view.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { SessionAccess } from "../../runtime/access.ts";
import { HarnessFailure } from "../../runtime/bridge.ts";
import type { HandleAccessor } from "../../runtime/handle.ts";
import { countingHarness, failingCommitHarness } from "../../../test-support/counting-runtime.ts";
import { type SessionIdentity } from "../../runtime/session.ts";
import type { LogSink } from "../../runtime/log.ts";
import { openTestSession, runIn } from "../../../test-support/seams.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const deployer = defineAgent({
  name: "deployer",
  role: "Deploy agent",
  prompt: { role: "You deploy things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "deploy", tools: ["bash"], match: "deploy" }] },
});

const releaser = defineAgent({
  name: "releaser",
  role: "Release agent",
  prompt: { role: "You release things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "release", tools: ["bash"] }] },
});

const catalogue = createCatalogue([deployer, releaser]);

const identityFor = async (): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-gates-");
  return { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

/** The wall clock in epoch millis: these waits need a real deadline. */
const nowMillis = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe());

const openRuntime = async (
  toolCall: boolean,
  now?: () => number,
): Promise<Awaited<ReturnType<typeof openTestSession>>> =>
  openTestSession({
    identity: await identityFor(),
    models: new HostModelAdapter(
      stubHostSource({
        text: "deployed",
        ...(toolCall ? { toolCall: { name: "bash", arguments: { command: "echo deploy" } } } : {}),
      }),
    ),
    ...(now === undefined ? {} : { now }),
  });

const parkedRun = async (runtime: Awaited<ReturnType<typeof openTestSession>>) => {
  const result = await runIn(
    runtime,
    launch(
      { kind: "single", agent: "deployer", task: "deploy it" },
      { runtime, catalogue, host, waitMs: 10_000 },
    ),
  );
  return result.view;
};

it("a gated call parks and commits a pending gate", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    assert.strictEqual(view.status, "waiting");
    assert.deepStrictEqual(view.gates, ["deploy"]);

    const key = gateKey(view.runId, "deploy");
    const record = await runtime.snapshot(GateDoc, key);
    assert.strictEqual(record?.status, "pending");
    assert.strictEqual(record?.gate, "deploy");
    assert.strictEqual(record?.tool, "bash");
    assert.notStrictEqual(record?.taskId, null);

    const doc = await runtime.snapshot(RunDoc, view.runId);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    const parkedResult = Option.getOrUndefined(
      EffectArray.findFirst(context.messages, (message) => message.role === "toolResult"),
    );
    const parkedText = EffectArray.join(
      EffectArray.map(parkedResult?.content ?? [], (part) =>
        part.type === "text" ? part.text : "",
      ),
      "",
    );
    assert.ok(!EffectString.includes(parkedText, "deploy\n"), parkedText);
    assert.ok(
      EffectString.includes(parkedText, "unavailable") || parkedText.length === 0,
      parkedText,
    );
  } finally {
    await runtime.close();
  }
});

it("an approval commits once and the call runs", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const approved = await runIn(
      runtime,
      control(
        { action: "approve", run: view.runId, gate: "deploy" },
        {
          runtime,
          wait: { policy: "settle", waitMs: 10_000 },
        },
      ),
    );
    assert.strictEqual(approved.view!.status, "answered");
    assert.strictEqual(approved.view!.children[0]?.answer, "deployed");

    const record = await runtime.snapshot(GateDoc, gateKey(view.runId, "deploy"));
    assert.strictEqual(record?.status, "approved");
    assert.strictEqual(record?.decidedBy?.sessionId, "s-1");

    await rejects(
      runIn(
        runtime,
        control(
          { action: "approve", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
      ),
      (error: unknown) =>
        error instanceof Error && EffectString.includes(error.message, "approved"),
    );
  } finally {
    await runtime.close();
  }
});

it("two concurrent approvals commit one decision", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const outcomes = await Promise.allSettled([
      runIn(
        runtime,
        control(
          { action: "approve", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      runIn(
        runtime,
        control(
          { action: "approve", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
    ]);
    const fulfilled = EffectArray.filter(outcomes, (outcome) => outcome.status === "fulfilled");
    const rejected = EffectArray.filter(outcomes, (outcome) => outcome.status === "rejected");
    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    const loser = rejected[0];
    assert.ok(loser?.status === "rejected" && Schema.is(GateAlreadyDecided)(loser.reason));

    const record = await runtime.snapshot(GateDoc, gateKey(view.runId, "deploy"));
    assert.strictEqual(record?.status, "approved");
  } finally {
    await runtime.close();
  }
});

it("a concurrent approval and denial keep exactly one decision", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const outcomes = await Promise.allSettled([
      runIn(
        runtime,
        control(
          { action: "approve", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
      runIn(
        runtime,
        control(
          { action: "deny", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 10_000 } },
        ),
      ),
    ]);
    const fulfilled = EffectArray.filter(outcomes, (outcome) => outcome.status === "fulfilled");
    const rejected = EffectArray.filter(outcomes, (outcome) => outcome.status === "rejected");
    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    const loser = rejected[0];
    assert.ok(loser?.status === "rejected" && Schema.is(GateAlreadyDecided)(loser.reason));

    const record = await runtime.snapshot(GateDoc, gateKey(view.runId, "deploy"));
    assert.ok(
      record?.status === "approved" || record?.status === "denied",
      record?.status ?? "missing",
    );
    assert.strictEqual(record?.decision, record?.status === "approved" ? "approve" : "deny");
  } finally {
    await runtime.close();
  }
});

it("a denial ends the call blocked and does not run the tool", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const denied = await runIn(
      runtime,
      control(
        { action: "deny", run: view.runId, gate: "deploy" },
        {
          runtime,
          wait: { policy: "settle", waitMs: 10_000 },
        },
      ),
    );
    assert.strictEqual(denied.view!.status, "answered");
    const record = await runtime.snapshot(GateDoc, gateKey(view.runId, "deploy"));
    assert.strictEqual(record?.status, "denied");

    const doc = await runtime.snapshot(RunDoc, view.runId);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    const toolResult = Option.getOrUndefined(
      EffectArray.findFirst(context.messages, (message) => message.role === "toolResult"),
    );
    const text = EffectArray.join(
      EffectArray.map(toolResult?.content ?? [], (part) => (part.type === "text" ? part.text : "")),
      "",
    );
    assert.ok(EffectString.includes(text, "denied"), text);
  } finally {
    await runtime.close();
  }
});
it("the rule only matches its own commands", () => {
  const rules = deployer.approval.gates;
  assert.ok(matchRule(rules, "bash", { command: "echo deploy" }) !== undefined);
  assert.strictEqual(matchRule(rules, "bash", { command: "ls" }), undefined);
  assert.strictEqual(matchRule(rules, "bash", { command: "Deploy prod" }), undefined);
  assert.strictEqual(matchRule(rules, "read", { command: "echo deploy" }), undefined);
});

it.prop(
  "a rule matches exactly its tool and its substring",
  { rules: ruleListArbitrary, call: ruleCallArbitrary },
  ({ rules, call }) => {
    const matched = matchRule(rules, call.tool, { command: call.command });
    const expected = Option.getOrUndefined(
      EffectArray.findFirst(
        rules,
        (rule) =>
          rule.tools.includes(call.tool) &&
          (rule.match === undefined ||
            (call.tool === "bash" && EffectString.includes(call.command, rule.match))),
      ),
    );
    assert.deepStrictEqual(matched, expected);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("expiry ends the call blocked", async () => {
  const committed: GateRecord[] = [];
  const runtime = await openTestSession({
    identity: await identityFor(),
    models: new HostModelAdapter(stubHostSource()),
  });
  const access = SessionAccess.make(Ref.makeUnsafe<HandleAccessor | undefined>(runtime.handle));
  const fakeTool = {
    name: "bash",
    parameters: {},
    execute: async () => ({ output: [{ type: "text", text: "ran" }] }),
  } as unknown as Parameters<typeof gatedTool>[0];
  const pending: GateRecord = {
    runId: "run-1",
    gate: "deploy",
    status: "pending",
    tool: "bash",
    taskId: 7,
    taskIds: [7],
    childRunIds: [],
    requestedAt: 0,
    deadline: 10,
    decision: null,
    decidedBy: null,
    reason: null,
  };
  const api = {
    conversationId: 1,
    taskId: 7,
    now: () => 100,
    memo: async () => 10,
    snapshot: async (token: { readonly definition: { readonly kind: string } }) =>
      token.definition.kind === "delegates.toolkit"
        ? { runId: "run-1", approval: deployer.approval }
        : pending,
    commit: async (change: (tx: unknown) => unknown) => {
      const doc = { ...pending };
      const tx = { doc: async () => doc };
      await change(tx);
      committed.push(doc as GateRecord);
    },
  };
  try {
    const result = await (
      gatedTool(fakeTool, access).execute as unknown as (
        args: unknown,
        api: unknown,
        context: unknown,
      ) => Promise<{ readonly output: readonly { readonly text?: string }[] }>
    )({ command: "echo deploy" }, api, BACKGROUND_CONTEXT);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(result.output[0]?.text?.includes("expired"), result.output[0]?.text ?? "");
    assert.strictEqual(committed[0]?.status, "expired");
  } finally {
    await runtime.close();
  }
});

it("an approval through the handle commits one decision and the second is refused", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const approved = await runIn(
      runtime,
      decideGate({ run: view.runId, gate: "deploy", decision: "approve" }, runtime),
    );
    assert.strictEqual(approved.record.status, "approved");
    assert.strictEqual(approved.deliveredTaskIds.length, 1);
    assert.strictEqual(approved.endedTaskIds.length, 0);

    await rejects(
      runIn(runtime, decideGate({ run: view.runId, gate: "deploy", decision: "approve" }, runtime)),
      (error: unknown) => Schema.is(GateAlreadyDecided)(error),
    );
  } finally {
    await runtime.close();
  }
});

it("the decision commit writes the document its callback read", async () => {
  const runtime = await openTestSession({
    identity: await identityFor(),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const key = gateKey("run:committed", "deploy");
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(GateDoc, key, { runId: "run:committed", gate: "deploy" });
      doc.status = "pending";
    }, BACKGROUND_CONTEXT);

    const decided = await runIn(
      runtime,
      decideGate({ run: "run:committed", gate: "deploy", decision: "approve" }, runtime),
    );
    assert.strictEqual(decided.record.decision, "approve");

    const record = await runtime.snapshot(GateDoc, key);
    assert.strictEqual(record?.status, "approved");
    assert.strictEqual(record?.decision, "approve");
  } finally {
    await runtime.close();
  }
});

it("a rejected gate commit arrives as HarnessFailure on the effect channel", async () => {
  const runtime = await openTestSession(
    {
      identity: await identityFor(),
      models: new HostModelAdapter(stubHostSource()),
    },
    { harness: failingCommitHarness().layer },
  );
  try {
    const key = gateKey("run:rejected", "deploy");
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(GateDoc, key, { runId: "run:rejected", gate: "deploy" });
      doc.status = "pending";
    }, BACKGROUND_CONTEXT);

    const failure = await Effect.runPromise(
      runtime.handle
        .run(decideGate({ run: "run:rejected", gate: "deploy", decision: "approve" }, runtime))
        .pipe(Effect.flip),
    );
    assert.ok(Schema.is(HarnessFailure)(failure), `expected HarnessFailure, got ${failure._tag}`);
    assert.strictEqual(failure._tag, "HarnessFailure");
  } finally {
    await runtime.close();
  }
});

it("pending gates are visible from the view", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const gates = await runIn(runtime, pendingGates());
    assert.strictEqual(gates.length, 1);
    assert.strictEqual(gates[0]?.runId, view.runId);
    assert.strictEqual(gates[0]?.gate, "deploy");
    const viewed = await runIn(runtime, viewRun(view.runId, runtime));
    assert.deepStrictEqual(viewed.gates, ["deploy"]);
  } finally {
    await runtime.close();
  }
});
it("the gate deadline reads the injected clock", async () => {
  const start = nowMillis() + 60 * 60 * 1000;
  let clock = start;
  const runtime = await openRuntime(true, () => clock);
  try {
    const view = await parkedRun(runtime);
    const key = gateKey(view.runId, "deploy");
    const record = await runtime.snapshot(GateDoc, key);
    assert.strictEqual(record?.requestedAt, start);
    assert.strictEqual(record?.deadline, start + DAY_MS);

    clock = start + DAY_MS;
    await rejects(
      runIn(
        runtime,
        control(
          { action: "approve", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
      ),
      (error: unknown) => error instanceof Error && EffectString.includes(error.message, "expired"),
    );
    const expired = await runtime.snapshot(GateDoc, key);
    assert.strictEqual(expired?.status, "expired");
    assert.strictEqual(expired?.reason, "deadline");
  } finally {
    await runtime.close();
  }
});

it("a decision after the gate deadline is refused", async () => {
  const runtime = await openRuntime(true);
  try {
    const view = await parkedRun(runtime);
    const key = gateKey(view.runId, "deploy");
    await runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(GateDoc, key, { runId: view.runId, gate: "deploy" });
      doc.deadline = nowMillis() - 1;
    }, BACKGROUND_CONTEXT);

    await rejects(
      runIn(
        runtime,
        control(
          { action: "approve", run: view.runId, gate: "deploy" },
          { runtime, wait: { policy: "settle", waitMs: 1_000 } },
        ),
      ),
      (error: unknown) => error instanceof Error && EffectString.includes(error.message, "expired"),
    );
    const record = await runtime.snapshot(GateDoc, key);
    assert.strictEqual(record?.status, "expired");
  } finally {
    await runtime.close();
  }
});
it("a denial without an answer ends the run denied", async () => {
  const runtime = await openTestSession({
    identity: await identityFor(),
    models: new HostModelAdapter(
      stubHostSource({
        failAt: [2],
        toolCall: { name: "bash", arguments: { command: "echo deploy" } },
      }),
    ),
  });
  try {
    const view = await parkedRun(runtime);
    const denied = await runIn(
      runtime,
      control(
        { action: "deny", run: view.runId, gate: "deploy" },
        { runtime, wait: { policy: "settle", waitMs: 10_000 } },
      ),
    );
    assert.strictEqual(denied.view!.status, "denied");
    assert.strictEqual(denied.view!.answer, null);
  } finally {
    await runtime.close();
  }
});

it("a gate query ignores other runs' keys", async () => {
  const counted = countingHarness();
  const runtime = await openTestSession(
    {
      identity: await identityFor(),
      models: new HostModelAdapter(stubHostSource()),
    },
    { harness: counted.layer },
  );
  try {
    const seeds = [
      { key: gateKey("run:a", "approve-deploy"), runId: "run:a", gate: "approve-deploy" },
      { key: gateKey("run:b", "approve-release"), runId: "run:b", gate: "approve-release" },
    ];
    await runtime.harness.commit(async (tx) => {
      const index = await tx.doc(GateIndexDoc);
      for (const seed of seeds) {
        const doc = await tx.doc(GateDoc, seed.key, { runId: seed.runId, gate: seed.gate });
        doc.status = "pending";
        index.keys.push(seed.key);
      }
    }, BACKGROUND_CONTEXT);

    const records = await runIn(runtime, gateRecords("run:a"));
    assert.deepStrictEqual(
      EffectArray.map(records, (record) => record.gate),
      ["approve-deploy"],
    );
    assert.strictEqual(counted.count("delegates.gate", seeds[1]!.key), 0);
  } finally {
    await runtime.close();
  }
});

/** The agent whose every `read` a gate would park, so the policy's order is visible. */
const reader = defineAgent({
  name: "reader",
  role: "Read-only",
  prompt: { role: "You read one file." },
  tools: ["read"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [{ name: "read-gate", tools: ["read"] }] },
});

it("a policy-refused call does not park and writes no gate row", async () => {
  const sessionDir = await makeTempDir("delegates-gates-policy-");
  const secretPath = join(sessionDir, "auth.json");
  await writeText(secretPath, '{"key":"sk-live-policy-secret"}');
  // The supervisor hands the registry a canonical pair; a lexical root would compare
  // a different text than the kernel reports (D11, D31).
  const denyRoot = await realPath(secretPath);
  const lines: { readonly code: string; readonly fields?: Record<string, unknown> }[] = [];
  const log: LogSink = {
    write: (_level, code, fields) => {
      lines.push(fields === undefined ? { code } : { code, fields });
    },
  };
  const runtime = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(
      stubHostSource({
        text: "done",
        toolCall: { name: "read", arguments: { path: secretPath } },
      }),
    ),
    log,
    // The refused path is a root of its own: nothing about the toolkit decides here.
    policy: { env: "inherit", paths: { deny: [denyRoot], allow: [] } },
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "single", agent: "reader", task: "read the file" },
        { runtime, catalogue: createCatalogue([reader]), host, waitMs: 10_000 },
      ),
    );
    // Policy before gate: the call returns a blocked result, so the run answers
    // instead of parking, and no gate row exists (D1).
    assert.strictEqual(result.view.status, "answered");
    assert.deepStrictEqual(result.view.gates, []);
    assert.strictEqual(
      await runtime.snapshot(GateDoc, gateKey(result.view.runId, "read-gate")),
      undefined,
    );

    // One line, and no line carries the file's text (D5, D20).
    const refused = EffectArray.filter(lines, (line) => line.code === "policy.refused");
    assert.strictEqual(refused.length, 1);
    assert.strictEqual(refused[0]?.fields?.rule, denyRoot);
    assert.strictEqual(refused[0]?.fields?.tool, "read");
    assert.strictEqual(refused[0]?.fields?.reason, "path");
    for (const line of lines) {
      for (const value of EffectRecord.values(line.fields ?? {})) {
        assert.ok(!EffectString.includes(String(value), "sk-live-policy-secret"));
      }
    }

    // The model sees the refusal text, never the contents.
    const doc = await runtime.snapshot(RunDoc, result.view.runId);
    const conversation = await runtime.harness.conversation(
      doc!.childConversationId as never,
      BACKGROUND_CONTEXT,
    );
    const context = await conversation!.context(BACKGROUND_CONTEXT);
    const toolResult = Option.getOrUndefined(
      EffectArray.findFirst(context.messages, (message) => message.role === "toolResult"),
    );
    const text = EffectArray.join(
      EffectArray.map(toolResult?.content ?? [], (part) => (part.type === "text" ? part.text : "")),
      "",
    );
    assert.ok(EffectString.includes(text, "path policy"), text);
    assert.ok(!EffectString.includes(text, "sk-live-policy-secret"), text);
  } finally {
    await runtime.close();
  }
});

it("a guarded call with no execution env is refused, never resolved elsewhere", async () => {
  const lines: { readonly code: string; readonly fields?: Record<string, unknown> }[] = [];
  const access = SessionAccess.make(Ref.makeUnsafe<HandleAccessor | undefined>(undefined));
  const fakeTool = {
    name: "read",
    parameters: {},
    execute: async () => ({ output: [{ type: "text", text: "ran" }] }),
  } as unknown as Parameters<typeof gatedTool>[0];
  const api = {
    conversationId: 1,
    // No `env`: the process's own directory is not the base the tool would open.
    snapshot: async () => ({ runId: "run-1", approval: reader.approval }),
  } as unknown as ToolExecutionApi;
  // A snapshot that names no run at all, as a call outside a toolkit doc sees it.
  const bare = {
    conversationId: 1,
    snapshot: async () => undefined,
  } as unknown as ToolExecutionApi;
  type Outcome = {
    readonly isError?: boolean;
    readonly output: readonly { readonly text?: string }[];
  };

  const guard = guardedTool(fakeTool, {
    access,
    policy: { env: "inherit", paths: { deny: ["/**/*.json"], allow: [] } },
    log: {
      write: (_level, code, fields) => {
        lines.push(fields === undefined ? { code } : { code, fields });
      },
    },
    refusalText: () => "refused",
  });
  const result = (await guard.execute({ path: "auth.json" }, api, BACKGROUND_CONTEXT)) as Outcome;
  assert.strictEqual(result.isError, true);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0]?.code, "policy.refused");
  assert.strictEqual(lines[0]?.fields?.rule, "unresolved");
  assert.strictEqual(lines[0]?.fields?.reason, "path");
  assert.strictEqual(lines[0]?.fields?.runId, "run-1");
  assert.strictEqual(result.output[0]?.text, "refused");

  // A snapshot that names no run omits the field: an empty `runId` would say a run
  // exists and then name nothing (D20).
  const bareResult = (await guard.execute(
    { path: "auth.json" },
    bare,
    BACKGROUND_CONTEXT,
  )) as Outcome;
  assert.strictEqual(bareResult.isError, true);
  assert.strictEqual(lines.length, 2);
  assert.ok(
    !("runId" in (lines[1]?.fields ?? {})),
    EffectArray.join(EffectRecord.keys(lines[1]?.fields ?? {}), ","),
  );
});
