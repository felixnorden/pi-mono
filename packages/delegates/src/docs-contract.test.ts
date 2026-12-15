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

it("the README sample carries policy.env and one path root", async () => {
  const readme = await read("README.md");
  // Derived from the defaults, so a new mode or a retitled first root fails this.
  assert.ok(
    EffectString.includes(readme, `"env": "${DEFAULTS.policy.env}"`),
    "the sample shows the default env mode",
  );
  const firstDeny = DEFAULTS.policy.paths.deny[0] ?? "";
  assert.ok(
    EffectString.includes(readme, `"${firstDeny}"`),
    `the sample shows the first shipped root, ${firstDeny}`,
  );
  assert.ok(
    EffectString.includes(readme, "policy") && EffectString.includes(readme, "denylist"),
    "the README names the policy group's job",
  );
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

/** The section a person reads before delegating, from its heading to the next one. */
const reachSection = (operations: string): string => {
  const start = Option.getOrElse(
    EffectString.indexOf(operations, "## What a delegated child can reach"),
    () => -1,
  );
  const end = Option.getOrElse(
    EffectString.indexOf(operations, "## Store"),
    () => operations.length,
  );
  return EffectString.slice(operations, Math.max(start, 0), Math.max(end, 0));
};

it("OPERATIONS states what the policy binds, and what it cannot", async () => {
  const section = reachSection(await read("OPERATIONS.md"));

  // The sentence is the promise: the shell is bound by the OS boundary, not left open.
  assert.ok(
    EffectString.includes(section, "A `bash` child is bound by the operating system:"),
    "the section states the bash OS boundary",
  );
  assert.ok(
    EffectString.includes(section, "`sandbox-exec`") &&
      EffectString.includes(section, "`bwrap`") &&
      EffectString.includes(section, "never\nfalls back to an unsandboxed shell"),
    "the section names both OS sandboxes and the fail-closed rule",
  );
  assert.ok(
    EffectString.includes(section, "The refused roots are still a list, not a workspace boundary:"),
    "the section states the scope",
  );
  assert.ok(
    EffectString.includes(section, "A config edit applies to new runs only"),
    "the section states the resume rule",
  );
  assert.ok(
    EffectString.includes(section, "A root must be\nabsolute") ||
      EffectString.includes(section, "A root must be absolute"),
    "the section states the absolute-root rule",
  );
  assert.ok(
    EffectString.includes(section, "strip one leading `@`"),
    "the section states the `@` prefix the tools strip",
  );
  assert.ok(
    EffectString.includes(section, "The OS boundary does not restrict the network") &&
      EffectString.includes(
        section,
        "On Linux, `bwrap` rebuilds its\nmasks before each `bash` call",
      ) &&
      EffectString.includes(section, "A directory the scan cannot list is\nmasked whole"),
    "the section states the network and Linux limits",
  );
  // The env knob, the claim line and the MCP limit belong to this section too.
  assert.ok(
    EffectString.includes(section, "`policy.env`") &&
      EffectString.includes(section, "`allowlist`") &&
      EffectString.includes(section, "`inherit`"),
    "the section names both env modes",
  );
  assert.ok(
    EffectString.includes(section, "policyEnv") && EffectString.includes(section, "policyDenied"),
    "the section names the claim line's policy fields",
  );
  assert.ok(
    EffectString.includes(section, "an MCP tool takes its own path") &&
      EffectString.includes(section, "is outside the policy"),
    "the section states that an MCP tool is outside the policy",
  );
});

it("the reach section's root list is the shipped list", async () => {
  const section = reachSection(await read("OPERATIONS.md"));
  const shipped = [...DEFAULTS.policy.paths.deny, ...DEFAULTS.policy.paths.allow];

  // Every shipped root appears in the section, so prose cannot fall behind the list.
  for (const root of shipped) {
    assert.ok(EffectString.includes(section, `\`${root}\``), `the section names ${root}`);
  }

  // The section's root-shaped tokens are the shipped list: no entry is absent from the
  // defaults and none is missing (D42). An example path is allowed, but only when it
  // sits under a shipped root (`~/.ssh/id_rsa` under `~/.ssh/**`).
  const prefixOf = (root: string) => {
    const wildcard = Option.getOrElse(EffectString.search(root, /[?*[{]/), () => -1);
    return wildcard === -1 ? root : EffectString.slice(root, 0, wildcard);
  };
  const covered = (token: string) =>
    shipped.includes(token) ||
    EffectArray.some(shipped, (root) => {
      const prefix = prefixOf(root);
      return prefix.length > 1 && EffectString.endsWith(prefix, "/")
        ? EffectString.startsWith(token, prefix)
        : false;
    });
  const tokens = new Set<string>();
  for (const line of EffectString.split(section, "\n")) {
    for (const match of EffectString.matchAll(line, /`([^`]+)`/g)) {
      const token = match[1] ?? "";
      if (token.length > 1 && /^(~\/|\/|<agentDir>\/|[A-Za-z]:[\\/])/.test(token)) {
        tokens.add(token);
      }
    }
  }
  assert.ok(tokens.size > 0, "the section holds root-shaped tokens");
  for (const token of tokens) {
    assert.ok(covered(token), `${token} is not a shipped root`);
  }
});

it("TESTING names the token every check:policy step prints", async () => {
  const testing = await read("TESTING.md");
  // §16 drifted from the script twice: the token list is what a person greps for.
  for (const token of [
    "read=refused",
    "read-at-prefix=refused",
    "read-symlink=refused",
    "write=refused edit=refused",
    "read-allowed=content",
    "env=refused env-variant=refused env-template=content",
    "bash-cat=refused",
    "bash-allowed=ok",
    "policy-check=ok",
  ]) {
    assert.ok(EffectString.includes(testing, `\`${token}\``), `TESTING names ${token}`);
  }
});
