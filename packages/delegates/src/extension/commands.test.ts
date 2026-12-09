import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assert, it } from "@effect/vitest";
import { jsonValue } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, readText } from "../../test-support/platform.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { defineAgent } from "../domain/definitions.ts";
import { Array as EffectArray, Ref, String as EffectString } from "effect";
import { RunDoc, RunIndexDoc } from "../domain/run-records.ts";
import { RequestDoc, RequestIndexDoc } from "../domain/orchestration/requests.ts";
import type { SessionView } from "../domain/view.ts";
import { nullLogSink, type LogSink } from "../runtime/log.ts";
import { HostModelAdapter } from "../runtime/models.ts";

import { noticeFor, type RefusedVerdict } from "./revocation.ts";
import { printDelegatesListing, parseAnswerArgs, registerDelegatesCommand } from "./commands.ts";
import { openTestSession } from "../../test-support/seams.ts";
import type { HandleAccessor } from "../runtime/handle.ts";
import { handleFor } from "../../test-support/session-handle.ts";

const refused: RefusedVerdict = {
  kind: "refused",
  conflict: "pi-subagents",
  message: "pi-delegates cannot load while pi-subagents is enabled.",
};

const viewWithRun = (runId: string, diagnostic: string | null = null): SessionView => ({
  runs: [
    {
      runId,
      definition: "scout",
      mode: "single",
      lane: "default",
      conversationId: null,
      taskId: null,
      status: "queued",
      answer: null,
      durationMs: null,
      children: [],
      missing: [],
      gates: [],
      requests: [],
      diagnostic,
      execution: "wait",
      maxTurns: null,
      failure: null,
    },
  ],
  lanes: [],
  gates: [],
  reviews: [],
  requests: [],
});

it("the answer command parses run, request and the rest as the answer", () => {
  assert.deepStrictEqual(parseAnswerArgs("run:1 12:c1 staging west"), {
    run: "run:1",
    request: "12:c1",
    answer: "staging west",
  });
  assert.strictEqual(parseAnswerArgs("run:1"), undefined);
  assert.strictEqual(parseAnswerArgs("run:1 12:c1"), undefined);
  assert.strictEqual(parseAnswerArgs("   "), undefined);
});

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
  assert.ok(EffectString.includes(notice, "skills: alpha, beta"), notice);
});

it("the listing prints each run's mode except for single", async () => {
  const sessionDir = await makeTempDir("delegates-command-");
  const runtime = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    await runtime.harness.commit(async (tx) => {
      const workflow = await tx.doc(RunDoc, "run:wf", {
        definition: "composer",
        lane: "workflow",
        mode: "workflow",
      });
      workflow.requestedAgent = "composer";
      const single = await tx.doc(RunDoc, "run:one", { definition: "scout", lane: "default" });
      single.requestedAgent = "scout";
      const index = await tx.doc(RunIndexDoc);
      index.runIds.push("run:wf", "run:one");
    }, BACKGROUND_CONTEXT);

    const stub = makeStubPi();
    await printDelegatesListing(stub.context as ExtensionContext, {
      definitions: [],
      session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(runtime)),
      log: () => nullLogSink,
    });
    const notice = stub.notices.at(-1)?.message ?? "";
    assert.ok(EffectString.includes(notice, "run:wf composer · workflow · queued"), notice);
    assert.ok(EffectString.includes(notice, "run:one scout · queued"), notice);
    assert.ok(!EffectString.includes(notice, "single"), notice);
  } finally {
    await runtime.close();
  }
});

it("the refused command prints the message and the runs", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(viewWithRun("run:kept")),
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(EffectString.startsWith(notice, refused.message), notice);
  assert.strictEqual(EffectString.split(notice, "\n").at(-1), "run:kept scout · queued");
});

it("the refused listing prints the same run line as the live listing", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(viewWithRun("run:kept", "why it stopped")),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  assert.strictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
    stub.notices.at(-1)?.message.split("\n").at(-1),
    "run:kept scout · queued (why it stopped)",
  );
});

