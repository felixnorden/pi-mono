/* oxlint-disable effecttsgo/new-promise -- these doubles hold a Promise-shaped host API, so the promise is the double's contract */
/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Harness, type Storage } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Schema, String as EffectString } from "effect";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { assert, it } from "@effect/vitest";
import { jsonText } from "@ftrdotdev/pi-test-kit";
import { rejects } from "../../test-support/assertions.ts";
import { failingStorage } from "../../test-support/failing-storage.ts";
import { ProbeDoc } from "../../test-support/probe-doc.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { RunDoc } from "../domain/run-records.ts";
import { viewSession } from "../domain/view.ts";
import { createCatalogue } from "../domain/definitions.ts";
import { launch } from "../domain/orchestration/launch.ts";
import { DurableBridge, HarnessClosed } from "./bridge.ts";
import { DurableHarness } from "./harness.ts";
import { HostModelAdapter } from "./models.ts";
import type { LogFields, LogLevel, LogSink } from "./log.ts";
import { buildSessionRuntime, storePathFor } from "./session.ts";
import type { HarnessParts, SessionIdentity, SessionRuntime } from "./session.ts";
import { DAY_MS } from "../domain/orchestration/gates.ts";
import { PRUNE_AFTER_MS, RequestDoc, RequestIndexDoc } from "../domain/orchestration/requests.ts";
import { openReadOnlyRuntime } from "../layers.ts";
import { openTestSession, runIn } from "../../test-support/seams.ts";
import { existsPath, join, makeTempDir, readDir, writeText } from "../../test-support/platform.ts";

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-session-");
  return {
    sessionId,
    sessionDir,
    cwd: sessionDir,
    agentDir: sessionDir,
  };
};

const models = () => new HostModelAdapter(stubHostSource());

const commitProbe = async (harness: Harness, counter: number): Promise<void> => {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(ProbeDoc);
    doc.counter = counter;
  }, BACKGROUND_CONTEXT);
};

/** A sandbox double that records a real `start()` or `close()`; a start is a bug in this test. */
const countingSandbox = (): {
  readonly sandbox: CodemodeSandboxBase;
  readonly events: string[];
} => {
  const events: string[] = [];
  const sandbox = {
    start: async () => {
      events.push("start");
      throw new Error("this test runs no script");
    },
    execute: async () => ({
      ok: false as const,
      error: { kind: "sandbox" as const, message: "this test runs no script" },
    }),
    close: async () => {
      events.push("close");
    },
  } as unknown as CodemodeSandboxBase;
  return { sandbox, events };
};

const recordingSink = () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const sink: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  return { sink, entries };
};

it("opening a session creates one store under the session directory", async () => {
  const identity = await identityFor("s-1");
  const runtime = await openTestSession({ identity, models: models() });
  try {
    assert.strictEqual(runtime.storePath, join(identity.sessionDir, "delegates-s-1.sqlite"));
    assert.strictEqual(runtime.storePath, storePathFor(identity));
    assert.ok(await existsPath(runtime.storePath));
    assert.strictEqual(runtime.state.kind, "ready");
    const stores = EffectArray.filter(await readDir(identity.sessionDir), (name) =>
      EffectString.endsWith(name, ".sqlite"),
    );
    assert.deepStrictEqual(stores, ["delegates-s-1.sqlite"]);
  } finally {
    await runtime.close();
  }
});

it("reopening the same identity resumes committed state", async () => {
  const identity = await identityFor("s-1");
  const first = await openTestSession({ identity, models: models() });
  await commitProbe(first.harness, 1);
  await first.close();

  const second = await openTestSession({ identity, models: models() });
  try {
    assert.deepStrictEqual(await second.snapshot(ProbeDoc), { counter: 1 });
    assert.strictEqual(second.state.kind, "ready");
  } finally {
    await second.close();
  }
});

it("the start-up sweep runs inside the assembly, before the handle exists", async () => {
  // The assembly carries no error channel: a failed prune is one warning, never a
  // failed open, so the open cannot reject because of it.
  const assembly: (
    parts: HarnessParts,
  ) => Effect.Effect<SessionRuntime, never, DurableBridge | DurableHarness> = buildSessionRuntime;
  assert.strictEqual(typeof assembly, "function");

  const identity = await identityFor("s-sweep");
  const now = 1_800_000_000_000;
  const clock = () => now;
  const first = await openTestSession({ identity, models: models(), now: clock });
  await first.run((context) =>
    first.harness.commit(async (tx) => {
      const record = await tx.doc(RequestDoc, "12:stale", { requestId: "12:stale" });
      record.runId = "run:1";
      record.childRunId = "run:1";
      record.conversationId = 12;
      record.prompt = "Which environment?";
      record.status = "answered";
      record.requestedAt = now - 8 * DAY_MS;
      record.deadline = now - 7 * DAY_MS;
      const index = await tx.doc(RequestIndexDoc);
      index.rows.push({
        key: "12:stale",
        runId: "run:1",
        requestId: "12:stale",
        requestedAt: now - 8 * DAY_MS,
        deadline: now - 7 * DAY_MS,
        status: "answered",
      });
    }, context),
  );
  assert.ok((await first.snapshot(RequestDoc, "12:stale")) !== undefined);
  await first.close();

  // Nothing runs `sweepRequests` between the open and these assertions: the second
  // session's assembly already pruned, so the handle exists over a swept store.
  const second = await openTestSession({ identity, models: models(), now: clock });
  try {
    assert.ok(PRUNE_AFTER_MS < 8 * DAY_MS);
    assert.strictEqual(await second.snapshot(RequestDoc, "12:stale"), undefined);
    assert.deepStrictEqual(await second.snapshot(RequestIndexDoc), { rows: [] });
  } finally {
    await second.close();
  }
});

