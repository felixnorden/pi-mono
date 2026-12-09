/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  MemoryStorage,
  SessionFailed,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { makeTempDir } from "../../../test-support/platform.ts";
import {
  Array as EffectArray,
  Cause,
  Effect,
  Exit,
  Ref,
  Schema,
  String as EffectString,
  Option,
} from "effect";
import { rejects } from "../../../test-support/assertions.ts";
import { failingStorage } from "../../../test-support/failing-storage.ts";
import { ProbeDoc } from "../../../test-support/probe-doc.ts";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { storePathFor, type SessionIdentity } from "../../runtime/session.ts";
import { openReadOnlyRuntime } from "../../layers.ts";
import { SessionAccess } from "../../runtime/access.ts";
import { HarnessClosed } from "../../runtime/bridge.ts";
import { CommitService, type Committer } from "../../runtime/commit.ts";
import type { HandleAccessor, SessionGraph } from "../../runtime/handle.ts";

import { CODING_EXTENSION, QUESTIONS_EXTENSION } from "../names.ts";
import type { SessionRuntime } from "../../runtime/session.ts";
import { nullLogSink, type LogFields, type LogLevel, type LogSink } from "../../runtime/log.ts";
import type { SkillsCatalogue } from "../skills.ts";
import { bindToolkit, ToolkitDoc } from "../toolkit.ts";
import { defineAgent } from "../definitions.ts";
import { refusingSandbox } from "./workflow-section.ts";
import { idNumber } from "../ids.ts";
import { createDelegatesRegistry } from "../../runtime/extensions.ts";
import type { AdmissionHost } from "./admission.ts";
import { DAY_MS } from "./gates.ts";
import {
  askTool,
  expireRequest,
  PRUNE_AFTER_MS,
  pendingRequests,
  pruneRequests,
  RequestDecided,
  RequestDoc,
  RequestIndexDoc,
  requestKey,
  requestRecords,
  requestState,
  sweepRequests,
  type RequestIndexRow,
  type RequestRecord,
} from "./requests.ts";
import { openTestSession, runIn, type TestSession } from "../../../test-support/seams.ts";

interface DocToken {
  readonly definition: {
    readonly kind: string;
    readonly family?: true;
    initial(seed?: never): Record<string, unknown>;
  };
}

type ToolResult = {
  readonly output?: readonly { readonly text?: string }[];
  readonly structuredOutput?: unknown;
  readonly isError?: boolean;
  readonly kind?: "sleep" | "wait";
  readonly signals?: readonly unknown[];
  readonly until?: number;
};

const toolkitSeed = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  definition: "asker",
  runId: "run:1",
  runTaskId: 1,
  childRunId: "run:1",
  approval: { gates: [] },
  skills: [],
  ...overrides,
});

