/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import {
  Array as EffectArray,
  Option,
  Record as EffectRecord,
  String as EffectString,
} from "effect";
import { join, readText } from "../test-support/platform.ts";
import { DEFAULTS } from "./runtime/config.ts";

const root = join(import.meta.dirname, "..");
const read = (relative: string): Promise<string> => readText(join(root, relative));

/** The document an agent reads before it launches work. */
it("the skill teaches the budget and the remedies", async () => {
  const skill = await read("skills/pi-delegates/SKILL.md");
  assert.ok(EffectString.includes(skill, "## Turn budget"), "the skill has a Turn budget section");
  assert.ok(EffectString.includes(skill, "## Failures"), "the skill has a Failures section");
  const budget = EffectString.slice(
    skill,
    Option.getOrThrow(EffectString.indexOf(skill, "## Turn budget")),
    Option.getOrThrow(EffectString.indexOf(skill, "## Failures")),
  );
  for (const part of ["maxTurns", "caps.maxTurns", "turn_limit", "defaults.maxTurns"]) {
    assert.ok(EffectString.includes(budget, part), `the budget section names ${part}`);
  }
  assert.match(budget, /never\s+goes\s+below\s+one\s+round/, "the budget section states the floor");
  // The four levels in order: child, request, definition, then the default. Compared
  // by position, not as one sentence, so the paragraph may wrap anywhere.
  const order = EffectArray.map(
    ["A child's value wins", "the request's", "the definition's", "`defaults.maxTurns`"],
    (part) => Option.getOrElse(EffectString.indexOf(budget, part), () => -1),
  );
  assert.ok(
    EffectArray.every(order, (at) => at >= 0),
    "the budget section states every level of the precedence",
  );
  assert.deepStrictEqual(
    [...order].sort((left, right) => left - right),
    order,
    "the budget section states the precedence in order",
  );

  const failures = EffectString.slice(
    skill,
    Option.getOrElse(EffectString.indexOf(skill, "## Failures"), () => -1),
  );
  for (const part of [
    "model_error",
    "turn_limit",
    "no_model",
    "internal",
    "nothing_to_answer",
    "relaunch",
    "narrow",
    "fix_config",
  ]) {
    assert.ok(EffectString.includes(failures, part), `the failures section names ${part}`);
  }
  // The rendering is `(reason): detail`, the form `delegate_status` prints.
  assert.ok(
    EffectString.includes(failures, "`(reason): detail`"),
    "the failures section states the format",
  );
  assert.ok(
    EffectString.includes(failures, "retryable") &&
      EffectString.includes(EffectString.toLowerCase(failures), "already"),
    "the failures section states that retryable means durable already retried",
  );

  // The asynchronous half must be on the page an agent reads first, not only in
  // the reference: an agent that never opens the reference still launches work.
  assert.ok(
    EffectString.includes(skill, '"execution": "detached"'),
    "the skill names the detached value",
  );
  const detached = EffectString.slice(
    skill,
    Option.getOrThrow(EffectString.indexOf(skill, "## Detached runs")),
    Option.getOrThrow(EffectString.indexOf(skill, "## Turn budget")),
  );
  assert.ok(detached.length > 0, "the skill has a Detached runs section");
  for (const part of ["starts a turn", "needs no decision", "delegate_status", "5 seconds"]) {
    assert.ok(EffectString.includes(detached, part), `the detached section states ${part}`);
  }
  assert.ok(
    EffectString.includes(skill, "Never run `sleep`"),
    "the skill forbids sleeping inside the turn while a run works",
  );
  assert.ok(
    EffectString.includes(skill, "`· detached`"),
    "the skill states the detached status marker",
  );
  assert.ok(EffectString.includes(skill, "`· turns N`"), "the skill states the budget marker");
});

it("the reference documents execution and the empty answer", async () => {
  const reference = await read("skills/pi-delegates/references/launch.md");
  assert.ok(
    EffectString.includes(reference, '"execution": "detached"'),
    "the reference names the value",
  );
  assert.ok(
    EffectString.includes(reference, "empty"),
    "the reference states the empty scripted answer",
  );
  assert.ok(
    EffectString.includes(reference, "A gate or request alert still starts a turn"),
    "the reference states that a gate or request alert still starts a turn",
  );
  assert.ok(
    EffectString.includes(reference, "at most 5 seconds"),
    "the reference states the detached group's admission bound",
  );
  assert.ok(
    EffectString.includes(reference, "the status at claim, which is `queued`"),
    "the reference states the scripted detached status",
  );
  assert.ok(
    EffectString.includes(reference, "starts a turn") &&
      EffectString.includes(reference, "needs no answer"),
    "the reference states that a settle notice starts a turn and needs no answer",
  );
  assert.ok(
    EffectString.includes(reference, "absent") && EffectString.includes(reference, "wait"),
    "the reference states that an absent field means waiting",
  );
});