it("a forked session gets a fresh store", async () => {
  const identity = await identityFor("s-1");
  const first = await openTestSession({ identity, models: models() });
  await commitProbe(first.harness, 1);
  await first.close();

  const forkedIdentity = { ...identity, sessionId: "s-2" };
  const forked = await openTestSession({ identity: forkedIdentity, models: models() });
  try {
    assert.notStrictEqual(forked.storePath, storePathFor(identity));
    assert.strictEqual(await forked.snapshot(ProbeDoc), undefined);
  } finally {
    await forked.close();
  }
});

it("a read-only open refuses writes but reads", async () => {
  const identity = await identityFor("s-1");
  const writer = await openTestSession({ identity, models: models() });
  await commitProbe(writer.harness, 5);
  await writer.close();

  const viewer = await openReadOnlyRuntime({ storePath: storePathFor(identity), models: models() });
  try {
    await rejects(
      viewer.run(
        Effect.flatMap(DurableBridge, (bridge) =>
          Effect.flatMap(DurableHarness, (harness) =>
            bridge.call((context) =>
              harness.commit(async (tx) => {
                const doc = await tx.doc(ProbeDoc);
                doc.counter = 6;
              }, context),
            ),
          ),
        ),
      ),
      (error: unknown) => Schema.is(HarnessClosed)(error),
    );
    // A refused write closes only its own call's bridge, so reads still answer.
    assert.deepStrictEqual(
      await viewer.run(Effect.flatMap(DurableHarness, (harness) => harness.snapshot(ProbeDoc))),
      { counter: 5 },
    );
  } finally {
    await viewer.close();
  }
});

it("a failing storage ends the runtime with its reason", async () => {
  const identity = await identityFor("s-1");
  const { storage, failNext } = failingStorage(new MemoryStorage());
  const states: string[] = [];
  const runtime = await openTestSession({ identity, models: models(), storage });
  const unsubscribe = runtime.onState((state) => states.push(state.kind));

  failNext();
  await rejects(commitProbe(runtime.harness, 1));
  await runtime.harness.closed;

  assert.deepStrictEqual(states, ["failing", "closed"]);
  assert.strictEqual(runtime.state.kind, "closed");
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok(runtime.state.kind === "closed" && runtime.state.reason?.includes("storage failed"));

  const failure = await runtime.bridge.call(async () => 1).pipe(Effect.flip, Effect.runPromise);
  assert.ok(Schema.is(HarnessClosed)(failure));
  assert.ok(EffectString.includes(failure.reason, "storage failed"));
  unsubscribe();
  await runtime.close();
});

it("a failed open closes the sandbox", async () => {
  const identity = await identityFor("s-1");
  const events = countingSandbox();
  const { storage, failAnyNext } = failingStorage(new MemoryStorage());
  failAnyNext();
  await rejects(
    openTestSession({ identity, models: models(), storage, sandbox: events.sandbox }),
    /storage failed/,
  );
  assert.deepStrictEqual(events.events, ["close"]);
});

it("a storage failure logs one entry and closes the runtime", async () => {
  const identity = await identityFor("s-1");
  const { storage, failNext } = failingStorage(new MemoryStorage());
  const { sink, entries } = recordingSink();
  const runtime = await openTestSession({ identity, models: models(), storage, log: sink });
  try {
    failNext();
    await rejects(commitProbe(runtime.harness, 1));
    await runtime.harness.closed;

    assert.deepStrictEqual(
      EffectArray.map(entries, (entry) => entry.code),
      ["report.storage_failed"],
    );
    assert.strictEqual(entries[0]?.level, "error");
    assert.strictEqual(runtime.state.kind, "closed");
  } finally {
    await runtime.close();
  }
});

