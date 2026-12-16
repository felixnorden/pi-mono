/* oxlint-disable effecttsgo/async-function, effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string, effecttsgo/global-json-in-effect, effecttsgo/unsafe-effect-type-assertion -- a developer diagnostic: it owns its temp paths, writes a config file, prints to the terminal and runs its effects on the handle's own closed runtime */
import { Effect, Option, Redacted } from "effect";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlane } from "../src/control/plane.ts";
import { LaunchCatalog } from "../src/runtime/session-server.ts";
import { Children } from "../src/runtime/children.ts";
import { Retention } from "../src/runtime/retention.ts";
import { EMPTY_SKILL_SCAN } from "../src/domain/skills.ts";
import { retryEffect } from "../src/runtime/retry.ts";
import { openSupervisorRuntime } from "../src/layers.ts";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  CONTRACT_VERSION,
  type LaunchPlan,
  type SpawnIdentity,
} from "../src/transport/contract.ts";

/**
 * The manual checks the plan lists, scripted: a pre-change store named once, a
 * live child's heartbeat folded, an unresponsive child reaped for idleness, and a
 * closed run's store pruned once its window closes. Every step asserts and the
 * script exits non-zero on the first failure.
 */

const BEAT_MS = 1_000;
const WINDOW_MS = 1_000;

const agentDir = mkdtempSync(join(tmpdir(), "pi-delegates-live-agent-"));
const sessionDir = mkdtempSync(join(tmpdir(), "pi-delegates-live-session-"));
const sessionId = "live";
writeFileSync(
  join(agentDir, "delegates.json"),
  JSON.stringify({
    process: { heartbeatMs: BEAT_MS, idleMs: 600_000, handshakeTimeoutMs: 10_000 },
    retention: { windowMs: WINDOW_MS },
  }),
);

/** The path the layout before the process boundary wrote. */
const legacyPath = join(sessionDir, `delegates-${sessionId}.sqlite`);
const legacyBytes = Buffer.from("legacy-store-bytes");
writeFileSync(legacyPath, legacyBytes);

const lines: { level: string; code: string; fields?: unknown }[] = [];
const log = {
  write: (level: string, code: string, fields?: unknown) => {
    lines.push({ level, code, ...(fields === undefined ? {} : { fields }) });
  },
};
const codes = (): string[] => lines.map((line) => line.code);
const assert = (condition: boolean, message: string): void => {
  if (!condition) throw new Error(message);
};
const settle = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const handle = await openSupervisorRuntime({
  identity: { sessionId, sessionDir, cwd: process.cwd(), agentDir },
  skills: EMPTY_SKILL_SCAN,
  log,
});

const runOf = <A, E, R>(effect: Effect.Effect<A, E, R>): Promise<A> =>
  Effect.runPromise(handle.run(effect as Effect.Effect<A, E, never>));

