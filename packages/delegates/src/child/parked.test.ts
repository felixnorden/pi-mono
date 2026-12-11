/* oxlint-disable effecttsgo/unsafe-effect-type-assertion -- a test builds the storage shape one commit reports */
import { assert, describe, it } from "@effect/vitest";
import type { CommitPublication } from "@earendil-works/pi-durable";
import { Array as EffectArray, Effect, Schema } from "effect";
import { parkedFacts } from "./parked.ts";

/** One publication, as `Session.observeCommits` reports it; only `changes` matters here. */
const publication = (changes: readonly unknown[], seq = 7): CommitPublication =>
  ({ seq, changes }) as unknown as CommitPublication;

/** One stored document change with the given definition kind. */
const documentChange = (kind: string, value: Record<string, unknown>): CommitPublication =>
  publication([
    {
      type: "document",
      kind: "change",
      record: { id: "doc-1", kind, key: "key-1", createdAt: 1, scope: { kind: "session" } },
      conversationId: undefined,
      version: 1,
      value,
      ops: [],
    },
  ]);

const taskChange = (): CommitPublication =>
  publication([{ type: "task", kind: "change", value: { id: 3, state: { status: "waiting" } } }]);

const Questions = Schema.Struct({
  prompt: Schema.String,
  allowOther: Schema.Boolean,
  options: Schema.Array(Schema.Struct({ label: Schema.String })),
});

describe("parkedFacts", () => {
  it.effect("a pending gate document publishes one gate fact with the publication's sequence", () =>
    Effect.gen(function* () {
      const facts = yield* parkedFacts(
        documentChange("delegates.gate", {
          runId: "run-1",
          gate: "vault-access",
          status: "pending",
          tool: "bash",
          requestedAt: 5,
          deadline: 10,
          childRunIds: [],
        }),
        "run-1",
        20,
      );

      assert.deepStrictEqual(facts, [
        {
          kind: "gate",
          runId: "run-1",
          sequence: 7,
          at: 20,
          gate: "vault-access",
          requestedAt: 5,
          deadline: 10,
          childRunIds: [],
        },
      ]);
    }),
  );

  it.effect("a pending request document publishes the questions it holds", () =>
    Effect.gen(function* () {
      const facts = yield* parkedFacts(
        documentChange("delegates.request", {
          runId: "run-1",
          requestId: "req-1",
          prompt: "Which environment?",
          options: [{ label: "staging", description: null, recommended: true }],
          allowOther: true,
          status: "pending",
          requestedAt: 5,
          deadline: 10,
        }),
        "run-1",
        20,
      );

      assert.strictEqual(facts.length, 1);
      const fact = facts[0];
      assert.ok(fact !== undefined && fact.kind === "request");
      assert.strictEqual(fact.requestId, "req-1");
      const questions = yield* Schema.decodeEffect(Schema.fromJsonString(Questions))(
        fact.questions,
      );
      assert.strictEqual(questions.prompt, "Which environment?");
      assert.strictEqual(questions.allowOther, true);
      assert.deepStrictEqual(
        EffectArray.map(questions.options, (option) => option.label),
        ["staging"],
      );
    }),
  );

  it.effect("a decided gate and another run's document publish nothing", () =>
    Effect.gen(function* () {
      const decided = documentChange("delegates.gate", {
        runId: "run-1",
        gate: "vault-access",
        status: "approved",
        tool: "bash",
        requestedAt: 5,
        deadline: 10,
      });
      const foreign = documentChange("delegates.request", {
        runId: "run-2",
        requestId: "req-2",
        prompt: "Which environment?",
        options: [],
        allowOther: true,
        status: "pending",
        requestedAt: 5,
        deadline: 10,
      });

      const decidedFacts = yield* parkedFacts(decided, "run-1", 20);
      const foreignFacts = yield* parkedFacts(foreign, "run-1", 20);
      assert.deepStrictEqual(decidedFacts, []);
      assert.deepStrictEqual(foreignFacts, []);
    }),
  );

  it.effect("a publication with only a task change publishes nothing", () =>
    Effect.gen(function* () {
      const facts = yield* parkedFacts(taskChange(), "run-1", 20);
      assert.deepStrictEqual(facts, []);
    }),
  );
});
