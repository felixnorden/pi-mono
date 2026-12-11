/* oxlint-disable effecttsgo/global-date, effecttsgo/global-json -- a fixture writes one plane row with a relative deadline and the questions JSON the child publishes */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assert, it } from "@effect/vitest";
import { jsonValue } from "@ftrdotdev/pi-test-kit";
import { join, makeTempDir, readText } from "../../test-support/platform.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { supervisorHandleFor } from "../../test-support/supervisor-handle.ts";
import { defineAgent } from "../domain/definitions.ts";
import { Array as EffectArray, Effect, Result, String as EffectString } from "effect";
import type { SessionView } from "../domain/view.ts";
import { ControlPlane } from "../control/plane.ts";
import type { RunLifecycle, RunRow } from "../control/schema.ts";
import { nullLogSink, type LogSink } from "../runtime/log.ts";
import type { ControlOutcome, ControlVerb, LaunchRefusal, RunRouter } from "../runtime/router.ts";
import type { SupervisorHandle } from "../runtime/supervisor.ts";
import type { RequestRow } from "../control/schema.ts";

import { noticeFor, type RefusedVerdict } from "./revocation.ts";
import { printDelegatesListing, parseAnswerArgs, registerDelegatesCommand } from "./commands.ts";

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

/** One plane row, as the listing reads it; the fields the feed fills stay at their floor. */
const runRow = (input: {
  readonly runId: string;
  readonly definition: string;
  readonly mode?: string;
  readonly lane?: string;
  readonly status?: RunLifecycle;
}): RunRow => ({
  runId: input.runId,
  definition: input.definition,
  lane: input.lane ?? "default",
  status: input.status ?? "claimed",
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...(input.mode === undefined ? {} : { mode: input.mode }),
});

/** Seeds the plane the handle reads; a listing never writes one of its own. */
const seedRuns = async (handle: SupervisorHandle, rows: readonly RunRow[]): Promise<void> => {
  await Effect.runPromise(
    handle.run(
      Effect.flatMap(ControlPlane, (plane) =>
        Effect.forEach(rows, (row) => plane.upsertRun(row), { discard: true, concurrency: 1 }),
      ),
    ),
  );
};

/** A router double for the answer verb: it records the one verb and answers with `act`. */
const recordingRouter = (
  actAnswer: Result.Result<ControlOutcome, LaunchRefusal> = Result.succeed({
    controlId: 1,
    kind: "answer",
  }),
): {
  readonly router: RunRouter["Service"];
  readonly acted: { runId: string; verb: ControlVerb }[];
} => {
  const acted: { runId: string; verb: ControlVerb }[] = [];
  return {
    acted,
    router: {
      claim: () =>
        Effect.succeed(Result.fail({ code: "unused", detail: "the command surface never claims" })),
      read: () => Effect.succeedNone,
      rehydrate: () => Effect.succeedNone,
      act: (runId, verb) => {
        acted.push({ runId, verb });
        return Effect.succeed(actAnswer);
      },
    },
  };
};

/** The context one command handler reads: `ui.notify` and the two dialogs the picker opens. */
const noticesOf = (
  dialogs: {
    readonly select?: (title: string, labels: readonly string[]) => Promise<string | undefined>;
    readonly input?: (title: string, placeholder: string) => Promise<string | undefined>;
  } = {},
): {
  readonly ctx: ExtensionContext;
  readonly notices: { message: string; severity?: string }[];
} => {
  const notices: { message: string; severity?: string }[] = [];
  return {
    notices,
    ctx: {
      ui: {
        notify: (message: string, severity?: string) =>
          notices.push(severity === undefined ? { message } : { message, severity }),
        select: (title: string, labels: readonly string[]) =>
          dialogs.select === undefined ? Promise.resolve(undefined) : dialogs.select(title, labels),
        input: (title: string, placeholder: string) =>
          dialogs.input === undefined
            ? Promise.resolve(undefined)
            : dialogs.input(title, placeholder),
      },
    } as unknown as ExtensionContext,
  };
};

/** One pending request row as the plane folds it. */
const requestRow = (
  input: Partial<RequestRow> & Pick<RequestRow, "runId" | "requestId">,
): RequestRow => ({
  status: "pending",
  questions: JSON.stringify({
    prompt: "Which environment?",
    options: [{ label: "staging", description: null, recommended: true }],
    allowOther: true,
  }),
  requestedAt: 1,
  deadline: Date.now() + 60_000,
  ...input,
});

