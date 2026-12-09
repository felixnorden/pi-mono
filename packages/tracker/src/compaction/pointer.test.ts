import { assert, it } from "@effect/vitest";
import type { CompactionCandidate, Subject } from "./candidate.ts";
import { resumePointer } from "./pointer.ts";
import { String as EffectString } from "effect";

const candidate: CompactionCandidate = {
  class: "dependent-successor",
  listName: "Work",
  id: 2,
  text: "second slice",
  completed: [{ ref: "Work:1", text: "first slice" }],
};

const subject: Subject = {
  chunk: { name: "Work", members: ["Work:2", "Work:3"], remaining: 2, ordinal: 1 },
  marker: "Work:2",
  candidates: [candidate],
};

it("the resume note names the item, the group tag and the count", () => {
  assert.strictEqual(
    resumePointer(subject),
    "Continue list Work. Next: #2 (group ‹1›, 2 items left): second slice. Titles and descriptions survived the summary, so read the rest from disk.",
  );
});

it("the resume note says what survived when no candidate is left", () => {
  assert.strictEqual(
    resumePointer({ ...subject, candidates: [] }),
    "Continue list Work. Titles and descriptions survived the summary, so read the rest from disk.",
  );
});

it("resumePointer reads as a continuation of the current work", () => {
  const pointer = resumePointer(subject);
  // A continuation, not a new request: it must not open by soliciting new work.
  assert.isFalse(EffectString.includes(EffectString.toLowerCase(pointer), "please"));
  assert.isFalse(EffectString.includes(EffectString.toLowerCase(pointer), "new task"));
});

it("the resume note says one item, not one items", () => {
  const single: Subject = { ...subject, chunk: { ...subject.chunk, remaining: 1 } };
  assert.include(resumePointer(single), "1 item left");
});
