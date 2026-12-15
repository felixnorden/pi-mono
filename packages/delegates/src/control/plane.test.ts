/* oxlint-disable effecttsgo/prefer-effect-array -- a fixture keeps plain arrays; the Effect-native form adds no coverage */
/* oxlint-disable effecttsgo/yield-in-call-argument -- a fixture asserts the yielded value in the same line it reads */
import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, Option, Result } from "effect";
import type { RunLifecycle, RunRow } from "./schema.ts";
import { ControlPlane, ControlPlaneTestLayer } from "./plane.ts";
import { ReadOnlyReader, ReadOnlyReaderLayer } from "../runtime/reader.ts";
import { join, makeTempDir } from "../../test-support/platform.ts";
import { MergePlatformLayer } from "../../test-support/layer-kit.ts";

const PerTestLayer = it.layer(MergePlatformLayer(ControlPlaneTestLayer()), { buildPerTest: true });

const runOf = (
  runId: string,
  status: RunLifecycle,
  options: { readonly lane?: string; readonly updatedAt?: number } = {},
): RunRow => ({
  runId,
  status,
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 0,
  updatedAt: options.updatedAt ?? 0,
  ...(options.lane === undefined ? {} : { lane: options.lane }),
});

const usagePayload = (runId: string) =>
  `{"kind":"usage","runId":"${runId}","sequence":1,"at":10,"input":100,"output":20,"cost":0.5}`;

const failurePayload = (runId: string) =>
  `{"kind":"log","runId":"${runId}","sequence":2,"at":20,"level":"error","code":"boom"}`;

it.effect("a read-only plane answers its rows and refuses a write", () =>
  Effect.gen(function* () {
    const path = join(
      yield* Effect.promise(() => makeTempDir("delegates-plane-")),
      "control.sqlite",
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(ControlPlaneTestLayer(path));
        yield* Context.get(context, ControlPlane).upsertRun(runOf("run-1", "claimed"));
      }),
    );

    // The reader owns the read-only open; a write fails at SQLite's own gate.
    const reader = yield* Effect.gen(function* () {
      const built = yield* Layer.build(ReadOnlyReaderLayer);
      return Context.get(built, ReadOnlyReader);
    }).pipe(Effect.scoped);
    const row = yield* reader.readPlane(path, (tx) => tx.run("run-1"));
    assert.ok(Option.isSome(row));
    assert.strictEqual(row.value.status, "claimed");
    const written = yield* reader
      .readPlane(path, (tx) => tx.upsertRun(runOf("run-2", "claimed")))
      .pipe(Effect.result);
    assert.ok(Result.isFailure(written));
  }),
);

