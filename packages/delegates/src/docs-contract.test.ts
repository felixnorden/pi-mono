/* oxlint-disable effecttsgo/async-function -- drives a Promise-shaped host double, so it keeps the async form */
import { assert, it } from "@effect/vitest";
import { Array as Arr, Number as Num, Option, Record as Rec, String as Str } from "effect";
import { join, readText } from "../test-support/platform.ts";
import { DEFAULTS } from "./runtime/config.ts";

const root = join(import.meta.dirname, "..");
const read = (relative: string): Promise<string> => readText(join(root, relative));

/** The document an agent reads before it launches work. */
it("the skill teaches the budget and the remedies", async () => {
  const skill = await read("skills/pi-delegates/SKILL.md");
  assert.ok(Str.includes(skill, "## Turn budget"), "the skill has a Turn budget section");
  assert.ok(Str.includes(skill, "## Failures"), "the skill has a Failures section");
  const budget = Str.slice(
    skill,
    Option.getOrThrow(Str.indexOf(skill, "## Turn budget")),
    Option.getOrThrow(Str.indexOf(skill, "## Failures")),
  );
  for (const part of ["maxTurns", "caps.maxTurns", "turn_limit", "defaults.maxTurns"]) {
    assert.ok(Str.includes(budget, part), `the budget section names ${part}`);
  }
  assert.match(budget, /never\s+goes\s+below\s+one\s+round/, "the budget section states the floor");
  // The four levels in order: child, request, definition, then the default. Compared
  // by position, not as one sentence, so the paragraph may wrap anywhere.
  const order = Arr.map(
    ["A child's value wins", "the request's", "the definition's", "`defaults.maxTurns`"],
    (part) => Option.getOrElse(Str.indexOf(budget, part), () => -1),
  );
  assert.ok(
    Arr.every(order, (at) => at >= 0),
    "the budget section states every level of the precedence",
  );
  assert.deepStrictEqual(
    Arr.sort(order, Num.Order),
    order,
    "the budget section states the precedence in order",
  );

  const failures = Str.slice(
    skill,
    Option.getOrElse(Str.indexOf(skill, "## Failures"), () => -1),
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
    assert.ok(Str.includes(failures, part), `the failures section names ${part}`);
  }
  // The rendering is `(reason): detail`, the form `delegate_status` prints.
  assert.ok(Str.includes(failures, "`(reason): detail`"), "the failures section states the format");
  assert.ok(
    Str.includes(failures, "retryable") && Str.includes(Str.toLowerCase(failures), "already"),
    "the failures section states that retryable means durable already retried",
  );

  // The asynchronous half must be on the page an agent reads first, not only in
  // the reference: an agent that never opens the reference still launches work.
  assert.ok(Str.includes(skill, '"execution": "detached"'), "the skill names the detached value");
  const detached = Str.slice(
    skill,
    Option.getOrThrow(Str.indexOf(skill, "## Detached runs")),
    Option.getOrThrow(Str.indexOf(skill, "## Turn budget")),
  );
  assert.ok(detached.length > 0, "the skill has a Detached runs section");
  for (const part of ["starts a turn", "needs no decision", "delegate_status", "5 seconds"]) {
    assert.ok(Str.includes(detached, part), `the detached section states ${part}`);
  }
  assert.ok(
    Str.includes(skill, "Never run `sleep`"),
    "the skill forbids sleeping inside the turn while a run works",
  );
  assert.ok(Str.includes(skill, "`· detached`"), "the skill states the detached status marker");
  assert.ok(Str.includes(skill, "`· turns N`"), "the skill states the budget marker");
});

it("the reference documents execution and the empty answer", async () => {
  const reference = await read("skills/pi-delegates/references/launch.md");
  assert.ok(Str.includes(reference, '"execution": "detached"'), "the reference names the value");
  assert.ok(Str.includes(reference, "empty"), "the reference states the empty scripted answer");
  assert.ok(
    Str.includes(reference, "A gate or request alert still starts a turn"),
    "the reference states that a gate or request alert still starts a turn",
  );
  assert.ok(
    Str.includes(reference, "at most 5 seconds"),
    "the reference states the detached group's admission bound",
  );
  assert.ok(
    Str.includes(reference, "the status at claim, which is `queued`"),
    "the reference states the scripted detached status",
  );
  assert.ok(
    Str.includes(reference, "starts a turn") && Str.includes(reference, "needs no answer"),
    "the reference states that a settle notice starts a turn and needs no answer",
  );
  assert.ok(
    Str.includes(reference, "absent") && Str.includes(reference, "wait"),
    "the reference states that an absent field means waiting",
  );
});