/** The store and the signal seam as an in-memory double; no harness is involved. */
const fakeSession = (
  options: {
    readonly toolkit?: Record<string, unknown> | false;
    readonly now?: number;
    readonly record?: Partial<RequestRecord>;
    readonly row?: RequestIndexRow;
  } = {},
) => {
  const docs = new Map<string, Record<string, unknown>>();
  const memos = new Map<string, unknown>();
  const toolkit = options.toolkit === false ? undefined : (options.toolkit ?? toolkitSeed());
  const idOf = (token: DocToken, key?: string): string => `${token.definition.kind}:${key ?? ""}`;
  const key = "12:c1";
  if (toolkit !== undefined) docs.set("delegates.toolkit:12", toolkit);
  if (options.record !== undefined) {
    docs.set(`delegates.request:${key}`, {
      runId: "run:1",
      childRunId: "run:1",
      requestId: key,
      conversationId: 12,
      prompt: "Which environment?",
      options: [],
      allowOther: true,
      status: "pending",
      taskIds: [7],
      requestedAt: 0,
      deadline: 0,
      answer: null,
      answeredBy: null,
      reason: null,
      ...options.record,
    });
    docs.set("delegates.request-index:", {
      rows: [
        options.row ?? {
          key,
          runId: "run:1",
          requestId: key,
          requestedAt: 0,
          deadline: 0,
          status: "pending",
        },
      ],
    });
  }
  let commits = 0;
  let beforeCommit: (() => void) | undefined;
  const snapshot = async <T>(token: DocToken, docKey?: string): Promise<T | undefined> =>
    docs.get(idOf(token, docKey)) as T | undefined;
  const tx = {
    doc: async (token: DocToken, docKey?: string, seed?: never) => {
      const id = idOf(token, docKey);
      const found = docs.get(id);
      if (found !== undefined) return found;
      const created = token.definition.initial(seed);
      docs.set(id, created);
      return created;
    },
    retireDoc: async (token: DocToken, docKey?: string) => {
      docs.delete(idOf(token, docKey));
    },
  };
  const commit = async <T>(change: (transaction: typeof tx) => T): Promise<T> => {
    commits += 1;
    beforeCommit?.();
    return change(tx);
  };
  const api = {
    conversationId: 12,
    callId: "c1",
    taskId: 7,
    now: () => options.now ?? 1_000,
    memo: async (name: string, candidate: unknown) => {
      const found = memos.get(name);
      if (found !== undefined) return found;
      memos.set(name, candidate);
      return candidate;
    },
    snapshot,
    commit,
  };
  return {
    api,
    docs,
    memos,
    commits: () => commits,
    beforeCommit: (hook: () => void) => {
      beforeCommit = hook;
    },
    record: () => docs.get(`delegates.request:${key}`) as RequestRecord | undefined,
    mutate: (change: (doc: Record<string, unknown>) => void) => {
      const doc = docs.get(`delegates.request:${key}`);
      if (doc !== undefined) change(doc);
    },
    rows: () =>
      (docs.get("delegates.request-index:") as { rows: RequestIndexRow[] } | undefined)?.rows ?? [],
    seed: (kind: string, docKey: string, value: Record<string, unknown>) => {
      docs.set(`${kind}:${docKey}`, value);
    },
  };
};

const runAsk = (
  api: unknown,
  access: SessionAccess["Service"],
  args: unknown,
): Promise<ToolResult> =>
  (
    askTool(nullLogSink, access).execute as unknown as (
      args: unknown,
      api: unknown,
      context: unknown,
    ) => Promise<ToolResult>
  )(args, api, BACKGROUND_CONTEXT);

interface Graph {
  readonly session: TestSession;
  readonly access: SessionAccess["Service"];
  /** Every effect the tool ran through the graph, for the typed channel's happy path. */
  readonly exits: readonly Exit.Exit<unknown, unknown>[];
  close(): Promise<void>;
}

/**
 * A live session's graph for the tool's commits. The fixture's own in-memory store
 * stays the double; only the commit crossing and its channel are the real services.
 */
const openGraph = async (sessionId: string): Promise<Graph> => {
  const session = await openAt(await identityFor(sessionId), () => 1_000);
  const base = SessionAccess.make(Ref.makeUnsafe<HandleAccessor | undefined>(session.handle));
  const exits: Exit.Exit<unknown, unknown>[] = [];
  const access = SessionAccess.of({
    ...base,
    run: <A, E>(effect: Effect.Effect<A, E, SessionGraph>): Effect.Effect<A, E> =>
      base.run(effect).pipe(
        Effect.onExit((exit) => {
          exits.push(exit);
          return Effect.void;
        }),
      ),
  });
  return { session, access, exits, close: () => session.close() };
};

/** The tool's api over a fixture session's store: reads and commits cross the harness. */
const askApi = (
  runtime: TestSession,
  options: { readonly beforeCommit?: () => Promise<void> } = {},
) => {
  const memos = new Map<string, unknown>();
  const api = {
    conversationId: idNumber(runtime.root.id),
    callId: "c1",
    taskId: 7,
    now: () => 1_000,
    memo: async (name: string, candidate: unknown) => {
      const found = memos.get(name);
      if (found !== undefined) return found;
      memos.set(name, candidate);
      return candidate;
    },
    snapshot: (token: unknown, keyOrContext: unknown, context: unknown) =>
      (runtime.harness.snapshot as SnapshotCall)(token, keyOrContext, context),
    commit: async (change: (tx: Tx) => unknown, context: Context) => {
      await options.beforeCommit?.();
      return runtime.harness.commit(change, context);
    },
  };
  return { api, memos };
};

