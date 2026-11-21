import assert from "node:assert/strict";
import { it } from "vitest";
import { coexistenceVerdict } from "./guard.ts";

const REMOVAL = "pi remove npm:pi-subagents";

it("the verdict refuses a string package source", () => {
  const verdict = coexistenceVerdict({
    packages: ["npm:pi-subagents"],
    tools: [],
    commands: [],
  });
  assert.strictEqual(verdict.kind, "refused");
  if (verdict.kind !== "refused") return;
  assert.strictEqual(verdict.conflict, "pi-subagents");
  assert.ok(verdict.message.includes("pi-delegates"), verdict.message);
  assert.ok(verdict.message.includes("pi-subagents"), verdict.message);
  assert.ok(verdict.message.includes(REMOVAL), verdict.message);
});

it("the verdict refuses an object source, a tool source and a command source", () => {
  const verdicts = [
    coexistenceVerdict({
      packages: [{ source: "npm:pi-subagents@^0.70.1" }],
      tools: [],
      commands: [],
    }),
    coexistenceVerdict({
      packages: [],
      tools: [{ name: "subagent", source: "npm:pi-subagents" }],
      commands: [],
    }),
    coexistenceVerdict({
      packages: [],
      tools: [],
      commands: [{ name: "subagents", source: "/pkg/node_modules/pi-subagents" }],
    }),
  ];
  for (const verdict of verdicts) {
    assert.strictEqual(verdict.kind, "refused");
    if (verdict.kind !== "refused") continue;
    assert.ok(verdict.message.includes(REMOVAL), verdict.message);
  }
});

it("the verdict clears when nothing from pi-subagents is visible", () => {
  const verdict = coexistenceVerdict({
    packages: ["npm:@ftrdotdev/pi-qrspi"],
    tools: [{ name: "tracker", source: "npm:@ftrdotdev/pi-tracker" }],
    commands: [{ name: "tracker", source: "npm:@ftrdotdev/pi-tracker" }],
  });
  assert.deepStrictEqual(verdict, { kind: "clear" });
});
