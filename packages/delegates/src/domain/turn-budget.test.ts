import { assert, it } from "@effect/vitest";
import { resolveMaxTurns } from "./turn-budget.ts";

const full = {
  child: 60,
  request: 80,
  definition: 100,
  configDefault: 120,
  ceiling: 400,
};

it("the resolver takes the first present level", () => {
  assert.strictEqual(resolveMaxTurns(full), 60);
  assert.strictEqual(resolveMaxTurns({ ...full, child: undefined }), 80);
  assert.strictEqual(resolveMaxTurns({ ...full, child: undefined, request: undefined }), 100);
  assert.strictEqual(
    resolveMaxTurns({
      configDefault: full.configDefault,
      ceiling: full.ceiling,
    }),
    120,
  );
});

it("a value above the ceiling clamps silently", () => {
  const resolved = resolveMaxTurns({ child: 9_000, configDefault: 120, ceiling: 400 });
  assert.strictEqual(resolved, 400);
  assert.strictEqual(typeof resolved, "number");
});

it("an unusable budget floors at one round", () => {
  // The wire accepts any finite number; a zero or negative budget would end the
  // child before its first round.
  assert.strictEqual(resolveMaxTurns({ child: 0, configDefault: 120, ceiling: 400 }), 1);
  assert.strictEqual(resolveMaxTurns({ child: -5, configDefault: 120, ceiling: 400 }), 1);
  assert.strictEqual(resolveMaxTurns({ request: 0, configDefault: 120, ceiling: 400 }), 1);
});