it("OPERATIONS lists the codes, their cardinality and three narrow warnings", async () => {
  const operations = await read("OPERATIONS.md");
  for (const code of ["run.retry", "run.failed", "run.settled"]) {
    assert.ok(Str.includes(operations, code), `OPERATIONS lists ${code}`);
  }
  assert.ok(
    Str.includes(operations, "one `run.retry` warning per scheduled retry attempt") ||
      Str.includes(operations, "one warning per scheduled retry attempt"),
    "OPERATIONS states one retry line per attempt",
  );
  assert.ok(
    Str.includes(operations, "exactly one") && Str.includes(operations, "run.failed"),
    "OPERATIONS states one failure line per failed run",
  );
  for (const code of ["settle.notify_failed", "retry.observer_failed", "settle.scan_truncated"]) {
    assert.ok(Str.includes(operations, code), `OPERATIONS lists ${code}`);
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
    assert.ok(Str.includes(operations, sentence), `OPERATIONS states ${sentence}`);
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
    assert.ok(Str.includes(operations, code), `OPERATIONS lists ${code}`);
  }
});

it("the README sample names every config key the reader accepts", async () => {
  const readme = await read("README.md");
  // Every key of both supervisor groups, derived from the defaults rather than listed
  // here: a key added to the reader fails this until the sample shows it.
  const sampleOf = (key: string, value: string | number): string =>
    typeof value === "string" ? `"${key}": "${value}"` : `"${key}": ${value}`;
  for (const [key, value] of Rec.toEntries(DEFAULTS.process)) {
    const sample = sampleOf(key, value);
    assert.ok(Str.includes(readme, sample), `the sample shows ${key}`);
  }
  for (const [key, value] of Rec.toEntries(DEFAULTS.retention)) {
    const sample = sampleOf(key, value);
    assert.ok(Str.includes(readme, sample), `the sample shows ${key}`);
  }
  assert.ok(
    Str.includes(readme, "are the supervisor's groups"),
    "the README states which groups belong to the supervisor",
  );
  assert.ok(
    Str.includes(readme, "spawns, reaps, prunes and enforces the ack deadline"),
    "the README states that a child takes no part in the process boundary",
  );
});

it("the README sample matches the defaults", async () => {
  const readme = await read("README.md");
  assert.ok(
    Str.includes(readme, `"maxTurns": ${DEFAULTS.maxTurns}`),
    "the sample shows the default",
  );
  assert.ok(
    Str.includes(readme, `"maxTurns": ${DEFAULTS.maxTurnsCeiling}`),
    "the sample shows the ceiling under caps",
  );
  assert.match(readme, /no\s+budget\s+goes\s+below\s+one\s+round/, "the README states the floor");
});

it("the README sample carries policy.env and one path root", async () => {
  const readme = await read("README.md");
  // Derived from the defaults, so a new mode or a retitled first root fails this.
  assert.ok(
    Str.includes(readme, `"env": "${DEFAULTS.policy.env}"`),
    "the sample shows the default env mode",
  );
  const firstDeny = DEFAULTS.policy.paths.deny[0] ?? "";
  assert.ok(
    Str.includes(readme, `"${firstDeny}"`),
    `the sample shows the first shipped root, ${firstDeny}`,
  );
  assert.ok(
    Str.includes(readme, "policy") && Str.includes(readme, "denylist"),
    "the README names the policy group's job",
  );
});

it("the control reference documents the resume budget, the ceiling and the group limit", async () => {
  const reference = await read("skills/pi-delegates/references/control.md");
  assert.ok(
    Str.includes(reference, "optional `maxTurns`"),
    "the actions table names the resume budget",
  );
  assert.ok(Str.includes(reference, "larger `maxTurns`"), "the reference states the raise rule");
  assert.ok(Str.includes(reference, "not supported yet"), "the reference states the group limit");
  assert.ok(Str.includes(reference, "ceiling"), "the reference states the clamp and its refusal");
  assert.ok(
    Str.includes(reference, "resume needs a larger maxTurns"),
    "the errors table names the raise refusal",
  );
  assert.ok(
    Str.includes(reference, "cannot add rounds"),
    "the errors table names the ceiling refusal",
  );
});