type SnapshotCall = (...args: readonly unknown[]) => Promise<unknown>;

/** One ask-tool call over a fixture, with a live session graph for its commits. */
const askOn = async (session: { readonly api: unknown }, args: unknown): Promise<ToolResult> => {
  const graph = await openGraph("s-ask-call");
  try {
    return await runAsk(session.api, graph.access, args);
  } finally {
    await graph.close();
  }
};

/** The toolkit a launched child owns, written to the fixture's own conversation. */
const seedToolkit = (runtime: TestSession): Promise<void> =>
  runtime.run((context) =>
    runtime.harness.commit(async (tx) => {
      const doc = await tx.doc(ToolkitDoc, runtime.root.id);
      doc.definition = "asker";
      doc.runId = "run:1";
      doc.runTaskId = 1;
      doc.childRunId = "run:1";
      doc.approval = { gates: [] };
      doc.skills = [];
    }, context),
  );

it("the ask tool commits a pending request and parks", async () => {
  const graph = await openGraph("s-ask");
  try {
    await seedToolkit(graph.session);
    const { api } = askApi(graph.session);
    const key = requestKey(idNumber(graph.session.root.id), "c1");
    const result = await runAsk(api, graph.access, {
      prompt: "Which environment?",
      options: [{ label: "staging" }, { label: "production" }],
    });

    assert.strictEqual(result.kind, "sleep");
    assert.deepStrictEqual(result.signals, [RequestDecided.key(key)]);
    const pending = await runIn(graph.session, pendingRequests(1_000));
    assert.strictEqual(pending.length, 1);
    const record = pending[0];
    assert.strictEqual(record?.status, "pending");
    assert.strictEqual(record?.prompt, "Which environment?");
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
      record?.options.map((option) => option.label),
      ["staging", "production"],
    );
    assert.strictEqual(record?.allowOther, true);
    assert.strictEqual(record?.deadline, 1_000 + DAY_MS);
    assert.strictEqual(record?.taskIds.length, 1);

    const rows = (await graph.session.snapshot(RequestIndexDoc))?.rows ?? [];
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0]?.key, key);
    assert.strictEqual(rows[0]?.runId, "run:1");
    assert.strictEqual(rows[0]?.deadline, 1_000 + DAY_MS);
    assert.strictEqual(rows[0]?.status, "pending");
  } finally {
    await graph.close();
  }
});

it("a replay of the same call returns the committed answer as user input", async () => {
  const session = fakeSession({
    record: {
      status: "answered",
      answer: "staging",
      requestedAt: 1_000,
      deadline: 1_000 + DAY_MS,
      answeredBy: { sessionId: "s-1" },
    },
  });
  const result = await askOn(session, {
    prompt: "Which environment?",
    options: [{ label: "staging" }, { label: "production" }],
  });

  assert.strictEqual(result.output?.[0]?.text, "The user answered: staging");
  assert.deepStrictEqual(result.structuredOutput, { answer: "staging", source: "user" });
  assert.strictEqual(result.kind, undefined);
});

it("a pending request past its deadline expires instead of parking", async () => {
  const session = fakeSession({
    now: 1_000,
    record: { status: "pending", requestedAt: 0, deadline: 999 },
  });
  session.memos.set("request.deadline.12:c1", 999);
  const result = await askOn(session, { prompt: "Which environment?" });

  assert.strictEqual(result.isError, true);
  const text = result.output?.[0]?.text ?? "";
  assert.ok(EffectString.includes(text, "12:c1"), text);
  assert.ok(EffectString.includes(text, "999"), text);
  assert.strictEqual(session.record()?.status, "expired");
  assert.strictEqual(session.record()?.reason, "deadline");
});

it("the park takes its deadline from the record, not the memo", async () => {
  const session = fakeSession({
    now: 1_000,
    record: { status: "pending", requestedAt: 1_000, deadline: 1_500 },
  });
  const result = await askOn(session, { prompt: "Which environment?" });

  assert.strictEqual(result.until, 1_500);
  assert.strictEqual(session.memos.size, 0);
});

