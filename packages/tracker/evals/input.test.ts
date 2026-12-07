/* oxlint-disable effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { CandidateClass, CompactionCandidate, Subject } from "../src/compaction/candidate.ts";
import { buildDigests, compactQuestions } from "../src/compaction/digest.ts";
import { formatItemRef } from "../src/core/deps.ts";
import type { StoredCase } from "./case-file.ts";
import { candidateViews, questionViews } from "./derive.ts";
import { candidatesOf, classifierInput, replayMatches } from "./input.ts";

const batch = [{ ref: "Work:1", text: "Cut the release branch" }];

/** The batch as done members of the stored list, the way the harvest writes it. */
const batchItems = (
  completed: readonly { ref: string; text: string; description?: string }[],
): readonly { id: number; text: string; description?: string; done: boolean; deps: never[] }[] =>
  completed.map((entry, index) => ({
    id: index + 1,
    text: entry.text,
    ...(entry.description === undefined ? {} : { description: entry.description }),
    done: true,
    deps: [],
  }));

const candidate = (
  id: number,
  text: string,
  cls: CandidateClass = "ready-queue",
  listName = "Work",
): CompactionCandidate => ({ class: cls, listName, id, text, completed: batch });

/** The subject a stored case of these candidates carries. */
const subjectFor = (candidates: readonly CompactionCandidate[]): Subject => ({
  chunk: {
    name: candidates[0]?.listName ?? "Work",
    members: candidates.map((entry) => formatItemRef(entry.listName, entry.id)),
    remaining: candidates.length,
    ordinal: 1,
  },
  marker:
    candidates[0] === undefined ? "" : formatItemRef(candidates[0].listName, candidates[0].id),
  candidates,
});

/** The inverse of `candidatesOf`: the stored case the harvest would have written. */
const stored = (candidates: readonly CompactionCandidate[]): StoredCase => ({
  caseId: "session.jsonl#0",
  session: { dir: "d", file: "session.jsonl" },
  at: "2026-01-01T00:00:00.000Z",
  index: 0,
  list: {
    id: 1,
    name: candidates[0]?.listName ?? "Work",
    // The batch's items are done members of the same list, as the harvest
    // stores them, so the batch and the list are independent copies.
    items: [
      ...batchItems(candidates[0]?.completed ?? batch),
      ...candidates.map((entry) => ({
        id: entry.id,
        text: entry.text,
        done: false,
        deps: [],
      })),
    ],
  },
  completed:
    candidates[0]?.completed.map((item) => ({
      ref: item.ref,
      text: item.text,
      ...(item.description === undefined ? {} : { description: item.description }),
    })) ?? [],
  candidates: candidateViews(buildDigests(candidates, [], subjectFor(candidates)), candidates),
  questions: questionViews(candidates, subjectFor(candidates)),
  frontier: candidates.length,
  itemCount: candidates.length,
  openCount: candidates.length,
  doneCount: 0,
  declaredDeps: 0,
});

describe("candidatesOf", () => {
  it("rebuilds the judged candidates in decision order", () => {
    const candidates = [
      candidate(3, "Research the adapter", "dependent-successor"),
      candidate(4, "Write the outline"),
    ];
    assert.deepEqual(candidatesOf(stored(candidates)), candidates);
  });

  it("splits a list name that holds a colon", () => {
    const candidates = [candidate(7, "Approve the scope", "ready-queue", "Phase: Q")];
    const rebuilt = candidatesOf(stored(candidates));
    assert.strictEqual(rebuilt[0]?.listName, "Phase: Q");
    assert.strictEqual(rebuilt[0]?.id, 7);
  });

  it("drops a candidate whose stored ref does not parse", () => {
    const caseFile = stored([candidate(3, "a")]);
    const altered = {
      ...caseFile,
      candidates: [...caseFile.candidates, { ...caseFile.candidates[0]!, ref: "not-a-ref" }],
    };
    assert.deepStrictEqual(
      candidatesOf(altered).map((entry) => entry.id),
      [3],
    );
  });

  it("gives every candidate the whole completed batch", () => {
    const candidates = [candidate(3, "a"), candidate(4, "b")];
    for (const rebuilt of candidatesOf(stored(candidates))) {
      assert.deepEqual(rebuilt.completed, batch);
    }
  });
});