it("OPERATIONS lists the codes, their cardinality and three narrow warnings", async () => {
  const operations = await read("OPERATIONS.md");
  for (const code of ["run.retry", "run.failed", "run.settled"]) {
    assert.ok(EffectString.includes(operations, code), `OPERATIONS lists ${code}`);
  }
  assert.ok(
    EffectString.includes(operations, "one `run.retry` warning per scheduled retry attempt") ||
      EffectString.includes(operations, "one warning per scheduled retry attempt"),
    "OPERATIONS states one retry line per attempt",
  );
  assert.ok(
    EffectString.includes(operations, "exactly one") &&
      EffectString.includes(operations, "run.failed"),
    "OPERATIONS states one failure line per failed run",
  );
  for (const code of ["settle.notify_failed", "retry.observer_failed", "settle.scan_truncated"]) {
    assert.ok(EffectString.includes(operations, code), `OPERATIONS lists ${code}`);
  }
});

it("the operations guide names the two graphs, the control plane and the per-run store", async () => {
  const operations = await read("OPERATIONS.md");
  for (const sentence of [
    "delegates-control.sqlite",
    "one child process per run",
    "read-only at the storage level",
    "cold-start median",
  ]) {
    assert.ok(EffectString.includes(operations, sentence), `OPERATIONS states ${sentence}`);
  }
  // The codes the process boundary writes: each is absent from the guide today.
  for (const code of [
    "child.boot_failed",
    "child.crashed",
    "child.reaped",
    "orphan.reaped",
    "projection.gap",
    "retention.pruned",
    "host.call_failed",
    "store.legacy",
    "lock.reclaimed",
    "socket.stale",
    "control.unacked",
  ]) {
    assert.ok(EffectString.includes(operations, code), `OPERATIONS lists ${code}`);
  }
});

it("the README sample names every config key the reader accepts", async () => {
  const readme = await read("README.md");
  // Every key of both supervisor groups, derived from the defaults rather than listed
  // here: a key added to the reader fails this until the sample shows it.
  const sampleOf = (key: string, value: string | number): string =>
    typeof value === "string" ? `"${key}": "${value}"` : `"${key}": ${value}`;
  for (const [key, value] of EffectRecord.toEntries(DEFAULTS.process)) {
    const sample = sampleOf(key, value);
    assert.ok(EffectString.includes(readme, sample), `the sample shows ${key}`);
  }
  for (const [key, value] of EffectRecord.toEntries(DEFAULTS.retention)) {
    const sample = sampleOf(key, value);
    assert.ok(EffectString.includes(readme, sample), `the sample shows ${key}`);
  }
  assert.ok(
    EffectString.includes(readme, "are the supervisor's groups"),
    "the README states which groups belong to the supervisor",
  );
  assert.ok(
    EffectString.includes(readme, "spawns, reaps, prunes and enforces the ack deadline"),
    "the README states that a child takes no part in the process boundary",
  );
});

it("the README sample matches the defaults", async () => {
  const readme = await read("README.md");
  assert.ok(
    EffectString.includes(readme, `"maxTurns": ${DEFAULTS.maxTurns}`),
    "the sample shows the default",
  );
  assert.ok(
    EffectString.includes(readme, `"maxTurns": ${DEFAULTS.maxTurnsCeiling}`),
    "the sample shows the ceiling under caps",
  );
  assert.match(readme, /no\s+budget\s+goes\s+below\s+one\s+round/, "the README states the floor");
});

it("the control reference documents the resume budget, the ceiling and the group limit", async () => {
  const reference = await read("skills/pi-delegates/references/control.md");
  assert.ok(
    EffectString.includes(reference, "optional `maxTurns`"),
    "the actions table names the resume budget",
  );
  assert.ok(
    EffectString.includes(reference, "larger `maxTurns`"),
    "the reference states the raise rule",
  );
  assert.ok(
    EffectString.includes(reference, "not supported yet"),
    "the reference states the group limit",
  );
  assert.ok(
    EffectString.includes(reference, "ceiling"),
    "the reference states the clamp and its refusal",
  );
  assert.ok(
    EffectString.includes(reference, "resume needs a larger maxTurns"),
    "the errors table names the raise refusal",
  );
  assert.ok(
    EffectString.includes(reference, "cannot add rounds"),
    "the errors table names the ceiling refusal",
  );
});

it("the launch reference states the failed answer form", async () => {
  const reference = await read("skills/pi-delegates/references/launch.md");
  assert.ok(
    EffectString.includes(reference, "failed:"),
    "the reference states the failed answer form",
  );
  assert.ok(
    EffectString.includes(reference, "Resume it with delegate_control"),
    "the reference names the resume remedy",
  );
});

it("no agent-facing doc teaches polling a delegated run", async () => {
  // The settle notice starts a turn, so a poll loop is never the instruction. A
  // doc may name polling only to forbid it.
  const files = [
    "skills/pi-delegates/SKILL.md",
    "skills/pi-delegates/references/control.md",
    "skills/pi-delegates/references/definitions.md",
    "skills/pi-delegates/references/gates.md",
    "skills/pi-delegates/references/launch.md",
    "TESTING.md",
    "examples/README.md",
  ];
  for (const file of files) {
    const text = await read(file);
    for (const [index, line] of EffectString.split(text, "\n").entries()) {
      if (!/\bpoll/i.test(line)) continue;
      assert.match(
        line,
        /\bnever\b|\bdo\s+not\b/i,
        `${file}:${index + 1} teaches polling: ${line}`,
      );
    }
  }
});