it("a request outside a child conversation is refused and writes nothing", async () => {
  const session = fakeSession({ toolkit: false });
  const result = await askOn(session, { prompt: "Which environment?" });

  assert.strictEqual(result.isError, true);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok((result.output?.[0]?.text ?? "").includes("a child conversation"));
  assert.strictEqual(session.rows().length, 0);
  assert.strictEqual(session.record(), undefined);
});

it("an invalid option list writes nothing", async () => {
  const cases: readonly { readonly options: readonly unknown[]; readonly names: string }[] = [
    { options: [{ label: "only" }], names: "2-5" },
    {
      options: [
        { label: "a" },
        { label: "b" },
        { label: "c" },
        { label: "d" },
        { label: "e" },
        { label: "f" },
      ],
      names: "at most 5",
    },
    { options: [{ label: "prod" }, { label: "prod" }], names: "unique" },
    {
      options: [
        { label: "a", recommended: true },
        { label: "b", recommended: true },
      ],
      names: "recommended",
    },
    { options: [{ label: "" }, { label: "b" }], names: "empty label" },
  ];
  for (const entry of cases) {
    const session = fakeSession();
    const result = await askOn(session, {
      prompt: "Which environment?",
      options: entry.options,
    });
    assert.strictEqual(result.isError, true, entry.names);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok((result.output?.[0]?.text ?? "").includes(entry.names), entry.names);
    assert.strictEqual(session.record(), undefined, entry.names);
    assert.strictEqual(session.rows().length, 0, entry.names);
  }
});

it("a free-text request cannot forbid other answers", async () => {
  const session = fakeSession();
  const result = await askOn(session, {
    prompt: "Which environment?",
    allowOther: false,
  });
  assert.strictEqual(result.isError, true);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok((result.output?.[0]?.text ?? "").includes("free text"));
  assert.strictEqual(session.record(), undefined);
  assert.strictEqual(session.rows().length, 0);
});

it("a field over its bound is refused", async () => {
  const cases: readonly { readonly args: unknown; readonly names: string }[] = [
    { args: { prompt: EffectString.repeat("x", 4_097) }, names: "4096" },
    {
      args: {
        prompt: "Which environment?",
        options: [{ label: EffectString.repeat("x", 129) }, { label: "production" }],
      },
      names: "128",
    },
    {
      args: {
        prompt: "Which environment?",
        options: [
          { label: "staging", description: EffectString.repeat("x", 1_025) },
          { label: "production" },
        ],
      },
      names: "1024",
    },
    { args: { prompt: " " }, names: "prompt" },
  ];
  for (const entry of cases) {
    const session = fakeSession();
    const result = await askOn(session, entry.args);
    assert.strictEqual(result.isError, true, entry.names);
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    assert.ok((result.output?.[0]?.text ?? "").includes(entry.names), entry.names);
    assert.strictEqual(session.record(), undefined, entry.names);
  }
});

it("an answer that lands before the commit makes the tool return instead of parking", async () => {
  const session = fakeSession({
    record: { status: "pending", requestedAt: 1_000, deadline: 1_000 + DAY_MS },
  });
  session.beforeCommit(() => {
    session.mutate((doc) => {
      doc.status = "answered";
      doc.answer = "staging";
    });
  });
  const result = await askOn(session, { prompt: "Which environment?" });

  assert.strictEqual(result.kind, undefined);
  assert.strictEqual(result.output?.[0]?.text, "The user answered: staging");
  assert.strictEqual(session.rows().length, 1);
});