it("config diagnostics are logged when delegates.json is invalid", async () => {
  const identity = await identityFor("s-1");
  const path = join(identity.agentDir, "delegates.json");
  await writeText(path, "{\n");
  const { sink, entries } = recordingSink();
  const runtime = await openTestSession({ identity, models: models(), log: sink });
  try {
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0]?.level, "warn");
    assert.strictEqual(entries[0]?.code, "config.invalid_json");
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok(String(entries[0]?.fields.detail).includes(path), String(entries[0]?.fields.detail));
  } finally {
    await runtime.close();
  }
});

it("a failed open closes the storage", async () => {
  const identity = await identityFor("s-1");
  let closed = false;
  const base = new MemoryStorage();
  const storage = new Proxy(base, {
    get(target, property, receiver) {
      if (property === "mintId") return () => Promise.reject(new Error("no id"));
      if (property === "close") {
        return () => {
          closed = true;
          return Promise.resolve();
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as Storage;
  await rejects(openTestSession({ identity, models: models(), storage }));
  assert.strictEqual(closed, true);
});

it("the injected clock is the runtime clock", async () => {
  const identity = await identityFor("s-1");
  let now = 1_000;
  const runtime = await openTestSession({ identity, models: models(), now: () => now });
  try {
    assert.strictEqual(runtime.now(), 1_000);
    now = 2_000;
    assert.strictEqual(runtime.now(), 2_000);
  } finally {
    await runtime.close();
  }
});

it("the root conversation carries no tools and no extensions", async () => {
  const identity = await identityFor("s-1");
  const runtime = await openTestSession({ identity, models: models() });
  try {
    const agent = await runtime.root.agent(BACKGROUND_CONTEXT);
    assert.deepStrictEqual(agent.tools, []);
    assert.deepStrictEqual(agent.extensions, []);
  } finally {
    await runtime.close();
  }
});

it("the caller signal reaches the harness call", async () => {
  const identity = await identityFor("s-1");
  const runtime = await openTestSession({ identity, models: models() });
  try {
    const controller = new AbortController();
    let abortedDuring: boolean | undefined;
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = runtime.run(async (context) => {
      entered();
      await new Promise<void>((resolve) => {
        if (context.abortSignal?.aborted ?? false) resolve();
        else context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      abortedDuring = context.abortSignal?.aborted ?? false;
      return abortedDuring;
    }, controller.signal);
    await started;
    controller.abort();
    await rejects(pending);
    // oxlint-disable-next-line effecttsgo/global-timers -- the wait lets the aborted runtime settle on real timers
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(abortedDuring, true);
  } finally {
    await runtime.close();
  }
});

it("a skill scan problem reaches the log at open", async () => {
  const identity = await identityFor("s-1");
  const { sink, entries } = recordingSink();
  const runtime = await openTestSession({
    identity,
    models: models(),
    log: sink,
    skills: {
      cwd: identity.cwd,
      agentDir: identity.agentDir,
      skillPaths: [join(identity.sessionDir, "absent-skills")],
    },
  });
  try {
    assert.ok(
      EffectArray.some(
        entries,
        (entry) =>
          entry.code === "skill.warning" &&
          EffectString.includes(jsonText(entry.fields), "absent-skills"),
      ),
      jsonText(entries),
    );
  } finally {
    await runtime.close();
  }
});

it("a viewer reads a store written by a runtime", async () => {
  const identity = await identityFor("s-1");
  const writer = await openTestSession({ identity, models: models() });
  await commitProbe(writer.harness, 1);
  await writer.close();

  const viewer = await openReadOnlyRuntime({ storePath: storePathFor(identity), models: models() });
  try {
    assert.deepStrictEqual(
      await viewer.run(Effect.flatMap(DurableHarness, (harness) => harness.snapshot(ProbeDoc))),
      { counter: 1 },
    );
  } finally {
    await viewer.close();
  }
});

it("the read-only viewer satisfies the view port", async () => {
  const identity = await identityFor("s-1");
  const writer = await openTestSession({ identity, models: models() });
  const launched = await runIn(
    writer,
    launch(
      { kind: "single", agent: "scout", task: "look" },
      {
        runtime: writer,
        catalogue: createCatalogue(),
        host: { model: { provider: "stub", modelId: "stub-1" }, thinkingLevel: "low" },
        waitMs: 10_000,
      },
    ),
  );
  const runId = launched.view.runId;
  await writer.close();

  const viewer = await openReadOnlyRuntime({ storePath: storePathFor(identity), models: models() });
  try {
    const session = await viewer.run(viewSession(viewer));
    assert.deepStrictEqual(
      EffectArray.map(session.runs, (run) => run.runId),
      [runId],
    );
    const doc = await viewer.run(
      Effect.flatMap(DurableHarness, (harness) => harness.snapshot(RunDoc, runId)),
    );
    assert.strictEqual(doc?.definition, "scout");
  } finally {
    await viewer.close();
  }
});
