import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Record as EffectRecord, String as EffectString } from "effect";
import { jsonText, PROPERTY_RUNS } from "@ftrdotdev/pi-test-kit";
import { pendingCompletionArbitrary } from "../../test-support/generators.ts";
import { digestOf } from "../../test-support/doubles.ts";
import { NEEDS_CONTEXT_LABEL, NEEDS_NONE_LABEL } from "./classifier.ts";
import type { CompactionCandidate, Subject } from "./candidate.ts";
import {
  DESCRIPTION_LIMIT,
  PRODUCT_CAP,
  QUESTION_KEY_PREFIX,
  REFERENCE_CAP,
  buildDigests,
  compactQuestions,
  questionKey,
} from "./digest.ts";
import type { ResolvedProduct, ResolvedReference } from "./observations.ts";

const dependent: CompactionCandidate = {
  class: "dependent-successor",
  listName: "Work",
  id: 2,
  text: "second",
  completed: [{ ref: "Work:1", text: "first" }],
};

const readyQueue: CompactionCandidate = {
  class: "ready-queue",
  listName: "Work",
  id: 3,
  text: "third",
  completed: [{ ref: "Work:1", text: "first" }],
};

const noFacts: readonly { references: []; products: [] }[] = [];

/** The next chunk the fixtures belong to. */
const subject: Subject = {
  chunk: { name: "Work", members: ["Work:2", "Work:3"], remaining: 2, ordinal: 1 },
  marker: "Work:2",
  candidates: [dependent, readyQueue],
};

it("buildDigests carries only the candidates, the completed batch, and the survival instruction", () => {
  const digest = buildDigests([dependent], noFacts, subject);
  assert.deepStrictEqual(EffectRecord.keys(digest).sort(), [
    "candidates",
    "chunk",
    "completed",
    "marker",
    "survival",
  ]);
});

it("buildDigests lists one entry per candidate with its class and relationship", () => {
  const digest = digestOf([dependent, readyQueue], noFacts, subject);
  assert.deepStrictEqual(digest.candidates, [
    {
      ref: "Work:2",
      text: "second",
      class: "dependent-successor",
      relationship: "depends on earlier work in group ‹1› (head Work:2)",
      references: [],
      products: [],
    },
    {
      ref: "Work:3",
      text: "third",
      class: "ready-queue",
      relationship: "independent of group ‹1› (head Work:2)",
      references: [],
      products: [],
    },
  ]);
});

it("buildDigests carries the completed batch once as prior work", () => {
  const digest = digestOf([dependent, readyQueue], noFacts, subject);
  assert.deepStrictEqual(digest.completed, [{ ref: "Work:1", text: "first" }]);
});

// ---------------------------------------------------------------------------
// Slice 6: descriptions, declarations, and the survival instruction
// ---------------------------------------------------------------------------

it("buildDigests carries a long description as its first paragraph with a named cut", () => {
  const first = EffectString.repeat("a", DESCRIPTION_LIMIT + 50);
  const candidate: CompactionCandidate = {
    ...readyQueue,
    description: `${first}\n\nsecond paragraph`,
  };
  const digest = digestOf([candidate], noFacts, subject);
  const description = digest.candidates[0]!.description!;
  assert.strictEqual(
    description,
    `${EffectString.repeat("a", DESCRIPTION_LIMIT)}… [50 more characters]`,
  );
  assert.notInclude(description, "second paragraph");
});

it("buildDigests carries a description that is already one short paragraph unchanged", () => {
  const candidate: CompactionCandidate = { ...readyQueue, description: "one line" };
  const digest = digestOf([candidate], noFacts, subject);
  assert.strictEqual(digest.candidates[0]!.description, "one line");
});