it("the registry installs ask under the questions extension", async () => {
  const skills: SkillsCatalogue["Service"] = {
    all: () => [],
    find: () => undefined,
    resolve: () => [],
    render: () => "",
    diagnostics: Effect.succeed([]),
    reload: Effect.succeed([]),
  };
  const admission: AdmissionHost = {
    inspect: () => Promise.reject(new Error("the install must not inspect the harness")),
    caps: () => ({ laneCap: 1, sessionCeiling: 1 }),
    pollMs: 10,
  };
  const registry = createDelegatesRegistry({
    admission,
    skills,
    sandbox: refusingSandbox(),
  }).registry;
  const snapshot = registry.snapshot();
  const extension = snapshot.extension(QUESTIONS_EXTENSION);
  assert.ok(extension !== undefined);
  assert.deepStrictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
    extension.tools?.map((tool) => tool.name),
    ["ask"],
  );
  assert.notStrictEqual(extension.tools?.[0]?.deferred, true);

  const definition = defineAgent({
    name: "asker",
    role: "Asks the user",
    prompt: { role: "You ask." },
    tools: ["ask"],
    extensions: [QUESTIONS_EXTENSION, CODING_EXTENSION],
    approval: { gates: [] },
  });
  const bound = await Effect.runPromise(
    bindToolkit(definition, {
      availableExtensions: EffectArray.map(snapshot.installed(), (entry) => entry.name),
      availableTools: EffectArray.map(snapshot.tools(), (entry) => entry.tool.name),
      availableSkills: [],
      extension: (name) => snapshot.extension(name),
      tool: (name) =>
        Option.getOrUndefined(
          EffectArray.findFirst(snapshot.tools(), (entry) => entry.tool.name === name),
        )?.tool,
      skill: () => undefined,
      mcpServers: [],
      codemodeTools: [],
      unconnected: undefined,
      matchTools: () => [],
    }),
  );
  assert.deepStrictEqual(bound.names.extensions, [QUESTIONS_EXTENSION, CODING_EXTENSION]);
  assert.deepStrictEqual(bound.names.tools, ["ask"]);
});

it("a wake on a pending request re-parks without a second index row", async () => {
  const session = fakeSession();
  const args = { prompt: "Which environment?" };
  await askOn(session, args);
  const first = session.record()?.prompt;
  const result = await askOn(session, args);

  assert.notStrictEqual(result.kind, undefined);
  assert.strictEqual(session.rows().length, 1);
  assert.strictEqual(session.record()?.prompt, first);
});

it("requestState derives expiry from the deadline", () => {
  assert.strictEqual(requestState({ status: "pending", deadline: 10 }, 9), "pending");
  assert.strictEqual(requestState({ status: "pending", deadline: 10 }, 10), "expired");
  assert.strictEqual(requestState({ status: "answered", deadline: 10 }, 10), "answered");
});

it("requestRecords filters by run and orders by request time", async () => {
  const runtime = await openAt(await identityFor("s-records"), () => 1_000);
  try {
    const seeds = [
      { runId: "run:1", requestId: "12:c2", requestedAt: 2_000 },
      { runId: "run:1", requestId: "12:c1", requestedAt: 1_000 },
      { runId: "run:2", requestId: "13:c1", requestedAt: 3_000 },
    ];
    await runtime.harness.commit(async (tx) => {
      const index = await tx.doc(RequestIndexDoc);
      for (const seed of seeds) {
        const record = await tx.doc(RequestDoc, seed.requestId, { requestId: seed.requestId });
        record.runId = seed.runId;
        record.childRunId = seed.runId;
        record.conversationId = 12;
        record.prompt = seed.requestId;
        record.status = "pending";
        record.requestedAt = seed.requestedAt;
        record.deadline = seed.requestedAt + 1_000;
        index.rows.push({
          key: seed.requestId,
          runId: seed.runId,
          requestId: seed.requestId,
          requestedAt: seed.requestedAt,
          deadline: seed.requestedAt + 1_000,
          status: "pending",
        });
      }
    }, BACKGROUND_CONTEXT);

    const found = await runIn(runtime, requestRecords("run:1"));
    assert.deepStrictEqual(
      EffectArray.map(found, (record) => record.requestId),
      ["12:c1", "12:c2"],
    );
  } finally {
    await runtime.close();
  }
});

it("requestKey names the conversation and the call", () => {
  assert.strictEqual(requestKey(12, "c1"), "12:c1");
});

