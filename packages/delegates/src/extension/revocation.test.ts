import { assert, it } from "@effect/vitest";
import { String as EffectString } from "effect";
import {
  closeWithin,
  droppedOwn,
  noticeFor,
  OWN_TOOL_NAMES,
  stderrLineFor,
  withoutOwn,
  type RefusedVerdict,
} from "./revocation.ts";

const refused: RefusedVerdict = {
  kind: "refused",
  conflict: "pi-subagents",
  message: "@ftrdotdev/pi-delegates cannot load while pi-subagents is enabled.",
};

it("the filter removes exactly the three own names", () => {
  assert.deepStrictEqual(OWN_TOOL_NAMES, [
    "delegate_launch",
    "delegate_control",
    "delegate_status",
  ]);
  assert.deepStrictEqual(
    withoutOwn(["read", "delegate_launch", "delegate_control", "delegate_status", "bash"]),
    ["read", "bash"],
  );
});

it("the filter keeps the host order", () => {
  assert.deepStrictEqual(withoutOwn(["bash", "delegate_status", "read"]), ["bash", "read"]);
});

it("the filter is pure", () => {
  const active = ["read", "delegate_launch", "bash"];
  const first = withoutOwn(active);
  const second = withoutOwn(active);
  assert.deepStrictEqual(first, ["read", "bash"]);
  assert.deepStrictEqual(second, first);
  assert.deepStrictEqual(active, ["read", "delegate_launch", "bash"]);
});

it("the notice states the shutdown and the readable runs", () => {
  const notice = noticeFor(refused);
  assert.ok(EffectString.startsWith(notice, refused.message), notice);
  assert.ok(EffectString.includes(notice, "resume"), notice);
  assert.ok(!EffectString.includes(notice, "parked"), notice);
});

it("the stderr form of the notice is one line", () => {
  const line = stderrLineFor(refused);
  assert.ok(!EffectString.includes(line, "\n"), line);
  assert.ok(EffectString.startsWith(line, refused.message), line);
  assert.ok(EffectString.includes(line, "resume"), line);
});

it("the filter reports the names it dropped", () => {
  assert.deepStrictEqual(droppedOwn(["read", "delegate_launch"]), ["delegate_launch"]);
  assert.deepStrictEqual(droppedOwn(["read", "bash"]), []);
});

it("closeWithin gives up on a close that never settles", async () => {
  const overdue: Array<unknown> = [];
  await closeWithin(
    () => new Promise<void>(() => {}),
    5,
    (error) => overdue.push(error),
  );
  assert.deepStrictEqual(overdue, [undefined]);
});

it("closeWithin reports a failing close", async () => {
  const failure = new Error("the provider ignored its abort");
  const overdue: Array<unknown> = [];
  await closeWithin(
    () => Promise.reject(failure),
    5,
    (error) => overdue.push(error),
  );
  assert.deepStrictEqual(overdue, [failure]);
});