const seedRequest = async (handle: SupervisorHandle, row: RequestRow): Promise<void> => {
  await Effect.runPromise(
    handle.run(
      Effect.flatMap(ControlPlane, (plane) => plane.upsertRequest(row).pipe(Effect.orDie)),
    ),
  );
};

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
  const handle = supervisorHandleFor({ router: recordingRouter().router });
  try {
    await seedRuns(handle, [
      runRow({ runId: "run:wf", definition: "composer", mode: "workflow", lane: "workflow" }),
      runRow({ runId: "run:one", definition: "scout" }),
    ]);

    const stub = makeStubPi();
    await printDelegatesListing(stub.context as ExtensionContext, {
      definitions: [],
      supervisor: () => handle,
      log: () => nullLogSink,
    });
    const notice = stub.notices.at(-1)?.message ?? "";
    assert.ok(EffectString.includes(notice, "run:wf composer · workflow · queued"), notice);
    assert.ok(EffectString.includes(notice, "run:one scout · queued"), notice);
    assert.ok(!EffectString.includes(notice, "single"), notice);
    // The lanes come from the same rows: one line per lane the plane holds.
    assert.ok(EffectString.includes(notice, "default: running 0, queued 1, answered 0"), notice);
    assert.ok(EffectString.includes(notice, "workflow: running 0, queued 1, answered 0"), notice);
  } finally {
    await handle.close();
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

it("the answer command routes a direct answer through the router", async () => {
  const recording = recordingRouter();
  const handle = supervisorHandleFor({ router: recording.router });
  const stub = makeStubPi();
  try {
    registerDelegatesCommand(stub.api, {
      definitions: [],
      supervisor: () => handle,
      log: () => nullLogSink,
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const { ctx, notices } = noticesOf();
    await handler("run:1 12:c1 staging west", ctx);

    assert.deepStrictEqual(recording.acted, [
      { runId: "run:1", verb: { kind: "answer", askId: "12:c1", answer: "staging west" } },
    ]);
    assert.deepStrictEqual(
      EffectArray.map(notices, (notice) => notice.message),
      ["answer run:1: answered"],
    );
  } finally {
    await handle.close();
  }
});

it("a bare answer command prints that no request is waiting", async () => {
  const recording = recordingRouter();
  const handle = supervisorHandleFor({ router: recording.router });
  const stub = makeStubPi();
  try {
    registerDelegatesCommand(stub.api, {
      definitions: [],
      supervisor: () => handle,
      log: () => nullLogSink,
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const { ctx, notices } = noticesOf();
    // The plane carries no request rows until the request feed lands, so no picker opens.
    await handler("", ctx);

    assert.deepStrictEqual(recording.acted, []);
    assert.deepStrictEqual(notices, [
      { message: "No delegation request is waiting.", severity: "info" },
    ]);
  } finally {
    await handle.close();
  }
});

it("a cancelled request picker acts on nothing", async () => {
  const recording = recordingRouter(Result.succeed({ controlId: 1, kind: "decline" }));
  const handle = supervisorHandleFor({ router: recording.router });
  const stub = makeStubPi();
  try {
    await seedRequest(handle, requestRow({ runId: "run:1", requestId: "12:c1" }));
    registerDelegatesCommand(stub.api, {
      definitions: [],
      supervisor: () => handle,
      log: () => nullLogSink,
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const { ctx, notices } = noticesOf({ select: () => Promise.resolve(undefined) });
    await handler("", ctx);

    // The request picker is the first dialog; cancelling it ends the command.
    assert.deepStrictEqual(recording.acted, []);
    assert.deepStrictEqual(notices, []);
  } finally {
    await handle.close();
  }
});

it("the picker declines the request when the answer option is cancelled", async () => {
  const recording = recordingRouter(Result.succeed({ controlId: 1, kind: "decline" }));
  const handle = supervisorHandleFor({ router: recording.router });
  const stub = makeStubPi();
  try {
    await seedRequest(handle, requestRow({ runId: "run:1", requestId: "12:c1" }));
    registerDelegatesCommand(stub.api, {
      definitions: [],
      supervisor: () => handle,
      log: () => nullLogSink,
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    let selects = 0;
    const { ctx, notices } = noticesOf({
      select: (_title, labels) => {
        selects += 1;
        return Promise.resolve(selects === 1 ? labels[0] : undefined);
      },
    });
    await handler("", ctx);

    assert.deepStrictEqual(recording.acted, [
      { runId: "run:1", verb: { kind: "decline", askId: "12:c1" } },
    ]);
    assert.deepStrictEqual(notices, [{ message: "decline run:1: cancelled", severity: "info" }]);
  } finally {
    await handle.close();
  }
});

it("a failed direct answer writes one command.answer_failed line", async () => {
  const recording = recordingRouter(
    Result.fail({ code: "not_found", detail: "Run run:1 is not in the plane." }),
  );
  const handle = supervisorHandleFor({ router: recording.router });
  const stub = makeStubPi();
  try {
    const codes: string[] = [];
    const log: LogSink = { write: (_level, code) => void codes.push(code) };
    registerDelegatesCommand(stub.api, {
      definitions: [],
      supervisor: () => handle,
      log: () => log,
    });
    const handler = stub.registrations.commandHandlers.get("delegates:answer");
    assert.ok(handler !== undefined);
    const { ctx, notices } = noticesOf();
    await handler("run:1 12:missing staging", ctx);

    assert.deepStrictEqual(codes, ["command.answer_failed"]);
    assert.deepStrictEqual(
      EffectArray.map(notices, (notice) => notice.message),
      ["Run run:1 is not in the plane."],
    );
    assert.strictEqual(notices[0]?.severity, "error");
  } finally {
    await handle.close();
  }
});

it("the command surface registers no decline verb", () => {
  const stub = makeStubPi();
  registerDelegatesCommand(stub.api, { definitions: [], log: () => nullLogSink });
  assert.deepStrictEqual(stub.registrations.commands, [
    "delegates",
    "delegates:list",
    "delegates:answer",
  ]);
});