it("the tool's cancel hook commits the cancellation once", async () => {
  const entries: { level: LogLevel; code: string; fields: LogFields }[] = [];
  const log: LogSink = {
    write: (level, code, fields = {}) => {
      entries.push({ level, code, fields });
    },
  };
  const session = fakeSession({
    record: { status: "pending", requestedAt: 1_000, deadline: 5_000 },
  });
  const graph = await openGraph("s-cancel");
  const tool = askTool(log, graph.access);
  const call =
    tool.cancel === undefined
      ? undefined
      : (tool.cancel.bind(tool) as unknown as (
          args: unknown,
          api: unknown,
          context: unknown,
        ) => Promise<void>);
  assert.ok(call !== undefined);
  try {
    await call({}, session.api, BACKGROUND_CONTEXT);
    await call({}, session.api, BACKGROUND_CONTEXT);
    // The commit's typed channel stays empty on the happy path.
    const last = graph.exits[graph.exits.length - 1];
    assert.ok(last !== undefined && Exit.isSuccess(last));
  } finally {
    await graph.close();
  }

  assert.strictEqual(session.record()?.status, "cancelled");
  assert.strictEqual(session.record()?.reason, "stopped");
  assert.strictEqual(session.record()?.prompt, "Which environment?");
  assert.strictEqual(session.rows()[0]?.status, "cancelled");
  assert.deepStrictEqual(entries, [
    {
      level: "info",
      code: "request.cancelled",
      fields: { runId: "run:1", requestId: "12:c1" },
    },
  ]);
});

it("a commit after the session closed is HarnessClosed only through the graph", async () => {
  const identity = await identityFor("s-commit-closed");
  const { storage, failNext } = failingStorage(new MemoryStorage());
  const runtime = await openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
    storage,
  });
  try {
    failNext();
    await rejects(
      runtime.harness.commit(async (tx) => {
        const doc = await tx.doc(ProbeDoc);
        doc.counter = 1;
      }, BACKGROUND_CONTEXT),
    );
    await runtime.harness.closed;

    const api = {
      commit: (change: (tx: Tx) => unknown, context: Context) =>
        runtime.harness.commit(change, context),
    } as unknown as ToolExecutionApi;

    // Through the graph, the bridge classifies the closed session and the guard holds.
    const closed = await Effect.runPromise(
      runtime.handle.run(expireRequest(api, "12:closed", BACKGROUND_CONTEXT)).pipe(Effect.flip),
    );
    assert.ok(Schema.is(HarnessClosed)(closed));

    // Hand-built and calling the committer directly, that guard is absent: the raw
    // SessionFailed surfaces instead of a typed HarnessClosed.
    const direct = CommitService.of({
      commit: Effect.fnUntraced(function* (committer: Committer, context: Context) {
        return yield* Effect.promise(() =>
          committer(() => {
            throw new Error("the closed session must reject before the callback runs");
          }, context),
        );
      }),
    });
    const exit = await Effect.runPromiseExit(
      expireRequest(api, "12:closed", BACKGROUND_CONTEXT).pipe(
        Effect.provideService(CommitService, direct),
      ),
    );
    assert.ok(Exit.isFailure(exit));
    const failure = Cause.squash(exit.cause);
    assert.ok(!Schema.is(HarnessClosed)(failure));
    assert.ok(failure instanceof SessionFailed);
  } finally {
    await runtime.close();
  }
});

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-requests-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const openAt = (identity: SessionIdentity, now: () => number): Promise<TestSession> =>
  openTestSession({
    identity,
    models: new HostModelAdapter(stubHostSource()),
    now,
  });

const seedLifecycle = async (
  runtime: SessionRuntime,
  input: {
    readonly key: string;
    readonly status: "pending" | "answered" | "cancelled";
    readonly requestedAt: number;
    readonly deadline: number;
  },
): Promise<void> => {
  await runtime.run((context) =>
    runtime.harness.commit(async (tx) => {
      const record = await tx.doc(RequestDoc, input.key, { requestId: input.key });
      record.runId = "run:1";
      record.childRunId = "run:1";
      record.conversationId = 12;
      record.prompt = "Which environment?";
      record.status = input.status;
      record.requestedAt = input.requestedAt;
      record.deadline = input.deadline;
      const index = await tx.doc(RequestIndexDoc);
      index.rows.push({
        key: input.key,
        runId: "run:1",
        requestId: input.key,
        requestedAt: input.requestedAt,
        deadline: input.deadline,
        status: input.status,
      });
    }, context),
  );
};

const rowKeys = async (runtime: SessionRuntime): Promise<readonly string[]> => {
  const index = await runtime.snapshot(RequestIndexDoc);
  return EffectArray.map(index?.rows ?? [], (row) => row.key);
};

