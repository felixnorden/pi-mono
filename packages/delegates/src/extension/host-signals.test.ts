import assert from "node:assert/strict";
import { it } from "vitest";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { readHostSignals } from "./host-signals.ts";

it("reads tools and extension commands, not skill or prompt commands", () => {
  const stub = makeStubPi({
    tools: [{ name: "subagent", source: "npm:pi-subagents" }],
    commands: [
      { name: "subagents", source: "npm:pi-subagents" },
      { name: "skill:pi-subagents", source: "npm:pi-subagents", kind: "skill" },
      { name: "review", source: "npm:pi-subagents", kind: "prompt" },
    ],
  });
  stub.activate();

  assert.deepStrictEqual(readHostSignals(stub.api), {
    tools: [{ name: "subagent", source: "npm:pi-subagents" }],
    commands: [{ name: "subagents", source: "npm:pi-subagents" }],
  });
});
