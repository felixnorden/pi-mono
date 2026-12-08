import { assert, it } from "@effect/vitest";
import { String as EffectString } from "effect";
import { coexistenceVerdict } from "./guard.ts";

const REMOVAL = "pi remove npm:pi-subagents";

it("the verdict refuses a tool from pi-subagents", () => {
  const verdict = coexistenceVerdict({
    tools: [{ name: "subagent", source: "npm:pi-subagents" }],
    commands: [],
  });
  assert.strictEqual(verdict.kind, "refused");
  if (verdict.kind !== "refused") return;
  assert.strictEqual(verdict.conflict, "pi-subagents");
  assert.ok(EffectString.includes(verdict.message, "pi-delegates"), verdict.message);
  assert.ok(EffectString.includes(verdict.message, "pi-subagents"), verdict.message);
  assert.ok(EffectString.includes(verdict.message, "enabled"), verdict.message);
  assert.ok(EffectString.includes(verdict.message, REMOVAL), verdict.message);
});

it("the verdict refuses a command from pi-subagents", () => {
  const verdicts = [
    coexistenceVerdict({
      tools: [],
      commands: [{ name: "subagents", source: "npm:pi-subagents@^0.70.1" }],
    }),
    coexistenceVerdict({
      tools: [],
      commands: [{ name: "subagents", source: "/pkg/node_modules/pi-subagents" }],
    }),
  ];
  for (const verdict of verdicts) {
    assert.strictEqual(verdict.kind, "refused");
    if (verdict.kind !== "refused") continue;
    assert.ok(EffectString.includes(verdict.message, REMOVAL), verdict.message);
  }
});

it("the verdict clears when only unrelated extensions are loaded", () => {
  const verdict = coexistenceVerdict({
    tools: [{ name: "tracker", source: "npm:@ftrdotdev/pi-tracker" }],
    commands: [{ name: "tracker", source: "npm:@ftrdotdev/pi-tracker" }],
  });
  assert.deepStrictEqual(verdict, { kind: "clear" });
});

it("the verdict clears when no extension is loaded", () => {
  assert.deepStrictEqual(coexistenceVerdict({ tools: [], commands: [] }), { kind: "clear" });
});
