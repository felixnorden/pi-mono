/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { readJsonl } from "./case-file.ts";
import { CORPUS_PASSES } from "./corpus.ts";
import { LABEL_PASSES, partitionByPass, passOf, passOfRecord, type LabelPass } from "./pass.ts";

const LABELS_PATH = fileURLToPath(new URL("data/labels.jsonl", import.meta.url));
/** The corpus is a local, gitignored artifact; a clean clone skips these cases. */
const hasCorpus = existsSync(LABELS_PATH);

if (!hasCorpus) {
  it.skip(`corpus-dependent cases skipped: ${LABELS_PATH} is absent; regenerate it with bun run eval:label`, () => {});
}

describe("passOf", () => {
  it("splits the recorded cutoffs", () => {
    assert.strictEqual(passOf("2026-10-05T17:50:00.000Z"), "pass1");
    assert.strictEqual(passOf("2026-10-06T15:23:00.000Z"), "pass2");
    assert.strictEqual(passOf("2026-10-06T17:01:00.000Z"), "pass3");
  });

  it("counts a cutoff itself in the later pass", () => {
    assert.strictEqual(passOf("2026-10-06T00:00:00.000Z"), "pass2");
    assert.strictEqual(passOf("2026-10-06T17:00:00.000Z"), "pass3");
  });
});

describe("partitionByPass", () => {
  it.skipIf(!hasCorpus)("reproduces the recorded sizes", () => {
    const rows = readJsonl<{ readonly caseId: string; readonly at: string }>(LABELS_PATH);
    const parts = partitionByPass(rows);
    assert.strictEqual(parts.get("pass1")!.length, 811);
    assert.strictEqual(parts.get("pass2")!.length, 265);
    assert.strictEqual(parts.get("pass3")!.length, 309);

    // No case carries labels from two passes, so the case sets stay disjoint.
    const casesOf = (pass: LabelPass): ReadonlySet<string> =>
      new Set(parts.get(pass)!.map((row) => row.caseId));
    const first = casesOf("pass1");
    const second = casesOf("pass2");
    const third = casesOf("pass3");
    for (const other of [second, third]) {
      for (const caseId of other) assert.strictEqual(first.has(caseId), false, caseId);
    }
    for (const caseId of third) assert.strictEqual(second.has(caseId), false, caseId);
  });

  it("keeps every row and the pass order", () => {
    const rows = [
      { at: "2026-10-05T00:00:00.000Z" },
      { at: "2026-10-06T10:00:00.000Z" },
      { at: "2026-10-06T18:00:00.000Z" },
    ];
    const parts = partitionByPass(rows);
    assert.deepStrictEqual([...parts.keys()], [...LABEL_PASSES]);
    assert.deepStrictEqual(
      LABEL_PASSES.map((pass) => parts.get(pass)!.length),
      [1, 1, 1],
    );
  });
});

describe("passOfRecord", () => {
  it("uses the explicit pass when the record carries one", () => {
    assert.strictEqual(
      passOfRecord({ at: "2026-10-05T00:00:00.000Z", pass: CORPUS_PASSES[0] }),
      CORPUS_PASSES[0],
    );
  });

  it("falls back to the timestamp split for an old record", () => {
    assert.strictEqual(passOfRecord({ at: "2026-10-05T00:00:00.000Z" }), "pass1");
  });
});