PerTestLayer("runs", (it) => {
  it.effect("the stored run row is returned when the same run is recorded twice", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;

      yield* plane.upsertRun(runOf("run-1", "claimed", { updatedAt: 1 }));
      yield* plane.upsertRun(runOf("run-1", "running", { updatedAt: 2 }));

      const row = yield* plane.run("run-1");
      const all = yield* plane.allRuns();
      assert.strictEqual(all.length, 1);
      assert.ok(row._tag === "Some");
      assert.strictEqual(row.value.status, "running");
      assert.strictEqual(row.value.updatedAt, 2);
    }),
  );

  it.effect("the lane counts view counts each status once, per lane", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun(runOf("run-1", "running", { lane: "audit" }));
      yield* plane.upsertRun(runOf("run-2", "running", { lane: "audit" }));
      yield* plane.upsertRun(runOf("run-3", "answered", { lane: "audit" }));
      yield* plane.upsertRun(runOf("run-4", "running", { lane: "default" }));

      const counts = yield* plane.laneCounts();
      const audit = counts.filter((count) => count.lane === "audit");

      assert.deepStrictEqual(
        audit.map((count) => [count.status, count.count]),
        [
          ["answered", 1],
          ["running", 2],
        ],
      );
      assert.deepStrictEqual(
        counts.filter((count) => count.lane === "default").map((count) => count.count),
        [1],
      );
    }),
  );

  it.effect("the run store view answers the recorded path and no other run's", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun(runOf("run-1", "running"));
      yield* plane.upsertRun(runOf("run-2", "running"));
      yield* plane.upsertStore({
        runId: "run-1",
        storePath: "/sessions/s/runs/run-1.sqlite",
        lockPath: "/sessions/s/runs/run-1.lock",
        generation: "gen-1",
      });
      yield* plane.upsertStore({
        runId: "run-2",
        storePath: "/sessions/s/runs/run-2.sqlite",
        lockPath: "/sessions/s/runs/run-2.lock",
        generation: "gen-2",
      });

      const store = yield* plane.store("run-1");
      assert.ok(store._tag === "Some");
      assert.strictEqual(store.value.storePath, "/sessions/s/runs/run-1.sqlite");
      assert.strictEqual(store.value.generation, "gen-1");
      const other = yield* plane.store("run-2");
      assert.ok(other._tag === "Some");
      assert.strictEqual(other.value.storePath, "/sessions/s/runs/run-2.sqlite");
    }),
  );

  it.effect(
    "a trace row is identified by its run, sequence and kind, and the counts see it once",
    () =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        yield* plane.upsertRun(runOf("run-1", "running"));
        const insert = (kind: "usage" | "log", payload: string) =>
          plane.transaction((tx) =>
            Effect.asVoid(
              tx.insertTrace({
                runId: "run-1",
                sequence: kind === "usage" ? 1 : 2,
                kind,
                at: 10,
                payload,
              }),
            ),
          );

        yield* insert("usage", usagePayload("run-1"));
        yield* insert("usage", usagePayload("run-1"));
        yield* insert("log", failurePayload("run-1"));
        yield* insert("log", failurePayload("run-1"));

        const traces = yield* plane.traceRows("run-1");
        const spend = yield* plane.spendByRun();
        const failures = yield* plane.failuresByRun();
        assert.strictEqual(traces.length, 2);
        assert.deepStrictEqual(spend, [{ runId: "run-1", input: 100, output: 20, cost: 0.5 }]);
        assert.deepStrictEqual(failures, [{ runId: "run-1", count: 1 }]);
      }),
  );
});

PerTestLayer("gates and requests", (it) => {
  it.effect("a gate row round-trips and a decided gate never regresses to pending", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "vault-access",
        status: "pending",
        requestedAt: 10,
        deadline: 100,
      });
      const pending = yield* plane.gateOf("run-1", "vault-access");
      assert.ok(Option.isSome(pending), "the pending gate landed");
      assert.strictEqual(pending.value.status, "pending");
      assert.strictEqual(pending.value.deadline, 100);

      yield* plane.upsertGate({
        runId: "run-1",
        gate: "vault-access",
        status: "approved",
        requestedAt: 10,
        deadline: 100,
        decidedAt: 20,
      });
      // A late child record still says pending; the supervisor's decision wins.
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "vault-access",
        status: "pending",
        requestedAt: 10,
        deadline: 100,
      });
      const decided = yield* plane.gateOf("run-1", "vault-access");
      assert.ok(Option.isSome(decided));
      assert.strictEqual(decided.value.status, "approved");
      assert.strictEqual(decided.value.decidedAt, 20);
    }),
  );

  it.effect("a request row keeps its questions and its answer", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "req-1",
        status: "pending",
        questions: `{"prompt":"Which environment?"}`,
        requestedAt: 10,
        deadline: 100,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "req-1",
        status: "answered",
        questions: `{"prompt":"Which environment?"}`,
        requestedAt: 10,
        deadline: 100,
        decidedAt: 30,
        answer: "staging",
      });

      const row = yield* plane.requestOf("run-1", "req-1");
      assert.ok(Option.isSome(row));
      assert.strictEqual(row.value.status, "answered");
      assert.strictEqual(row.value.answer, "staging");
      assert.strictEqual(row.value.questions, `{"prompt":"Which environment?"}`);
    }),
  );

  it.effect("the plane lists every gate and every request", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "vault-access",
        status: "pending",
        requestedAt: 10,
        deadline: 100,
      });
      yield* plane.upsertGate({
        runId: "run-2",
        gate: "deploy",
        status: "denied",
        requestedAt: 20,
        deadline: 200,
        decidedAt: 30,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "req-1",
        status: "pending",
        questions: "{}",
        requestedAt: 10,
        deadline: 100,
      });

      const gates = yield* plane.allGates();
      const requests = yield* plane.allRequests();
      assert.deepStrictEqual(
        gates.map((gate) => [gate.runId, gate.gate, gate.status]),
        [
          ["run-1", "vault-access", "pending"],
          ["run-2", "deploy", "denied"],
        ],
      );
      assert.deepStrictEqual(
        requests.map((request) => [request.runId, request.requestId]),
        [["run-1", "req-1"]],
      );
    }),
  );
});

