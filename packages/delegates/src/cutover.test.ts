/* oxlint-disable effecttsgo/async-function, effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-string -- the cutover is proven over a real socket and a real temp directory */
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { Arbitrary, Array as Arr, Effect, Layer, Option, Result, Schema, Stream } from "effect";
import {
  dirEntries,
  existsPath,
  join,
  makeTempDir,
  readText,
  writeText,
} from "../test-support/platform.ts";
import { scanHygiene } from "../test-support/hygiene.ts";
import { MergePlatformLayer } from "../test-support/layer-kit.ts";
import { generationTokenArbitrary } from "../test-support/arbitraries.ts";
import { ControlPlane, ControlPlaneTestLayer } from "./control/plane.ts";
import { Projection, ProjectionLayer } from "./control/projection.ts";
import { RUN_TASK_EXTENSION } from "./domain/names.ts";
import { EMPTY_SKILL_SCAN, SkillsCatalogue, SkillsCatalogueLayer } from "./domain/skills.ts";
import { GroupCoordinatorTestLayer } from "./domain/orchestration/group.ts";
import { openSupervisorRuntime } from "./layers.ts";
import { createDelegatesRegistry } from "./runtime/extensions.ts";
import { BrokerTestLayer } from "./runtime/broker.ts";
import { ChildrenTestLayer } from "./runtime/children.ts";
import { ClockServiceLayer } from "./runtime/clock.ts";
import { nullLogSink, type LogSink, type LogFields, LogSinkServiceLayer } from "./runtime/log.ts";
import { ControlOutbox, ControlOutboxLayer } from "./runtime/outbox.ts";
import { RetentionSignalTestLayer } from "./runtime/retention.ts";
import { RunRouterTestLayer } from "./runtime/router.ts";
import { SessionServer, LaunchCatalogLayer, SessionServerLayer } from "./runtime/session-server.ts";
import { SettleBusTestLayer } from "./runtime/settle-bus.ts";
import type { LaunchRefusal } from "./runtime/router.ts";
import type { PublishedRecord, SpawnIdentity } from "./transport/contract.ts";

const identity = (sessionDir: string) => ({
  sessionId: "s-1",
  sessionDir,
  cwd: sessionDir,
  agentDir: sessionDir,
});

it("the supervisor opens no run store when a session starts", async () => {
  const sessionDir = await makeTempDir("delegates-cutover-");
  const handle = await openSupervisorRuntime({
    identity: identity(sessionDir),
    skills: EMPTY_SKILL_SCAN,
  });
  try {
    // The control plane is the only store the host touches; a run store would be a second writer.
    assert.strictEqual(await existsPath(join(sessionDir, "delegates-s-1.sqlite")), false);
    assert.strictEqual(await existsPath(join(sessionDir, "delegates-control.sqlite")), true);
    assert.deepStrictEqual(await dirEntries(join(sessionDir, "runs")), []);
  } finally {
    await handle.close();
  }
});

it("the supervisor registry installs no run task", () => {
  const installed = createDelegatesRegistry({ skills: SkillsCatalogue.make() });
  const names = Arr.map(installed.registry.snapshot().installed(), (extension) => extension.name);

  assert.ok(!names.includes(RUN_TASK_EXTENSION));
  assert.ok(!names.includes("delegates.fanout"));
  // The coding tools bring their own tasks; the run task is the one that must be absent.
  const kinds = Arr.map(
    installed.registry.snapshot().tasks(),
    (task) => (task.definition as { readonly name?: string }).name,
  );
  assert.ok(!kinds.includes("delegates.run"));
});

it("no control-plane row carries the provider configuration when a feed folds", async () => {
  const projection = ProjectionLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(ControlPlaneTestLayer(), LogSinkServiceLayer(nullLogSink))),
  );
  const program = Effect.gen(function* () {
    const plane = yield* ControlPlane;
    const folder = yield* Projection;
    const record: PublishedRecord = {
      kind: "state",
      runId: "run-1",
      sequence: 1,
      at: 10,
      status: "answered",
      outcome: { status: "answered", answer: "hello" },
    };
    yield* folder.apply(record);
    const runs = yield* plane.allRuns().pipe(Effect.orDie);
    const traces = yield* plane.traceRows("run-1").pipe(Effect.orDie);
    const controls = yield* plane.allPendingControls().pipe(Effect.orDie);
    return JSON.stringify({ runs, traces, controls });
  });

  const payload = await Effect.runPromise(program.pipe(Effect.provide(projection)));
  assert.ok(!payload.includes("sk-live"));
  assert.ok(!payload.includes("SECRET"));
});

