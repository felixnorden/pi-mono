/* oxlint-disable effecttsgo/async-function -- each case awaits the promise-shaped session handle, as its sibling fixtures do */
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Record as EffectRecord, String as EffectString } from "effect";
import { join, makeTempDir, writeText } from "../../test-support/platform.ts";
import { openTestSession, runIn } from "../../test-support/seams.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { createCatalogue, defineAgent } from "./definitions.ts";
import { CODING_EXTENSION } from "./names.ts";
import type { LogFields, LogLevel, LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import type { ResolvedPolicy } from "../transport/contract.ts";
import { launch, type HostDefaults } from "./orchestration/launch.ts";

/**
 * The plan's manual gate, scripted: a stub model asks for a file, the delegated
 * tool call runs through the real registry, and the answer the run records is the
 * conversation's own record of what the model saw. This is the model-driven form
 * of "the refusal reaches the model as a tool result"; the spawned-child variant
 * runs against the local chat-completions stub in `test:node`
 * (`src/child/integration.test.ts`).
 */

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const reader = defineAgent({
  name: "journey-scout",
  role: "Read-only explorer",
  prompt: { role: "You explore the repository." },
  tools: ["read"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [] },
});

const sheller = defineAgent({
  name: "journey-builder",
  role: "Build agent",
  prompt: { role: "You build things." },
  tools: ["bash"],
  extensions: [CODING_EXTENSION],
  approval: { gates: [] },
});

const catalogue = createCatalogue([reader, sheller]);

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

/** One session whose graph carries the policy a claim would have resolved. */
const open = async (
  log: LogSink | undefined,
  toolCall: { readonly name: string; readonly arguments: Record<string, unknown> },
  policy: ResolvedPolicy,
) => {
  const sessionDir = await makeTempDir("delegates-journey-");
  // The stub answers the second generation with the tool result it received, so the
  // answer a run records is exactly what the model saw: a refusal, or a file's text.
  const source = stubHostSource({
    respond: ({ callNumber, messages }) =>
      callNumber === 1 ? { toolCall } : { text: toolTextOf(messages) },
  });
  const session = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(source),
    storage: new MemoryStorage(),
    policy,
    ...(log === undefined ? {} : { log }),
  });
  return { session, sessionDir };
};

const runOnce = (session: Awaited<ReturnType<typeof open>>["session"], agent: string) =>
  runIn(
    session,
    launch(
      { kind: "single", agent, task: "look" },
      { runtime: session, catalogue, host, waitMs: 5_000 },
    ),
  );

/** The text of every tool result the model received, in order. */
const toolTextOf = (messages: readonly Message[]): string =>
  EffectArray.join(
    EffectArray.map(
      EffectArray.filter(messages, (message) => message.role === "toolResult"),
      (message) =>
        EffectArray.join(
          EffectArray.map(EffectArray.isArray(message.content) ? message.content : [], (part) =>
            part.type === "text" ? part.text : "",
          ),
          "",
        ),
    ),
    "\n",
  );

const policyOf = (paths: {
  deny?: readonly string[];
  allow?: readonly string[];
}): ResolvedPolicy => ({
  env: "inherit",
  paths: { deny: paths.deny ?? [], allow: paths.allow ?? [] },
});

it("a refused read reaches the model as a tool result and writes one refusal line", async () => {
  const { sink, entries } = recordingSink();
  const opened = await open(
    sink,
    { name: "read", arguments: { path: "auth.json" } },
    policyOf({
      deny: ["/**/*.json"],
    }),
  );
  const { session, sessionDir } = opened;
  try {
    await writeText(join(sessionDir, "auth.json"), '{"key":"sk-live-journey-secret"}');
    const result = await runOnce(session, "journey-scout");

    assert.strictEqual(result.view.status, "answered");
    // The model saw the refusal sentence, and never the file's contents.
    assert.ok(EffectString.includes(result.text ?? "", "The path policy refuses"));
    assert.ok(EffectString.includes(result.text ?? "", "/**/*.json"));
    assert.ok(!EffectString.includes(result.text ?? "", "sk-live-journey-secret"));

    const refusals = EffectArray.filter(entries, (entry) => entry.code === "policy.refused");
    assert.strictEqual(refusals.length, 1);
    assert.strictEqual(refusals[0]?.level, "warn");
    assert.strictEqual(refusals[0]?.fields.tool, "read");
    assert.strictEqual(refusals[0]?.fields.reason, "path");
    // Not one field of the line carries the file's contents.
    const written = EffectArray.join(
      EffectArray.map(refusals, (entry) =>
        EffectArray.join(
          EffectArray.map(EffectRecord.values(entry.fields), (value) => String(value ?? "")),
          " ",
        ),
      ),
      " ",
    );
    assert.ok(!EffectString.includes(written, "sk-live-journey-secret"), written);
  } finally {
    await session.close();
  }
});

it("an ordinary file in the same policy answers with its contents", async () => {
  const opened = await open(
    undefined,
    { name: "read", arguments: { path: "notes.md" } },
    policyOf({
      deny: ["/**/*.json"],
    }),
  );
  const { session, sessionDir } = opened;
  try {
    await writeText(join(sessionDir, "notes.md"), "an ordinary file");
    const result = await runOnce(session, "journey-scout");

    assert.strictEqual(result.view.status, "answered");
    assert.ok(EffectString.includes(result.text ?? "", "an ordinary file"));
  } finally {
    await session.close();
  }
});

it("an allow entry opens the root a deny would refuse", async () => {
  const opened = await open(
    undefined,
    { name: "read", arguments: { path: "auth.json" } },
    // The allow root is the file itself: a narrow allow beats the broad deny.
    policyOf({ deny: ["/**/*.json"], allow: ["/**/auth.json"] }),
  );
  const { session, sessionDir } = opened;
  try {
    await writeText(join(sessionDir, "auth.json"), '{"key":"sk-allowed-journey"}');
    const result = await runOnce(session, "journey-scout");

    assert.strictEqual(result.view.status, "answered");
    assert.ok(EffectString.includes(result.text ?? "", "sk-allowed-journey"));
  } finally {
    await session.close();
  }
});

it("a bash child is bound by the OS sandbox, so the denied file does not reach it", async () => {
  const { sink, entries } = recordingSink();
  const opened = await open(
    sink,
    { name: "bash", arguments: { command: "cat auth.json" } },
    policyOf({ deny: ["/**/*.json"] }),
  );
  const { session, sessionDir } = opened;
  try {
    await writeText(join(sessionDir, "auth.json"), '{"key":"sk-bash-journey"}');
    const result = await runOnce(session, "journey-builder");

    assert.strictEqual(result.view.status, "answered");
    assert.ok(!EffectString.includes(result.text ?? "", "sk-bash-journey"));
    assert.deepStrictEqual(
      EffectArray.filter(entries, (entry) => entry.code === "policy.refused"),
      [],
    );
  } finally {
    await session.close();
  }
});