it("buildDigests caps references at eight and products at four with a marker", () => {
  const refs = Array.from({ length: 10 }, (_value, index) => ({
    kind: "path" as const,
    path: `src/f${index}.ts`,
  }));
  const produces = Array.from({ length: 6 }, (_value, index) => ({ path: `src/p${index}.ts` }));
  const references: ResolvedReference[] = EffectArray.map(refs, (reference) => ({
    reference,
    state: "readable",
  }));
  const products: ResolvedProduct[] = EffectArray.map(produces, (product) => ({
    product,
    state: "exists",
  }));
  const digest = digestOf([{ ...readyQueue, refs, produces }], [{ references, products }], subject);
  const candidate = digest.candidates[0]!;
  assert.strictEqual(candidate.references.length, REFERENCE_CAP);
  assert.strictEqual(candidate.products.length, PRODUCT_CAP);
  assert.strictEqual(candidate.referenceCut, "… [2 more references declared]");
  assert.strictEqual(candidate.productCut, "… [2 more products declared]");
});

it("buildDigests carries a declared decision as a fact and never asserts it is archived", () => {
  const refs = [{ kind: "decision" as const, topic: "storage shape" }];
  const digest = digestOf(
    [{ ...readyQueue, refs }],
    [{ references: [{ reference: refs[0]!, state: "unresolved" }], products: [] }],
    subject,
  );
  assert.deepStrictEqual(digest.candidates[0]!.references, [
    { kind: "decision", topic: "storage shape", state: "unresolved" },
  ]);
  assert.notInclude(jsonText(digest), "archived");
});

it("buildDigests carries the survival instruction and no transcript text", () => {
  const digest = digestOf([dependent], noFacts, subject);
  assert.include(digest.survival, "transcript");
  assert.include(digest.survival, "description");
  assert.notInclude(jsonText(digest), "assistant said");
  assert.notInclude(jsonText(digest), "tool-call");
});

it("compactQuestions keys each question by its candidate reference and index", () => {
  const questions = compactQuestions([dependent, readyQueue], subject);
  assert.deepStrictEqual(
    EffectArray.map(questions, (entry) => entry.key),
    [questionKey("Work:2", 0), questionKey("Work:3", 1)],
  );
  assert.strictEqual(questions[0]!.key, `${QUESTION_KEY_PREFIX}.Work_2.0`);
});

it("compactQuestions asks one two-label choice question per candidate", () => {
  const questions = compactQuestions([dependent, readyQueue], subject);
  assert.strictEqual(questions.length, 2);
  for (const { question } of questions) {
    assert.strictEqual(question.type, "choice");
    if (question.type !== "choice") continue;
    assert.isAtLeast(question.instructions.length, 1);
    assert.deepStrictEqual(
      EffectRecord.keys(question.criteria).sort(),
      [NEEDS_CONTEXT_LABEL, NEEDS_NONE_LABEL].sort(),
    );
    assert.isAtLeast(question.criteria[NEEDS_CONTEXT_LABEL]!.length, 1);
    assert.isAtLeast(question.criteria[NEEDS_NONE_LABEL]!.length, 1);
  }
});

it("names the head by identity, whatever order the candidates arrive in", () => {
  // The marker heads the chunk; a caller that lists a later member first must
  // not make the classifier call that member the head.
  const [later, head] = compactQuestions([readyQueue, dependent], subject);
  assert.include(later!.question.instructions, "a later member of group ‹1›");
  assert.include(head!.question.instructions, "the head of group ‹1›");
});

it("compactQuestions uses the class-specific wording", () => {
  const [dependentQuestion, queueQuestion] = compactQuestions([dependent, readyQueue], subject);
  assert.include(dependentQuestion!.question.instructions, "it follows");
  assert.include(queueQuestion!.question.instructions, "completed work");
  assert.notStrictEqual(
    dependentQuestion!.question.instructions,
    queueQuestion!.question.instructions,
  );
});

/** One candidate per item of a pending completion, for key-shape properties. */
const candidatesOfPending = (pending: {
  readonly list: {
    readonly name: string;
    readonly items: readonly { readonly id: number; readonly title: string }[];
  };
}): readonly CompactionCandidate[] =>
  EffectArray.map(pending.list.items, (item) => ({
    class: "ready-queue",
    listName: pending.list.name,
    id: item.id,
    text: item.title,
    completed: [],
  }));