it("no host source opens a store, installs a run task or opens a session graph", async () => {
  const PACKAGE_ROOT = join(import.meta.dirname, "..");
  const collect = async (dir: string, found: { path: string; source: string }[] = []) => {
    for (const entry of await dirEntries(join(PACKAGE_ROOT, dir))) {
      const path = join(dir, entry.name);
      if (entry.directory) await collect(path, found);
      else found.push({ path, source: await readText(join(PACKAGE_ROOT, path)) });
    }
    return found;
  };
  const sources = [...(await collect("src")), ...(await collect("test-support"))];

  const violations = Arr.filter(
    scanHygiene(sources),
    (violation) =>
      violation.kind === "store-open" ||
      violation.kind === "run-task-install" ||
      violation.kind === "host-session-graph",
  );

  assert.deepStrictEqual(violations, []);
});

/** The sink a start pass writes to, kept so a test can read the lines back. */
const recordingLog = (): LogSink & {
  readonly lines: { readonly code: string; readonly fields?: LogFields | undefined }[];
} => {
  const lines: { code: string; fields?: LogFields | undefined }[] = [];
  return {
    lines,
    write: (_level, code, fields) => {
      lines.push({ code, fields });
    },
  };
};

it("a pre-change store is named and left alone when a session starts", async () => {
  const sessionDir = await makeTempDir("delegates-legacy-");
  const legacyPath = join(sessionDir, "delegates-s-1.sqlite");
  // The bytes stand in for what the older package wrote: this version never reads them.
  const bytes = "one run this version does not migrate";
  await writeText(legacyPath, bytes);
  const log = recordingLog();

  const handle = await openSupervisorRuntime({
    identity: identity(sessionDir),
    skills: EMPTY_SKILL_SCAN,
    log,
  });
  try {
    const legacy = Arr.filter(log.lines, (line) => line.code === "store.legacy");
    assert.strictEqual(legacy.length, 1, "exactly one store.legacy line");
    const fields = legacy[0]?.fields ?? {};
    assert.strictEqual(fields.path, legacyPath, "the line names the old file");
    assert.ok(
      String(fields.layout).includes("delegates-control.sqlite") &&
        String(fields.layout).includes("runs/"),
      `the line names the new layout: ${String(fields.layout)}`,
    );

    assert.strictEqual(await readText(legacyPath), bytes, "the old file's bytes are unchanged");
    assert.strictEqual(
      await existsPath(join(sessionDir, "delegates-control.sqlite")),
      true,
      "a fresh control plane starts in its place",
    );
    assert.deepStrictEqual(await dirEntries(join(sessionDir, "runs")), []);

    const resumed = await Effect.runPromise(
      handle.run(
        Effect.gen(function* () {
          const plane = yield* ControlPlane;
          const runs = yield* plane.allRuns().pipe(Effect.orDie);
          const stores = yield* plane.allStores().pipe(Effect.orDie);
          return { runs: runs.length, stores: stores.length };
        }),
      ),
    );
    assert.deepStrictEqual(resumed, { runs: 0, stores: 0 }, "zero rows resumed");
  } finally {
    await handle.close();
  }
});

/** The four payload members the one session socket serves. */
const MEMBERS = ["bootstrap", "publish", "launchRun", "control"] as const;
type Member = (typeof MEMBERS)[number];

/** One draw picks the member the test sends, so the law covers all four. */
const memberArbitrary: Arbitrary.Arbitrary<Member> = Arbitrary.schema(Schema.Literals(MEMBERS));

/** Every claim a refused token caused; the assertion is that it stays empty. */
const claims: string[] = [];

const TokenDoublesLayer = Layer.mergeAll(
  ControlPlaneTestLayer(),
  LaunchCatalogLayer,
  LogSinkServiceLayer(nullLogSink),
  ClockServiceLayer(() => 0),
  ChildrenTestLayer(),
  BrokerTestLayer(),
  SettleBusTestLayer({
    announce: () => Effect.succeed(false),
    wait: () => Effect.succeed({ status: "timeout" as const }),
    pass: Effect.succeed(0),
    pending: Effect.succeed([]),
  }),
  RetentionSignalTestLayer({ note: Effect.void, burst: () => Effect.void }),
  RunRouterTestLayer({
    claim: (request) =>
      Effect.sync(() => {
        claims.push(request.kind);
        return Result.fail<LaunchRefusal>({
          code: "refused",
          detail: "a refused token claims nothing",
        });
      }),
    read: () => Effect.succeedNone,
    rehydrate: () => Effect.succeedNone,
    act: () =>
      Effect.succeed(
        Result.fail<LaunchRefusal>({
          code: "refused",
          detail: "a refused token acts on nothing",
        }),
      ),
  }),
  GroupCoordinatorTestLayer({
    open: () => Effect.die("the token check refuses before a group opens"),
    react: () => Effect.succeedNone,
    resume: () => Effect.succeedNone,
  }),
);

