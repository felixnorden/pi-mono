import { MemoryStorage } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import {
  dispositionArbitrary,
  dispositionsArbitrary,
  freeTextArbitrary,
  noteArbitrary,
} from "../../../test-support/arbitraries.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue } from "../definitions.ts";
import { launch, type HostDefaults } from "./launch.ts";
import {
  aggregate,
  parseDisposition,
  ReviewDoc,
  type Disposition as DispositionType,
} from "./review.ts";
import { viewSession } from "../view.ts";
import { DEFAULTS } from "../../runtime/config.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { openSessionRuntime, type SessionIdentity } from "../../runtime/session.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await mkdtemp(join(tmpdir(), "delegates-review-"));
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const corpus = (texts: readonly string[]) => stubHostSource({ texts });

const reviewers = [{ agent: "reviewer" }, { agent: "reviewer" }, { agent: "reviewer" }];

it("each reviewer gets a disposition row", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(
      corpus([
        '{"disposition":"accepted"}',
        '{"disposition":"changes_requested","note":"fix it"}',
        '{"disposition":"accepted"}',
      ]),
    ),
    storage: new MemoryStorage(),
  });
  try {
    const result = await launch(
      { kind: "review", reviewers, task: "review the diff" },
      { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
    );
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.strictEqual(record?.reviewers.length, 3);
    assert.deepStrictEqual(record?.reviewers.map((row) => row.disposition).sort(), [
      "accepted",
      "accepted",
      "changes_requested",
    ]);
    assert.strictEqual(record?.aggregate, "changes_requested");
    assert.strictEqual(result.view.answer, "changes_requested");
    assert.strictEqual(result.text, `Run ${result.view.runId}: changes_requested`);
  } finally {
    await runtime.close();
  }
});

const cases: ReadonlyArray<readonly [readonly DispositionType[], DispositionType]> = [
  [["rejected", "accepted"], "rejected"],
  [["changes_requested", "accepted"], "changes_requested"],
  [["inconclusive", "accepted"], "inconclusive"],
  [["accepted", "accepted"], "accepted"],
];

it.each(cases)("aggregation follows the policy order: %j", (dispositions, expected) => {
  assert.strictEqual(aggregate(dispositions), expected);
});

it("a reviewer that fails yields inconclusive", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(
      stubHostSource({
        failAt: [2],
        texts: ['{"disposition":"accepted"}', "", '{"disposition":"accepted"}'],
      }),
    ),
    storage: new MemoryStorage(),
    config: { ...DEFAULTS, laneCap: 1, sessionCeiling: 8, diagnostics: [] },
  });
  try {
    const result = await launch(
      { kind: "review", reviewers, task: "review the diff" },
      { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
    );
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.strictEqual(record?.reviewers[1]?.disposition, "inconclusive");
    assert.ok(record?.reviewers[1]?.diagnostic !== null);
    assert.strictEqual(record?.aggregate, "inconclusive");
  } finally {
    await runtime.close();
  }
});

it("a malformed answer is inconclusive and keeps the raw text", async () => {
  const runtime = await openSessionRuntime({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(corpus(["looks good to me", '{"disposition":"maybe"}'])),
    storage: new MemoryStorage(),
  });
  try {
    const result = await launch(
      { kind: "review", reviewers: reviewers.slice(0, 2), task: "review the diff" },
      { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
    );
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.deepStrictEqual(
      record?.reviewers.map((row) => row.disposition),
      ["inconclusive", "inconclusive"],
    );
    assert.strictEqual(record?.reviewers[0]?.diagnostic, "looks good to me");
    assert.strictEqual(record?.reviewers[1]?.diagnostic, '{"disposition":"maybe"}');
  } finally {
    await runtime.close();
  }
});

it.prop(
  "only a well-formed answer parses",
  { disposition: dispositionArbitrary, note: noteArbitrary },
  ({ disposition, note }) => {
    const json = JSON.stringify({ disposition, note });
    assert.deepStrictEqual(parseDisposition(json), { disposition, note });
    assert.deepStrictEqual(parseDisposition(`Here is my review.\n${json}`), {
      disposition,
      note,
    });
    assert.deepStrictEqual(parseDisposition(`  ${json}  `), { disposition, note });
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "aggregation follows the policy order",
  { dispositions: dispositionsArbitrary },
  ({ dispositions }) => {
    const value = aggregate(dispositions);
    if (dispositions.includes("rejected")) assert.strictEqual(value, "rejected");
    else if (dispositions.includes("changes_requested")) {
      assert.strictEqual(value, "changes_requested");
    } else if (dispositions.includes("inconclusive") || dispositions.length === 0) {
      assert.strictEqual(value, "inconclusive");
    } else {
      assert.strictEqual(value, "accepted");
    }
    assert.strictEqual(aggregate([...dispositions, "accepted"]), value);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "text without a disposition object never parses",
  { text: freeTextArbitrary },
  ({ text }) => {
    if (text.includes("{")) return;
    assert.strictEqual(parseDisposition(text), undefined);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("dispositions survive a reopen", async () => {
  const identity = await identityFor("s-1");
  const first = await openSessionRuntime({
    identity,
    models: new HostModelAdapter(
      corpus(['{"disposition":"accepted"}', '{"disposition":"rejected"}']),
    ),
  });
  const result = await launch(
    { kind: "review", reviewers: reviewers.slice(0, 2), task: "review" },
    { runtime: first, catalogue: createCatalogue(), host, waitMs: 20_000 },
  );
  await first.close();

  const second = await openSessionRuntime({ identity, models: new HostModelAdapter(corpus([])) });
  try {
    const session = await viewSession(second);
    const review = session.reviews[0];
    assert.strictEqual(review?.reviewers.length, 2);
    assert.strictEqual(review?.aggregate, "rejected");
    assert.strictEqual(review?.runId, result.view.runId);
  } finally {
    await second.close();
  }
});

it("ignores a disposition object followed by trailing prose", () => {
  assert.strictEqual(parseDisposition('{"disposition":"accepted"}\nthanks for reading'), undefined);
});

it("chooses the last valid object after prose with two objects", () => {
  const answer =
    'First I thought {"disposition":"inconclusive"}; then I decided ' +
    '{"disposition":"changes_requested","note":"fix it"}';
  assert.deepStrictEqual(parseDisposition(answer), {
    disposition: "changes_requested",
    note: "fix it",
  });
});