it("the sweep retires a decided request after 7 days", async () => {
  const identity = await identityFor("s-prune");
  const now = 1_800_000_000_000;
  const clock = () => now;
  const first = await openAt(identity, clock);
  await seedLifecycle(first, {
    key: "12:old",
    status: "answered",
    requestedAt: now - 8 * DAY_MS,
    deadline: now - 7 * DAY_MS,
  });
  await seedLifecycle(first, {
    key: "12:young",
    status: "cancelled",
    requestedAt: now - 6 * DAY_MS,
    deadline: now + DAY_MS,
  });
  await seedLifecycle(first, {
    key: "12:pending",
    status: "pending",
    requestedAt: now - 8 * DAY_MS,
    deadline: now + DAY_MS,
  });
  await first.run((context) =>
    first.harness.commit(async (tx) => {
      const index = await tx.doc(RequestIndexDoc);
      index.rows.push({
        key: "12:stray",
        runId: "run:1",
        requestId: "12:stray",
        requestedAt: 0,
        deadline: 0,
        status: "answered",
      });
    }, context),
  );
  await first.close();

  const second = await openAt(identity, clock);
  try {
    // The sweep is an effect; the start-up crossing already ran, and running it again
    // is the same no-op the idempotent prune promises.
    await runIn(second, sweepRequests(second));
    assert.strictEqual(await second.snapshot(RequestDoc, "12:old"), undefined);
    assert.deepStrictEqual(await rowKeys(second), ["12:young", "12:pending"]);
    assert.ok((await second.snapshot(RequestDoc, "12:young")) !== undefined);
    assert.ok((await second.snapshot(RequestDoc, "12:pending")) !== undefined);
    assert.ok(PRUNE_AFTER_MS > 6 * DAY_MS);
  } finally {
    await second.close();
  }

  const third = await openAt(identity, clock);
  try {
    assert.deepStrictEqual(await rowKeys(third), ["12:young", "12:pending"]);
  } finally {
    await third.close();
  }
}, 30_000);

it("the sweep counts retired records and drops stray rows without counting them", async () => {
  const identity = await identityFor("s-prune-count");
  const now = 1_800_000_000_000;
  const runtime = await openAt(identity, () => now);
  try {
    await seedLifecycle(runtime, {
      key: "12:old",
      status: "answered",
      requestedAt: now - 8 * DAY_MS,
      deadline: now - 7 * DAY_MS,
    });
    await runtime.run((context) =>
      runtime.harness.commit(async (tx) => {
        const index = await tx.doc(RequestIndexDoc);
        index.rows.push({
          key: "12:stray",
          runId: "run:1",
          requestId: "12:stray",
          requestedAt: 0,
          deadline: 0,
          status: "answered",
        });
      }, context),
    );

    assert.strictEqual(await runIn(runtime, pruneRequests(runtime)), 1);
    assert.deepStrictEqual(await rowKeys(runtime), []);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a pending request past its deadline reads as expired without a write", async () => {
  const identity = await identityFor("s-expired-read");
  const runtime = await openAt(identity, () => 10_000);
  try {
    await seedLifecycle(runtime, {
      key: "12:late",
      status: "pending",
      requestedAt: 1_000,
      deadline: 9_000,
    });
    const record = await runtime.snapshot(RequestDoc, "12:late");
    assert.ok(record !== undefined);
    assert.strictEqual(requestState(record, runtime.now()), "expired");
    assert.strictEqual((await runIn(runtime, pendingRequests(runtime.now()))).length, 0);
    assert.strictEqual(record.status, "pending");
  } finally {
    await runtime.close();
  }
});

it("the viewer lists a pending request read-only", async () => {
  const identity = await identityFor("s-viewer");
  const runtime = await openAt(identity, () => 10_000);
  await seedLifecycle(runtime, {
    key: "12:waiting",
    status: "pending",
    requestedAt: 1_000,
    deadline: 50_000,
  });
  await runtime.close();

  const viewer = await openReadOnlyRuntime({
    storePath: storePathFor(identity),
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const records = await viewer.run(requestRecords());
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0]?.status, "pending");
  } finally {
    await viewer.close();
  }
});