it("a refused listing on a missing store prints the message alone", async () => {
  const stub = makeStubPi({ mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(undefined),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  assert.deepStrictEqual(
    EffectArray.map(stub.notices, (entry) => entry.message),
    [noticeFor(refused)],
  );
});

it("a refused listing with a failing reader prints the message and one line", async () => {
  const sessionDir = await makeTempDir("delegates-command-");
  const stub = makeStubPi({ sessionDir, mode: "rpc" });
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.reject(new Error("the store is gone")),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(EffectString.startsWith(notice, refused.message), notice);
  assert.strictEqual(EffectString.split(notice, "\n").at(-1), "The stored runs could not be read.");
  assert.ok(EffectString.startsWith(notice, noticeFor(refused)), notice);
  const entries = EffectArray.map(
    EffectString.split(EffectString.trim(await readText(join(sessionDir, "delegates.log"))), "\n"),
    (line) => jsonValue(line) as { code: string },
  );
  assert.deepStrictEqual(
    EffectArray.map(entries, (entry) => entry.code),
    ["command.viewer_failed"],
  );
});

it("the refused command never toggles the inspector", async () => {
  const stub = makeStubPi({ mode: "tui" });
  let toggled = 0;
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(viewWithRun("run:kept")),
    inspector: () => {
      toggled += 1;
      return Promise.resolve();
    },
  });
  const handler = stub.registrations.commandHandlers.get("delegates");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  assert.strictEqual(toggled, 0);
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- the optional chain short-circuits when the value is absent
  assert.ok((stub.notices.at(-1)?.message ?? "").startsWith(refused.message));
});

it("the refused listing prints a pending request", async () => {
  const stub = makeStubPi();
  const view: SessionView = {
    ...viewWithRun("run:kept"),
    requests: [
      {
        runId: "run:kept",
        childRunId: "run:kept",
        requestId: "12:c1",
        conversationId: 12,
        prompt: "Which environment?",
        options: [],
        allowOther: true,
        status: "pending",
        taskIds: [],
        requestedAt: 1_000,
        deadline: Number.MAX_SAFE_INTEGER,
        answer: null,
        answeredBy: null,
        reason: null,
      },
    ],
  };
  registerDelegatesCommand(stub.api, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(view),
  });
  const handler = stub.registrations.commandHandlers.get("delegates:list");
  assert.ok(handler !== undefined);
  await handler("", stub.context);

  const notice = stub.notices.at(-1)?.message ?? "";
  assert.ok(EffectString.startsWith(notice, refused.message), notice);
  assert.ok(EffectString.includes(notice, "request 12:c1 pending for run:kept"), notice);
});

it("the listing adds a request line", async () => {
  const sessionDir = await makeTempDir("delegates-command-");
  const runtime = await openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    now: () => 10_000,
  });
  try {
    await runtime.harness.commit(async (tx) => {
      await tx.doc(RunDoc, "run:one", { definition: "scout", lane: "default" });
      const record = await tx.doc(RequestDoc, "12:c1", { requestId: "12:c1" });
      record.runId = "run:one";
      record.childRunId = "run:one";
      record.conversationId = 12;
      record.prompt = "Which environment?";
      record.status = "pending";
      record.requestedAt = 1_000;
      record.deadline = 20_000;
      const index = await tx.doc(RequestIndexDoc);
      index.rows.push({
        key: "12:c1",
        runId: "run:one",
        requestId: "12:c1",
        requestedAt: 1_000,
        deadline: 20_000,
        status: "pending",
      });
    }, BACKGROUND_CONTEXT);

    const stub = makeStubPi();
    await printDelegatesListing(stub.context as ExtensionContext, {
      definitions: [],
      session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(runtime)),
      log: () => nullLogSink,
    });
    const notice = stub.notices.at(-1)?.message ?? "";
    assert.ok(EffectString.includes(notice, "request 12:c1 pending for run:one"), notice);

    await runtime.harness.commit(async (tx) => {
      const record = await tx.doc(RequestDoc, "12:c1", { requestId: "12:c1" });
      record.deadline = 5_000;
    }, BACKGROUND_CONTEXT);
    await printDelegatesListing(stub.context as ExtensionContext, {
      definitions: [],
      session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(runtime)),
      log: () => nullLogSink,
    });
    const expired = stub.notices.at(-1)?.message ?? "";
    assert.ok(!EffectString.includes(expired, "request 12:c1 pending"), expired);
  } finally {
    await runtime.close();
  }
});