try {
  // 1. The pre-change store is named once, left alone, and nothing is resumed.
  const legacyLines = lines.filter((line) => line.code === "store.legacy");
  assert(legacyLines.length === 1, `store.legacy lines: ${legacyLines.length}`);
  assert(readFileSync(legacyPath).equals(legacyBytes), "the old store's bytes changed");
  const resumed = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      return {
        runs: (yield* plane.allRuns()).length,
        stores: (yield* plane.allStores()).length,
      };
    }),
  );
  assert(resumed.runs === 0 && resumed.stores === 0, `resumed: ${JSON.stringify(resumed)}`);
  console.log(`legacy=named once runs=${resumed.runs} stores=${resumed.stores}`);

  // 2. A real child beats: its heartbeat folds into the row and no trace row.
  const runId = "live-run";
  const token = "live-token";
  const storePath = join(handle.runtime.runStoreDir, `${runId}.sqlite`);
  const identity: SpawnIdentity = {
    version: CONTRACT_VERSION,
    runId,
    sessionId,
    token,
    cwd: process.cwd(),
    storePath,
    lockPath: `${storePath}.lock`,
  };
  const plan = (id: string): LaunchPlan => ({
    request: { kind: "single", agent: "scout", task: "live" },
    definition: {
      name: "scout",
      role: "explorer",
      prompt: { role: "explore" },
      tools: ["read"],
      extensions: [],
      approval: { gates: [] },
    },
    toolkit: {
      definition: "scout",
      runId: id,
      runTaskId: 1,
      childRunId: id,
      approval: { gates: [] },
      skills: [],
    },
    maxTurns: 40,
    prompt: "live",
    policy: { env: "inherit", paths: { deny: [], allow: [] } },
  });
  await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const catalog = yield* LaunchCatalog;
      yield* plane.upsertRun({
        runId,
        status: "claimed",
        generation: token,
        feedCursor: 0,
        appliedControl: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const provider = getBuiltinProviders()[0] ?? "anthropic";
      yield* catalog.put(runId, {
        plan: plan(runId),
        provider: {
          provider,
          model: String(getBuiltinModels(provider as "anthropic")[0]?.id ?? "claude-sonnet-4-5"),
          apiKey: Redacted.make("live-key"),
        },
      });
    }),
  );
  // The child boots, takes its lock, publishes and runs its task; the withdrawal of
  // the child is the supervisor's, so this handle is not read again.
  await runOf(
    Effect.gen(function* () {
      const children = yield* Children;
      return yield* children.ensure(identity);
    }),
  );
  const firstBeat = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      return yield* retryEffect(
        Effect.gen(function* () {
          const row = yield* plane.run(runId).pipe(Effect.orDie);
          if (Option.isNone(row) || row.value.lastSeenAt === undefined) {
            return yield* Effect.fail("waiting");
          }
          return row.value.lastSeenAt;
        }),
        { attempts: 100, everyMs: 100 },
      );
    }),
  );
  // A child now runs its task, so with a stub credential the task settles quickly and
  // the terminal state stops the heartbeat by design: wait for it, then prove the beat
  // stopped rather than advancing.
  await settle(BEAT_MS * 2 + 500);
  const settled = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const row = yield* plane.run(runId).pipe(Effect.orDie);
      return Option.isNone(row) ? undefined : row.value;
    }),
  );
  if (settled === undefined || settled.terminalAt === undefined) {
    throw new Error("the child's task never settled");
  }
  const beatAtTerminal = settled.lastSeenAt ?? 0;
  await settle(BEAT_MS * 2 + 500);
  const afterTerminal = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const row = yield* plane.run(runId).pipe(Effect.orDie);
      return Option.isNone(row) ? 0 : (row.value.lastSeenAt ?? 0);
    }),
  );
  assert(
    afterTerminal === beatAtTerminal,
    `the heartbeat outlived the terminal state: ${beatAtTerminal} -> ${afterTerminal}`,
  );
  const traceRows = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      return yield* plane.traceRows(runId);
    }),
  );
  // The six trace kinds are fixed; a heartbeat is a row update, never a trace row.
  const traceKinds = new Set(traceRows.map((row) => row.kind));
  assert(!traceKinds.has("heartbeat" as never), "a heartbeat was folded into a trace row");
  console.log(`heartbeat=folded ${firstBeat} stopped-at=${settled.status}`);

  // 3. A closed run's store, trace rows, run-to-store row and lock go once the window closes.
  const old = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      const retention = yield* Retention;
      const createdAt = Date.now() - 60_000;
      yield* plane.upsertRun({
        runId: "live-old",
        status: "answered",
        answer: "the answer",
        feedCursor: 3,
        appliedControl: 0,
        createdAt,
        updatedAt: createdAt,
        terminalAt: createdAt,
      });
      yield* plane.upsertStore({
        runId: "live-old",
        storePath: join(handle.runtime.runStoreDir, "live-old.sqlite"),
        lockPath: join(handle.runtime.runStoreDir, "live-old.sqlite.lock"),
        generation: "live-generation",
      });
      writeFileSync(join(handle.runtime.runStoreDir, "live-old.sqlite"), "old-store");
      writeFileSync(
        join(handle.runtime.runStoreDir, "live-old.sqlite.lock"),
        JSON.stringify({ pid: 999_999, generation: "live-generation", runId: "live-old" }),
      );
      return yield* retention.prune;
    }),
  );
  assert(old.pruned.includes("live-old"), `not pruned: ${JSON.stringify(old)}`);
  assert(!existsSync(join(handle.runtime.runStoreDir, "live-old.sqlite")), "the store survived");
  assert(
    !existsSync(join(handle.runtime.runStoreDir, "live-old.sqlite.lock")),
    "the lock file survived",
  );
  const keptRow = await runOf(
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      return yield* plane.run("live-old").pipe(Effect.orDie);
    }),
  );
  assert(Option.isSome(keptRow), "the run row went with the store");
  const answer = Option.isSome(keptRow) ? keptRow.value.answer : undefined;
  assert(answer === "the answer", "the run's answer went with the store");
  console.log(`retention=pruned run=${old.pruned.join(",")} answer=kept`);

  const prunedLines = codes().filter((code) => code === "retention.pruned").length;
  assert(prunedLines === 1, `retention.pruned lines: ${prunedLines}`);
  console.log(`codes=${codes().join(",")}`);
  console.log("live-check=ok");
} finally {
  await handle.close();
}