/** The subject those candidates belong to. */
const subjectOfPending = (pending: {
  readonly list: {
    readonly name: string;
    readonly items: readonly { readonly id: number; readonly title: string }[];
  };
}): Subject => {
  const candidates = candidatesOfPending(pending);
  const refOf = (candidate: CompactionCandidate): string => `${candidate.listName}:${candidate.id}`;
  return {
    chunk: {
      name: pending.list.name,
      members: EffectArray.map(candidates, refOf),
      remaining: candidates.length,
      ordinal: 1,
    },
    marker: candidates[0] === undefined ? "" : refOf(candidates[0]),
    candidates,
  };
};

it.prop(
  "a question key is provider-safe for any reference",
  { pending: pendingCompletionArbitrary },
  ({ pending }) => {
    const candidates = candidatesOfPending(pending);
    const questions = compactQuestions(candidates, subjectOfPending(pending));
    assert.strictEqual(questions.length, candidates.length);
    for (const { key } of questions) assert.match(key, /^[A-Za-z0-9_.-]{1,100}$/);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

it.prop(
  "question keys are unique within one candidate list",
  { pending: pendingCompletionArbitrary },
  ({ pending }) => {
    const keys = EffectArray.map(
      compactQuestions(candidatesOfPending(pending), subjectOfPending(pending)),
      (entry) => entry.key,
    );
    assert.strictEqual(new Set(keys).size, keys.length);
  },
  { arbitrary: { runs: PROPERTY_RUNS } },
);

// ---------------------------------------------------------------------------
// The next-chunk digest
// ---------------------------------------------------------------------------

it("the digest names the chunk by its members, the marker, and the remaining count", () => {
  const digest = buildDigests([dependent, readyQueue], noFacts, subject);
  assert.deepStrictEqual(digest.chunk, {
    name: "Work",
    members: ["Work:2", "Work:3"],
    remaining: 2,
    ordinal: 1,
  });
  assert.strictEqual(digest.marker, "Work:2");
});

it("there is one two-label question per judged member and none for done members", () => {
  const questions = compactQuestions([dependent, readyQueue], subject);
  assert.strictEqual(questions.length, 2);
  assert.deepStrictEqual(
    EffectArray.map(questions, (question) => question.key),
    [questionKey("Work:2", 0), questionKey("Work:3", 1)],
  );
  for (const question of questions) {
    assert.strictEqual(question.question.type, "choice");
    assert.deepStrictEqual(
      EffectRecord.keys(question.question.criteria as Readonly<Record<string, string>>).sort(),
      [NEEDS_CONTEXT_LABEL, NEEDS_NONE_LABEL].sort(),
    );
  }
});

it("the marker question and a later member's question are worded apart", () => {
  const [head, later] = compactQuestions([dependent, readyQueue], subject);
  assert.include(head!.question.instructions, "the head of group ‹1›");
  assert.include(later!.question.instructions, "a later member of group ‹1›");
});

it("relationship is chunk-relative", () => {
  const digest = buildDigests([dependent, readyQueue], noFacts, subject);
  const candidates = digest.candidates as Array<{ relationship: string }>;
  assert.include(candidates[0]!.relationship, "group ‹1› (head Work:2)");
  assert.notInclude(candidates[1]!.relationship, "independent of Work:1");
});

it("the digest is descriptive and carries no threshold, band or magnitude", () => {
  const digest = buildDigests([dependent], noFacts, subject);
  const keys = EffectRecord.keys(digest).sort();
  assert.deepStrictEqual(keys, ["candidates", "chunk", "completed", "marker", "survival"]);
  const serialized = jsonText(digest);
  for (const word of ["threshold", "band", "percent", "floor", "magnitude"]) {
    assert.notInclude(serialized, word);
  }
});

it("the chunk digest keeps the caps", () => {
  const many: CompactionCandidate = {
    ...dependent,
    refs: Array.from({ length: 10 }, (_value, index) => ({
      kind: "path" as const,
      path: `src/f${index}.ts`,
    })),
  };
  const digest = buildDigests(
    [many],
    [
      {
        references: EffectArray.map(many.refs ?? [], (reference) => ({
          reference,
          state: "readable" as const,
        })),
        products: [],
      },
    ],
    subject,
  );
  const candidate = (digest.candidates as Array<{ references: unknown[] }>)[0]!;
  assert.strictEqual(candidate.references.length, REFERENCE_CAP);
});