it("the answer picker offers free text only when the request allows it", async () => {
  const sessionDir = await makeTempDir("delegates-answer-");
  const runtime = await openTestSession({
    identity: { sessionId: "s-offer", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  const option = (label: string) => ({ label, description: null, recommended: false });
  try {
    await runtime.harness.commit(async (tx) => {
      const index = await tx.doc(RequestIndexDoc);
      for (const key of ["12:c1", "12:c2"]) {
        const record = await tx.doc(RequestDoc, key, { requestId: key });
        record.runId = "run:1";
        record.childRunId = "run:1";
        record.conversationId = 12;
        record.prompt = "Which environment?";
        record.options = [option("staging"), option("production")];
        record.allowOther = key === "12:c1";
        record.requestedAt = 1_000;
        record.deadline = Number.MAX_SAFE_INTEGER;
        index.rows.push({
          key,
          runId: "run:1",
          requestId: key,
          requestedAt: 1_000,
          deadline: Number.MAX_SAFE_INTEGER,
          status: "pending",
        });
      }
    }, BACKGROUND_CONTEXT);

    const stub = makeStubPi();
    registerDelegatesCommand(stub.api, {
      definitions: [],
      log: () => nullLogSink,
      session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(runtime)),
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const offers = async (request: string): Promise<string[][]> => {
      const calls: string[][] = [];
      await handler("", {
        ui: {
          notify: () => {},
          select: async (_title: string, options: string[]) => {
            calls.push([...options]);
            return calls.length === 1 ? request : undefined;
          },
          input: async () => undefined,
        },
      });
      return calls;
    };

    const open = await offers("run:1 · 12:c1 · Which environment?");
    assert.deepStrictEqual(open[1], ["staging", "production", "Type something."]);
    const fixed = await offers("run:1 · 12:c2 · Which environment?");
    assert.deepStrictEqual(fixed[1], ["staging", "production"]);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("a failed direct answer writes one command.answer_failed line", async () => {
  const sessionDir = await makeTempDir("delegates-answer-");
  const runtime = await openTestSession({
    identity: { sessionId: "s-direct", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  try {
    const codes: string[] = [];
    const log: LogSink = { write: (_level, code) => void codes.push(code) };
    const stub = makeStubPi();
    registerDelegatesCommand(stub.api, {
      definitions: [],
      log: () => log,
      session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(runtime)),
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const notices: string[] = [];
    await handler("run:1 12:missing staging", {
      ui: {
        notify: (message: string) => void notices.push(message),
        select: async () => undefined,
        input: async () => undefined,
      },
    });

    assert.strictEqual(notices.length, 1);
    assert.deepStrictEqual(codes, ["command.answer_failed"]);
  } finally {
    await runtime.close();
  }
}, 30_000);

it("the answer command declines only when the answer dialog is cancelled", async () => {
  const sessionDir = await makeTempDir("delegates-answer-");
  const runtime = await openTestSession({
    identity: { sessionId: "s-answer", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
  });
  const option = (label: string) => ({ label, description: null, recommended: false });
  try {
    await runtime.harness.commit(async (tx) => {
      const index = await tx.doc(RequestIndexDoc);
      for (const key of ["12:c1", "12:c2"]) {
        const record = await tx.doc(RequestDoc, key, { requestId: key });
        record.runId = "run:1";
        record.childRunId = "run:1";
        record.conversationId = 12;
        record.prompt = "Which environment?";
        record.options = [option("staging"), option("production")];
        record.requestedAt = 1_000;
        record.deadline = Number.MAX_SAFE_INTEGER;
        index.rows.push({
          key,
          runId: "run:1",
          requestId: key,
          requestedAt: 1_000,
          deadline: Number.MAX_SAFE_INTEGER,
          status: "pending",
        });
      }
    }, BACKGROUND_CONTEXT);

    const stub = makeStubPi();
    registerDelegatesCommand(stub.api, {
      definitions: [],
      log: () => nullLogSink,
      session: Ref.makeUnsafe<HandleAccessor | undefined>(handleFor(runtime)),
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const run = async (args: string, choices: (string | undefined)[]) => {
      const notices: { message: string; severity?: string }[] = [];
      await handler(args, {
        ui: {
          notify: (message: string, severity?: string) =>
            notices.push({ message, ...(severity === undefined ? {} : { severity }) }),
          select: async () => choices.shift(),
          input: async () => undefined,
        },
      });
      return notices;
    };

    // Cancelling the request picker leaves the request pending.
    assert.deepStrictEqual(await run("", []), []);
    assert.strictEqual((await runtime.snapshot(RequestDoc, "12:c1"))?.status, "pending");

    // The direct form answers, and the picker's answer dialog can then decline.
    const answered = await run("run:1 12:c1 staging", []);
    assert.deepStrictEqual(
      EffectArray.map(answered, (notice) => notice.message),
      ["answer run:1: answered"],
    );
    const declined = await run("", ["run:1 · 12:c2 · Which environment?", undefined]);
    assert.deepStrictEqual(
      EffectArray.map(declined, (notice) => notice.message),
      ["decline run:1: cancelled"],
    );
    const record = await runtime.snapshot(RequestDoc, "12:c2");
    assert.strictEqual(record?.status, "cancelled");
    assert.strictEqual(record?.reason, "declined");
  } finally {
    await runtime.close();
  }
}, 30_000);