PerTestLayer("expiry", (it) => {
  it.effect("both tables expire at the deadline and leave zero and decided rows alone", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "past",
        status: "pending",
        requestedAt: 0,
        deadline: 100,
      });
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "no-deadline",
        status: "pending",
        requestedAt: 0,
        deadline: 0,
      });
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "decided",
        status: "approved",
        requestedAt: 0,
        deadline: 100,
        decidedAt: 50,
      });
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "future",
        status: "pending",
        requestedAt: 0,
        deadline: 200,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "past",
        status: "pending",
        questions: "{}",
        requestedAt: 0,
        deadline: 100,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "no-deadline",
        status: "pending",
        questions: "{}",
        requestedAt: 0,
        deadline: 0,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "answered",
        status: "answered",
        questions: "{}",
        requestedAt: 0,
        deadline: 100,
        decidedAt: 50,
        answer: "staging",
      });

      // The boundary is inclusive: `deadline == now` is expired.
      const swept = yield* plane.sweepExpired(100);

      assert.strictEqual(swept, 2);
      const gate = yield* plane.gateOf("run-1", "past");
      assert.ok(Option.isSome(gate));
      assert.strictEqual(gate.value.status, "expired");
      assert.strictEqual(gate.value.expiredAt, 100);
      const noDeadline = yield* plane.gateOf("run-1", "no-deadline");
      assert.strictEqual(Option.getOrUndefined(noDeadline)?.status, "pending");
      const decided = yield* plane.gateOf("run-1", "decided");
      assert.strictEqual(Option.getOrUndefined(decided)?.status, "approved");
      const future = yield* plane.gateOf("run-1", "future");
      assert.strictEqual(Option.getOrUndefined(future)?.status, "pending");
      const request = yield* plane.requestOf("run-1", "past");
      assert.ok(Option.isSome(request));
      assert.strictEqual(request.value.status, "expired");
      assert.strictEqual(request.value.expiredAt, 100);
      const requestNoDeadline = yield* plane.requestOf("run-1", "no-deadline");
      assert.strictEqual(Option.getOrUndefined(requestNoDeadline)?.status, "pending");
      const answered = yield* plane.requestOf("run-1", "answered");
      assert.strictEqual(Option.getOrUndefined(answered)?.status, "answered");
    }),
  );
});

PerTestLayer("settles", (it) => {
  it.effect("an undelivered settle row is listed until it is marked delivered", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun({ ...runOf("run-1", "answered"), parentRunId: "run-2" });
      yield* plane.upsertRun(runOf("run-2", "running"));

      yield* plane.upsertSettle({
        settledRunId: "run-2",
        finishedSequence: 4,
        recipientRunId: "run-1",
        outcome: `{"status":"answered","answer":"hello"}`,
        announcedAt: 40,
      });

      const undelivered = yield* plane.undeliveredSettles();
      assert.deepStrictEqual(
        undelivered.map((row) => [row.settledRunId, row.finishedSequence, row.recipientRunId]),
        [["run-2", 4, "run-1"]],
      );
      assert.strictEqual(undelivered[0]?.outcome, `{"status":"answered","answer":"hello"}`);
      assert.strictEqual(undelivered[0]?.announcedAt, 40);

      const marked = yield* plane.markSettleDelivered("run-2", 4, "run-1", "applied", 50);
      assert.strictEqual(marked, true);
      assert.deepStrictEqual(yield* plane.undeliveredSettles(), []);
      // A second mark is not the one that delivered it.
      assert.strictEqual(
        yield* plane.markSettleDelivered("run-2", 4, "run-1", "applied", 60),
        false,
      );
      // The same fold twice is the same row, not a second one.
      yield* plane.upsertSettle({
        settledRunId: "run-2",
        finishedSequence: 4,
        recipientRunId: "run-1",
        outcome: `{"status":"answered","answer":"hello"}`,
        announcedAt: 40,
      });
      assert.deepStrictEqual(yield* plane.undeliveredSettles(), []);
      const child = yield* plane.run("run-1");
      assert.ok(Option.isSome(child));
      assert.strictEqual(child.value.parentRunId, "run-2");
    }),
  );
});

