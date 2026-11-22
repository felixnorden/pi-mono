import assert from "node:assert/strict";
import { it } from "vitest";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { defineAgent } from "../domain/definitions.ts";
import { nullLogSink } from "../runtime/log.ts";
import { registerDelegatesCommand } from "./commands.ts";

it("the delegates command lists each definition's declared skills", async () => {
  const stub = makeStubPi();
  registerDelegatesCommand(stub.api, {
    definitions: [
      defineAgent({
        name: "tester",
        role: "Test agent",
        prompt: { role: "You test." },
        tools: ["read"],
        extensions: [],
        approval: { gates: [] },
        skills: ["alpha", "beta"],
      }),
    ],
    log: () => nullLogSink,
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);
  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(notice.includes("skills: alpha, beta"), notice);
});
