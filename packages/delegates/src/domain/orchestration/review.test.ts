/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Array as EffectArray, String as EffectString } from "effect";
import { assert, it } from "@effect/vitest";
import { jsonText, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { makeTempDir } from "../../../test-support/platform.ts";
import {
  dispositionArbitrary,
  dispositionsArbitrary,
  freeTextArbitrary,
  noteArbitrary,
} from "../../../test-support/arbitraries.ts";
import { stubHostSource } from "../../../test-support/stub-model-source.ts";
import { createCatalogue } from "../definitions.ts";
import { launch, type HostDefaults } from "./launch.ts";
import {
  aggregate,
  parseDisposition,
  ReviewDoc,
  type Disposition as DispositionType,
} from "./review.ts";
import { viewRun, viewSession } from "../view.ts";
import { RunDoc } from "../run-records.ts";
import { waitFor } from "../../../test-support/wait.ts";
import { DEFAULTS } from "../../runtime/config.ts";
import { HostModelAdapter } from "../../runtime/models.ts";
import { type SessionIdentity } from "../../runtime/session.ts";
import { openTestSession, runIn } from "../../../test-support/seams.ts";

const host: HostDefaults = {
  model: { provider: "stub", modelId: "stub-1" },
  thinkingLevel: "low",
};

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-review-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const corpus = (texts: readonly string[]) => stubHostSource({ texts });

const reviewers = [{ agent: "reviewer" }, { agent: "reviewer" }, { agent: "reviewer" }];

it("each reviewer gets a disposition row", async () => {
  const runtime = await openTestSession({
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
    const result = await runIn(
      runtime,
      launch(
        { kind: "review", reviewers, task: "review the diff" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.strictEqual(record?.reviewers.length, 3);
    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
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
  const runtime = await openTestSession({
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
    const result = await runIn(
      runtime,
      launch(
        { kind: "review", reviewers, task: "review the diff" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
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
  const runtime = await openTestSession({
    identity: await identityFor("s-1"),
    models: new HostModelAdapter(corpus(["looks good to me", '{"disposition":"maybe"}'])),
    storage: new MemoryStorage(),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        { kind: "review", reviewers: reviewers.slice(0, 2), task: "review the diff" },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    const record = await runtime.snapshot(ReviewDoc, result.view.runId);
    assert.deepStrictEqual(
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- the optional chain short-circuits when the value is absent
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
    const json = jsonText({ disposition, note });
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
    if (EffectString.includes(text, "{")) return;
    assert.strictEqual(parseDisposition(text), undefined);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it("dispositions survive a reopen", async () => {
  const identity = await identityFor("s-1");
  const first = await openTestSession({
    identity,
    models: new HostModelAdapter(
      corpus(['{"disposition":"accepted"}', '{"disposition":"rejected"}']),
    ),
  });
  const result = await runIn(
    first,
    launch(
      { kind: "review", reviewers: reviewers.slice(0, 2), task: "review" },
      { runtime: first, catalogue: createCatalogue(), host, waitMs: 20_000 },
    ),
  );
  await first.close();

  const second = await openTestSession({ identity, models: new HostModelAdapter(corpus([])) });
  try {
    const session = await runIn(second, viewSession(second));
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

const deferred = (): { readonly promise: Promise<void>; readonly release: () => void } => {
  let release: () => void = () => {};
  // oxlint-disable-next-line effecttsgo/new-promise -- the host double's whole contract is a promise the test releases by hand
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

it("a detached review returns the group status without waiting", async () => {
  const held = deferred();
  const runtime = await openTestSession({
    identity: await identityFor("s-detached"),
    models: new HostModelAdapter(
      stubHostSource({
        text: '{"disposition":"accepted"}',
        hold: () => held.promise,
        holdAt: [1, 2],
      }),
    ),
    storage: new MemoryStorage(),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "review",
          task: "review the diff",
          reviewers: [{ agent: "reviewer" }, { agent: "reviewer" }],
          execution: "detached",
        },
        { runtime, catalogue: createCatalogue(), host, waitMs: 5_000 },
      ),
    );
    assert.notStrictEqual(result.view.status, "answered");
    assert.strictEqual(await runtime.snapshot(ReviewDoc, result.view.runId), undefined);
    assert.strictEqual((await runtime.snapshot(RunDoc, result.view.runId))?.execution, "detached");
    held.release();
    await waitFor(
      async () => (await runIn(runtime, viewRun(result.view.runId, runtime))).status === "answered",
      "the detached review settles",
      10_000,
    );
  } finally {
    await runtime.close();
  }
}, 20_000);

it("a review honours a reviewer's own budget", async () => {
  const runtime = await openTestSession({
    identity: await identityFor("s-budget"),
    models: new HostModelAdapter(
      corpus(['{"disposition":"accepted"}', '{"disposition":"accepted"}']),
    ),
    storage: new MemoryStorage(),
  });
  try {
    const result = await runIn(
      runtime,
      launch(
        {
          kind: "review",
          task: "review the diff",
          maxTurns: 120,
          reviewers: [{ agent: "reviewer", maxTurns: 40 }, { agent: "reviewer" }],
        },
        { runtime, catalogue: createCatalogue(), host, waitMs: 20_000 },
      ),
    );
    const parent = await runtime.snapshot(RunDoc, result.view.runId);
    const docs = [];
    for (const runId of parent?.childRunIds ?? []) {
      docs.push(await runtime.snapshot(RunDoc, runId));
    }
    assert.deepStrictEqual(
      EffectArray.map(docs, (doc) => doc?.maxTurns),
      [40, 120],
    );
  } finally {
    await runtime.close();
  }
}, 20_000);