describe("replayMatches", () => {
  it("accepts a case whose stored views reproduce", () => {
    assert.strictEqual(replayMatches(stored([candidate(3, "a"), candidate(4, "b")])), true);
  });

  it("accepts a case with no candidates", () => {
    assert.strictEqual(replayMatches(stored([])), true);
  });

  it("accepts a case whose candidate declarations reproduce", () => {
    const declared: CompactionCandidate = {
      ...candidate(3, "a"),
      description: "detail",
      refs: [{ kind: "path", path: "src/a.ts", symbol: "route" }],
      produces: [{ path: "out.md" }],
    };
    assert.strictEqual(replayMatches(stored([declared])), true);
  });

  it("rejects a case whose declared reference was altered", () => {
    const declared: CompactionCandidate = {
      ...candidate(3, "a"),
      refs: [{ kind: "path", path: "src/a.ts" }],
    };
    const caseFile = stored([declared]);
    const altered = {
      ...caseFile,
      candidates: [{ ...caseFile.candidates[0]!, refs: [] }],
    };
    assert.strictEqual(replayMatches(altered), false);
  });

  it("accepts a case whose completed item carries a description", () => {
    const declared: CompactionCandidate = {
      ...candidate(3, "a"),
      completed: [{ ref: "Work:1", text: "first", description: "detail" }],
    };
    assert.strictEqual(replayMatches(stored([declared])), true);
  });

  it("rejects a case whose candidate text was altered", () => {
    const caseFile = stored([candidate(3, "a")]);
    const altered = {
      ...caseFile,
      candidates: [{ ...caseFile.candidates[0]!, text: "something else" }],
    };
    assert.strictEqual(replayMatches(altered), false);
  });

  it("rejects a case whose completed batch no longer matches its list", () => {
    const caseFile = stored([candidate(3, "a")]);
    const altered = {
      ...caseFile,
      completed: [{ ref: "Work:1", text: "some other work" }],
    };
    assert.strictEqual(replayMatches(altered), false);
  });

  it("rejects a case whose completed ref names another list", () => {
    const caseFile = stored([candidate(3, "a")]);
    const altered = {
      ...caseFile,
      completed: [{ ref: "Home:1", text: batch[0]!.text }],
    };
    assert.strictEqual(replayMatches(altered), false);
  });

  it("rejects a case whose completed batch names an item the list lost", () => {
    const caseFile = stored([candidate(3, "a")]);
    const altered = {
      ...caseFile,
      list: { ...caseFile.list, items: caseFile.list.items.filter((item) => item.id !== 1) },
    };
    assert.strictEqual(replayMatches(altered), false);
  });

  it("rejects a case whose class was altered", () => {
    const caseFile = stored([candidate(3, "a", "dependent-successor")]);
    const altered = {
      ...caseFile,
      candidates: [{ ...caseFile.candidates[0]!, class: "ready-queue" }],
    };
    assert.strictEqual(replayMatches(altered), false);
  });
});

describe("classifierInput", () => {
  it("reproduces the digest and the questions", () => {
    const candidates = [candidate(3, "a", "dependent-successor"), candidate(4, "b")];
    const input = classifierInput(stored(candidates));
    assert.deepEqual(input.digest, buildDigests(candidates, [], subjectFor(candidates)));
    assert.deepEqual(input.questions, compactQuestions(candidates, subjectFor(candidates)));
    assert.strictEqual(input.questions.length, 2);
  });

  it("reproduces a digest with a candidate description", () => {
    const candidates = [{ ...candidate(3, "a"), description: "detail" }];
    const input = classifierInput(stored(candidates));
    assert.deepEqual(input.digest, buildDigests(candidates, [], subjectFor(candidates)));
  });
});

describe("the next-chunk replay", () => {
  /** The stored case the harvest writes for a next chunk. */
  const chunked = (): StoredCase => {
    const candidates = [
      candidate(2, "Wire the router", "dependent-successor"),
      candidate(3, "Write the test"),
    ];
    const subject = {
      chunk: { name: "Work", members: ["Work:2", "Work:3"], remaining: 2, ordinal: 1 },
      marker: "Work:2",
      candidates,
    };
    return {
      caseId: "session.jsonl#0",
      session: { dir: "d", file: "session.jsonl" },
      at: "2026-01-01T00:00:00.000Z",
      index: 0,
      list: {
        id: 1,
        name: "Work",
        markerId: 2,
        strict: false,
        items: [
          ...batchItems(batch),
          ...candidates.map((entry) => ({
            id: entry.id,
            text: entry.text,
            done: false,
            deps: [],
          })),
        ],
      },
      completed: batch,
      candidates: candidateViews(buildDigests(candidates, [], subject), candidates),
      questions: questionViews(candidates, subject),
      frontier: 2,
      itemCount: 2,
      openCount: 2,
      doneCount: 0,
      declaredDeps: 0,
      marker: "Work:2",
      justCompleted: ["Work:1"],
      boundary: "unproven",
    };
  };

  it("replays the next-chunk digest and questions exactly", () => {
    const storedCase = chunked();
    assert.strictEqual(replayMatches(storedCase), true);

    const input = classifierInput(storedCase);
    assert.deepStrictEqual(input.digest.chunk, storedCase.candidates[0]!.chunk);
    assert.strictEqual(input.digest.marker, "Work:2");
    assert.deepStrictEqual(
      input.questions.map((question) => question.key),
      storedCase.questions.map((question) => question.key),
    );
    assert.deepStrictEqual(
      input.questions.map((question) => question.question.instructions),
      storedCase.questions.map((question) => question.instructions),
    );
  });
});
