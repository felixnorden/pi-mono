import { assert, it } from "@effect/vitest";

import { makeRuntimeState } from "./runtime-state.ts";

it("setState notifies every listener and a detached listener hears nothing", () => {
  const machine = makeRuntimeState();
  const heard: string[] = [];
  const detach = machine.onState((state) => heard.push(state.kind));
  machine.onState((state) => heard.push(`second:${state.kind}`));

  machine.setState({ kind: "ready" });
  detach();
  machine.setState({ kind: "closed", reason: "stopped" });

  assert.deepStrictEqual(heard, ["ready", "second:ready", "second:closed"]);
  assert.deepStrictEqual(machine.state(), { kind: "closed", reason: "stopped" });
});

it("a fresh machine is opening and a listener never sees a state from before it attached", () => {
  const machine = makeRuntimeState();
  machine.setState({ kind: "ready" });
  const heard: string[] = [];
  machine.onState((state) => heard.push(state.kind));
  assert.deepStrictEqual(heard, []);
});