const TokenInputsLayer = Layer.mergeAll(
  TokenDoublesLayer,
  SkillsCatalogueLayer({ skills: [], diagnostics: [] }),
);
const tokenOutbox = ControlOutboxLayer({ feedDepth: 8, ackTimeoutMs: 1_000 }).pipe(
  Layer.provideMerge(TokenInputsLayer),
);
const tokenApp = SessionServerLayer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(ProjectionLayer.pipe(Layer.provideMerge(TokenInputsLayer)), tokenOutbox),
  ),
);

const TokenServersLayer = it.layer(MergePlatformLayer(tokenApp), { buildPerTest: true });

/** Send one member's payload with the given token; answers whether it was refused. */
const send = (
  server: SessionServer["Service"],
  member: Member,
  token: string,
): Effect.Effect<"refused" | "accepted"> =>
  Effect.gen(function* () {
    const identity: SpawnIdentity = {
      version: 1,
      runId: "run-1",
      sessionId: "s-1",
      token,
      cwd: "/tmp/project",
      storePath: "/tmp/runs/run-1.sqlite",
      lockPath: "/tmp/runs/run-1.sqlite.lock",
    };
    /**
     * The refusal is a value on three members and an empty stream on the fourth:
     * a foreign token is never served a control row.
     */
    const refused = (
      outcome: Result.Result<unknown, { readonly code: string }>,
    ): "refused" | "accepted" =>
      Result.isFailure(outcome) && outcome.failure.code === "unauthorized" ? "refused" : "accepted";

    if (member === "bootstrap") {
      const outcome = yield* server.bootstrap(identity);
      return refused(outcome);
    }
    if (member === "publish") {
      const outcome = yield* server.publish({
        runId: "run-1",
        token,
        records: [
          {
            kind: "state",
            runId: "run-1",
            sequence: 1,
            at: 10,
            status: "answered",
            outcome: { status: "answered", answer: "hello" },
          },
        ],
      });
      return refused(outcome);
    }
    if (member === "launchRun") {
      const outcome = yield* server.launchRun({
        runId: "run-1",
        token,
        request: { kind: "single", agent: "scout", task: "inspect" },
        host: { model: { provider: "demo", modelId: "m" }, thinkingLevel: "low" },
      });
      return refused(outcome);
    }
    const served = yield* server
      .control({ runId: "run-1", token, from: 0 })
      .pipe(Stream.runCollect);
    return served.length === 0 ? "refused" : "accepted";
  });

TokenServersLayer("the token guard", (it) => {
  // The law is only over all four members while the generator draws all four.
  it.effect("the member generator draws every payload the socket serves", () =>
    Effect.gen(function* () {
      const drawn = yield* Arbitrary.sampleEffect(memberArbitrary, { count: PROPERTY_RUNS });
      assert.deepStrictEqual([...new Set(drawn)].sort(), [...MEMBERS].sort());
    }),
  );

  it.effect.prop(
    "a payload with a foreign token is refused on every member and writes nothing",
    { member: memberArbitrary, token: generationTokenArbitrary },
    ({ member, token }) =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        const box = yield* ControlOutbox;
        const server = yield* SessionServer;
        claims.length = 0;
        yield* plane.upsertRun({
          runId: "run-1",
          status: "claimed",
          mode: "workflow",
          generation: `generation-${token}`,
          feedCursor: 0,
          appliedControl: 0,
          createdAt: 0,
          updatedAt: 0,
        });
        // One row the child would be served, so an empty stream means refused.
        const queued = yield* box.enqueue({
          kind: "pause",
          runId: "run-1",
          requestId: `request-${token}`,
        });
        assert.ok(Result.isSuccess(queued), String(queued));

        const verdict = yield* send(server, member, token);

        assert.strictEqual(verdict, "refused", `${member} refused the foreign token`);
        assert.deepStrictEqual(claims, [], `${member} claimed no run`);

        const row = yield* plane.run("run-1");
        assert.ok(Option.isSome(row), "the claim row is still there");
        assert.strictEqual(row.value.status, "claimed", "the refused payload folded no state");
        assert.strictEqual(row.value.feedCursor, 0, "the refused payload advanced no cursor");
        assert.strictEqual(row.value.appliedControl, 0, "the refused payload applied no control");
        const traces = yield* plane.traceCount("run-1");
        assert.strictEqual(traces, 0, "the refused payload wrote no trace");
        const control = yield* plane.controlRow(queued.success);
        assert.ok(
          Option.isSome(control) && control.value.appliedAt === undefined,
          "the queued control is still unapplied",
        );
      }),
    { arbitrary: { runs: PROPERTY_RUNS } },
  );
});
