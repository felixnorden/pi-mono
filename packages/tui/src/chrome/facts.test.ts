import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Record as EffectRecord, Option } from "effect";
import { DECLARATIONS, defaultEnabledFacts, declarationsFor, SURFACES } from "./declarations.ts";
import type { FactId, FactRecord, SurfaceId } from "./facts.ts";
import { FACTS, QUANTITY_EXCEPTIONS, factsFor } from "./facts.ts";

const SURFACE_IDS: readonly SurfaceId[] = ["footer", "header", "notify", "border"];

/** One declared segment by surface and id, or a readable failure. */
const declaration = (surface: SurfaceId, id: string) => {
  const found = Option.getOrUndefined(
    EffectArray.findFirst(declarationsFor(surface), (entry) => entry.id === id),
  );
  assert.ok(found, `expected a ${surface} declaration for "${id}", got none`);
  return found;
};

it("every fact has exactly one owning surface", () => {
  // Arrange: the registry.
  const facts: readonly FactRecord[] = EffectRecord.values(FACTS);

  // Act: read every record.
  // Assert: the declared set is complete and each record is coherent.
  assert.strictEqual(facts.length, 23);
  for (const fact of facts) {
    assert.ok(SURFACE_IDS.includes(fact.owner), `${fact.id}: unknown owner ${fact.owner}`);
    assert.strictEqual(
      FACTS[fact.id as FactId].id,
      fact.id,
      `${fact.id}: record key and id disagree`,
    );
    if (fact.key !== undefined) {
      assert.strictEqual(typeof fact.label, "string", `${fact.id}: a key needs a label`);
    }
  }
});

it("no quantity is owned by two facts unless the exception is declared", () => {
  // Arrange: the registry and the declared exceptions.
  const facts: readonly FactRecord[] = EffectRecord.values(FACTS);

  // Act: group facts by their user-visible quantity.
  const byQuantity = new Map<string, FactId[]>();
  for (const fact of facts) {
    byQuantity.set(fact.quantity, [...(byQuantity.get(fact.quantity) ?? []), fact.id]);
  }

  // Assert: exactly three declared exceptions, each coherent.
  assert.strictEqual(QUANTITY_EXCEPTIONS.length, 3);
  assert.deepStrictEqual(
    EffectArray.map(QUANTITY_EXCEPTIONS, (entry) => entry.quantity),
    ["tokens", "cost", "duration"],
  );
  assert.deepStrictEqual(
    EffectArray.map(QUANTITY_EXCEPTIONS, (entry) => [...entry.facts]),
    [
      ["contextOccupancy", "tokenCounts", "turnTokens"],
      ["cost", "turnCostRate"],
      ["workTimer", "turnDuration"],
    ],
  );
  for (const entry of QUANTITY_EXCEPTIONS) {
    for (const fact of entry.facts) {
      const record = FACTS[fact];
      assert.ok(record, `expected a fact "${fact}", got undefined`);
      assert.strictEqual(
        record.quantity,
        entry.quantity,
        `${fact}: declared ${entry.quantity} but records ${record.quantity}`,
      );
    }
  }
  const declared = new Set<string>(EffectArray.map(QUANTITY_EXCEPTIONS, (entry) => entry.quantity));
  for (const [quantity, owners] of byQuantity) {
    if (owners.length >= 2) {
      assert.ok(declared.has(quantity), `duplicate quantity "${quantity}" is undeclared`);
    }
  }
});

it("a fact is declared on its owner and nowhere else", () => {
  // Arrange: the declarations and the registry.
  assert.strictEqual(declaration("footer", "cwd").fact, "cwd");
  assert.strictEqual(declaration("border", "editorStatus").fact, "workState");
  assert.strictEqual(declaration("header", "version").fact, "version");
  assert.strictEqual(declaration("notify", "turnTps").fact, "turnTps");

  // Act: every declared fact, by surface.
  const seen = new Map<FactId, SurfaceId>();
  for (const surface of SURFACE_IDS) {
    const declarations = DECLARATIONS[surface] ?? [];
    const priorities = new Set<number>();
    for (const entry of declarations) {
      const record = FACTS[entry.fact];
      assert.ok(record, `${surface}/${entry.id}: unknown fact ${entry.fact}`);
      assert.strictEqual(
        record.owner,
        surface,
        `${surface}/${entry.id}: fact ${entry.fact} is owned by ${record.owner}`,
      );
      assert.strictEqual(
        seen.get(entry.fact),
        undefined,
        `${entry.fact}: declared on ${seen.get(entry.fact)} and ${surface}`,
      );
      seen.set(entry.fact, surface);
      assert.ok(
        !priorities.has(entry.priority),
        `${surface}/${entry.id}: priority ${entry.priority} is not unique`,
      );
      priorities.add(entry.priority);
    }
  }
});

it("each surface lists its declarations in descending priority", () => {
  // Assert: declaration order is the composer's output order, so the whole
  // list must read highest priority first; priorities are globally unique.
  for (const surface of SURFACE_IDS) {
    const priorities = EffectArray.map(DECLARATIONS[surface] ?? [], (entry) => entry.priority);
    for (let index = 1; index < priorities.length; index += 1) {
      assert.ok(priorities[index - 1]! > priorities[index]!, `${surface}: priorities must descend`);
    }
  }
});

it("each surface's declared ceiling equals its default-enabled field count", () => {
  // Arrange: every surface and its default-enabled fitted facts.
  const fittedDefaultCount = (surface: SurfaceId): number => {
    const unfitted = new Set(SURFACES[surface]?.unfittedLines ?? []);
    const declared = EffectArray.filter(
      declarationsFor(surface),
      (entry) => !unfitted.has(entry.line),
    );
    return EffectArray.filter(defaultEnabledFacts(surface), (fact) =>
      EffectArray.some(declared, (entry) => entry.fact === fact),
    ).length;
  };

  // Act/Assert: the declared constant is the derived count, and the named
  // ceilings are the design's.
  assert.strictEqual(SURFACES.footer?.maxFields, 10);
  assert.strictEqual(SURFACES.notify?.maxFields, 3);
  assert.strictEqual(SURFACES.border?.maxFields, 3);
  assert.strictEqual(SURFACES.header?.maxFields, 1);
  for (const surface of SURFACE_IDS) {
    assert.strictEqual(
      SURFACES[surface].maxFields,
      fittedDefaultCount(surface),
      `${surface}: maxFields drifted from the default-enabled field count`,
    );
  }
  assert.deepStrictEqual(
    EffectArray.map(factsFor("footer"), (fact) => fact.id),
    [
      "cwd",
      "gitBranch",
      "gitStatus",
      "gitCommit",
      "runtime",
      "workTimer",
      "workSplit",
      "contextOccupancy",
      "tokenCounts",
      "cost",
      "modelIdentity",
      "thinking",
      "extensionStatuses",
    ],
  );
});