PerTestLayer("purge", (it) => {
  it.effect("purging a run takes its parks and settles with its trace and store", () =>
    Effect.gen(function* () {
      const plane = yield* ControlPlane;
      yield* plane.upsertRun(runOf("run-1", "answered"));
      yield* plane.upsertRun(runOf("run-2", "running"));
      yield* plane.upsertGate({
        runId: "run-1",
        gate: "vault-access",
        status: "pending",
        requestedAt: 10,
        deadline: 20,
      });
      yield* plane.upsertRequest({
        runId: "run-1",
        requestId: "ask-1",
        status: "pending",
        questions: "[]",
        requestedAt: 10,
        deadline: 20,
      });
      // One delivered settle the run settled, one it is still owed.
      yield* plane.upsertSettle({
        settledRunId: "run-1",
        finishedSequence: 1,
        recipientRunId: "run-2",
        outcome: `{"status":"answered","answer":"hello"}`,
        announcedAt: 10,
      });
      yield* plane.markSettleDelivered("run-1", 1, "run-2", "applied", 15);
      yield* plane.upsertSettle({
        settledRunId: "run-2",
        finishedSequence: 1,
        recipientRunId: "run-1",
        outcome: `{"status":"answered","answer":"there"}`,
        announcedAt: 10,
      });
      yield* plane.upsertStore({
        runId: "run-1",
        storePath: "/tmp/runs/run-1.sqlite",
        lockPath: "/tmp/runs/run-1.sqlite.lock",
        generation: "gen-1",
      });

      yield* plane.purgeRun("run-1");

      assert.deepStrictEqual(yield* plane.allGates(), []);
      assert.deepStrictEqual(yield* plane.allRequests(), []);
      // The owed settle stays for the delivery pass to close; the delivered one goes.
      assert.deepStrictEqual(
        (yield* plane.allSettles()).map((row) => [row.settledRunId, row.recipientRunId]),
        [["run-2", "run-1"]],
      );
      assert.deepStrictEqual(yield* plane.allStores(), []);
      assert.ok(Option.isSome(yield* plane.run("run-1")), "the rollup row stays");
    }),
  );
});

PerTestLayer("groups", (it) => {
  it.effect(
    "a group holds its members by position and a repeated upsert writes no second row",
    () =>
      Effect.gen(function* () {
        const plane = yield* ControlPlane;
        yield* plane.upsertGroup({
          groupId: "group-1",
          runId: "run-group",
          mode: "fanout",
          lane: "audit",
          policy: "allSettled",
          status: "open",
          openedAt: 10,
        });
        yield* plane.upsertGroupMember({
          groupId: "group-1",
          position: 1,
          agent: "scout",
          task: "read alpha.txt",
          status: "queued",
        });
        yield* plane.upsertGroupMember({
          groupId: "group-1",
          position: 2,
          agent: "scout",
          task: "read beta.txt",
          status: "queued",
        });

        // The claim writes the child run id and the status a second time.
        yield* plane.upsertGroupMember({
          groupId: "group-1",
          position: 1,
          childRunId: "run-1",
          agent: "scout",
          task: "read alpha.txt",
          status: "claimed",
        });

        const group = yield* plane.groupOf("group-1");
        const byRun = yield* plane.groupByRun("run-group");
        const members = yield* plane.membersOf("group-1");
        const all = yield* plane.allGroups();

        assert.ok(Option.isSome(group));
        assert.strictEqual(group.value.policy, "allSettled");
        assert.ok(Option.isSome(byRun));
        assert.strictEqual(byRun.value.groupId, "group-1");
        assert.deepStrictEqual(
          members.map((member) => [member.position, member.childRunId, member.status]),
          [
            [1, "run-1", "claimed"],
            [2, undefined, "queued"],
          ],
        );
        assert.strictEqual(all.length, 1);
      }),
  );
});