it("the launch reference states the failed answer form", async () => {
  const reference = await read("skills/pi-delegates/references/launch.md");
  assert.ok(Str.includes(reference, "failed:"), "the reference states the failed answer form");
  assert.ok(
    Str.includes(reference, "Resume it with delegate_control"),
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
    for (const [index, line] of Str.split(text, "\n").entries()) {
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
    Str.indexOf(operations, "## What a delegated child can reach"),
    () => -1,
  );
  const end = Option.getOrElse(Str.indexOf(operations, "## Store"), () => operations.length);
  return Str.slice(operations, Math.max(start, 0), Math.max(end, 0));
};

it("OPERATIONS states what the policy binds, and what it cannot", async () => {
  const section = reachSection(await read("OPERATIONS.md"));

  // The sentence is the promise: the shell is bound by the OS boundary, not left open.
  assert.ok(
    Str.includes(section, "A `bash` child is bound by the operating system:"),
    "the section states the bash OS boundary",
  );
  assert.ok(
    Str.includes(section, "`sandbox-exec`") &&
      Str.includes(section, "`bwrap`") &&
      Str.includes(section, "never\nfalls back to an unsandboxed shell"),
    "the section names both OS sandboxes and the fail-closed rule",
  );
  assert.ok(
    Str.includes(section, "The refused roots are still a list, not a workspace boundary:"),
    "the section states the scope",
  );
  assert.ok(
    Str.includes(section, "A config edit applies to new runs only"),
    "the section states the resume rule",
  );
  assert.ok(
    Str.includes(section, "A root must be\nabsolute") ||
      Str.includes(section, "A root must be absolute"),
    "the section states the absolute-root rule",
  );
  assert.ok(
    Str.includes(section, "strip one leading `@`"),
    "the section states the `@` prefix the tools strip",
  );
  assert.ok(
    Str.includes(section, "The OS boundary does not restrict the network") &&
      Str.includes(section, "On Linux, `bwrap` rebuilds its\nmasks before each `bash` call") &&
      Str.includes(section, "A directory the scan cannot list is\nmasked whole"),
    "the section states the network and Linux limits",
  );
  // The env knob, the claim line and the MCP limit belong to this section too.
  assert.ok(
    Str.includes(section, "`policy.env`") &&
      Str.includes(section, "`allowlist`") &&
      Str.includes(section, "`inherit`"),
    "the section names both env modes",
  );
  assert.ok(
    Str.includes(section, "policyEnv") && Str.includes(section, "policyDenied"),
    "the section names the claim line's policy fields",
  );
  assert.ok(
    Str.includes(section, "an MCP tool takes its own path") &&
      Str.includes(section, "is outside the policy"),
    "the section states that an MCP tool is outside the policy",
  );
});

it("the reach section's root list is the shipped list", async () => {
  const section = reachSection(await read("OPERATIONS.md"));
  const shipped = [...DEFAULTS.policy.paths.deny, ...DEFAULTS.policy.paths.allow];

  // Every shipped root appears in the section, so prose cannot fall behind the list.
  for (const root of shipped) {
    assert.ok(Str.includes(section, `\`${root}\``), `the section names ${root}`);
  }

  // The section's root-shaped tokens are the shipped list: no entry is absent from the
  // defaults and none is missing (D42). An example path is allowed, but only when it
  // sits under a shipped root (`~/.ssh/id_rsa` under `~/.ssh/**`).
  const prefixOf = (root: string) => {
    const wildcard = Option.getOrElse(Str.search(root, /[?*[{]/), () => -1);
    return wildcard === -1 ? root : Str.slice(root, 0, wildcard);
  };
  const covered = (token: string) =>
    shipped.includes(token) ||
    Arr.some(shipped, (root) => {
      const prefix = prefixOf(root);
      return prefix.length > 1 && Str.endsWith(prefix, "/") ? Str.startsWith(token, prefix) : false;
    });
  const tokens = new Set<string>();
  for (const line of Str.split(section, "\n")) {
    for (const match of Str.matchAll(line, /`([^`]+)`/g)) {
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
    assert.ok(Str.includes(testing, `\`${token}\``), `TESTING names ${token}`);
  }
});
