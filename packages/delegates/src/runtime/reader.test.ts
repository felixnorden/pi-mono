/* oxlint-disable effecttsgo/async-function -- the fixture awaits promise-shaped test-support helpers and the reader's promise-land facade */
/* oxlint-disable effecttsgo/prefer-effect-array -- a fixture keeps plain arrays; the Effect-native form adds no coverage */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assert, it } from "@effect/vitest";
import { Context, Effect, Layer, Option, Schema, String as Str } from "effect";
import { printDelegatesListing } from "../extension/commands.ts";
import type { RefusedVerdict } from "../extension/revocation.ts";
import { ControlPlane, ControlPlaneLayer } from "../control/plane.ts";
import { SCHEMA_VERSION, type RunRow } from "../control/schema.ts";
import { openReadOnlyReader, readPlaneView } from "../layers.ts";
import { nullLogSink } from "./log.ts";
import { HostModelAdapter } from "./models.ts";
import { ReadOnlyReader, ReadOnlyRefused, SchemaTooNew, ReadOnlyReaderLayer } from "./reader.ts";
import { storePathFor, type SessionIdentity } from "./session.ts";
import { setPlaneSchemaVersion } from "../../test-support/control-plane-fixture.ts";
import { join, makeTempDir } from "../../test-support/platform.ts";
import { ProbeDoc } from "../../test-support/probe-doc.ts";
import { openTestSession } from "../../test-support/seams.ts";
import { makeStubPi } from "../../test-support/stub-pi.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";

/** The verdict the refused-session path prints, as `R1` reads it. */
const refused: RefusedVerdict = {
  kind: "refused",
  conflict: "subagents",
  message: "pi-delegates cannot load while subagents is enabled.",
};

const runRow = (runId: string, definition = "scout"): RunRow => ({
  runId,
  definition,
  lane: "default",
  status: "claimed",
  feedCursor: 0,
  appliedControl: 0,
  createdAt: 0,
  updatedAt: 0,
});

/** A control-plane file written by the production layer, then closed. */
const seedPlane = async (path: string, rows: readonly RunRow[]): Promise<void> => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(ControlPlaneLayer(path));
      const plane = Context.get(context, ControlPlane);
      for (const row of rows) yield* plane.upsertRun(row);
    }).pipe(Effect.scoped),
  );
};

const planePath = async (): Promise<string> =>
  join(await makeTempDir("delegates-reader-"), "control.sqlite");

const identityFor = async (sessionId: string): Promise<SessionIdentity> => {
  const sessionDir = await makeTempDir("delegates-reader-store-");
  return { sessionId, sessionDir, cwd: sessionDir, agentDir: sessionDir };
};

const models = (): HostModelAdapter => new HostModelAdapter(stubHostSource());

it("a run row is answered when the control plane is opened read-only", async () => {
  const path = await planePath();
  await seedPlane(path, [runRow("run-1")]);

  const row = await Effect.runPromise(openReadOnlyReader(path).readPlane((tx) => tx.run("run-1")));

  assert.ok(Option.isSome(row));
  assert.strictEqual(row.value.runId, "run-1");
  assert.strictEqual(row.value.status, "claimed");
});

it("a write is refused when the same file is opened read-only", async () => {
  const path = await planePath();
  await seedPlane(path, [runRow("run-1")]);
  const reader = openReadOnlyReader(path);

  const failure = await Effect.runPromise(
    reader.readPlane((tx) => tx.upsertRun(runRow("run-2"))).pipe(Effect.flip),
  );

  // SQLite's own refusal, mapped to the reader's one typed error.
  assert.ok(Schema.is(ReadOnlyRefused)(failure), String(failure));
  assert.deepStrictEqual(
    await Effect.runPromise(reader.readPlane((tx) => tx.allRuns())).then((rows) =>
      rows.map((row) => row.runId),
    ),
    ["run-1"],
  );
});

it("a store whose schema version is unknown is refused when it is opened", async () => {
  const path = await planePath();
  await seedPlane(path, [runRow("run-1")]);
  await setPlaneSchemaVersion(path, SCHEMA_VERSION + 1);

  let read = false;
  const failure = await Effect.runPromise(
    openReadOnlyReader(path)
      .readPlane(() => {
        read = true;
        return Effect.succeed(0);
      })
      .pipe(Effect.flip),
  );

  assert.ok(Schema.is(SchemaTooNew)(failure), String(failure));
  assert.strictEqual(failure.found, SCHEMA_VERSION + 1);
  assert.strictEqual(failure.supported, SCHEMA_VERSION);
  assert.ok(Str.includes(failure.file, path), failure.file);
  assert.strictEqual(read, false);
});

it("no write member is offered when the service is inspected", async () => {
  const reader = await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(ReadOnlyReaderLayer);
      return Context.get(context, ReadOnlyReader);
    }).pipe(Effect.scoped),
  );

  assert.deepStrictEqual(
    // oxlint-disable-next-line effecttsgo/prefer-effect-record -- the exact runtime key set is the subject
    Object.keys(reader),
    ["readPlane", "readStoredRun"],
  );
});

it("the run store is read while the child holds it when a child is live", async () => {
  const identity = await identityFor("s-1");
  const writer = await openTestSession({ identity, models: models() });
  try {
    await writer.harness.commit(async (tx) => {
      const doc = await tx.doc(ProbeDoc);
      doc.counter = 1;
    }, BACKGROUND_CONTEXT);
    const reader = openReadOnlyReader(storePathFor(identity));

    assert.deepStrictEqual(
      await Effect.runPromise(reader.readStoredRun((read) => read.snapshot(ProbeDoc))),
      { counter: 1 },
    );

    // The reader took no write lock: the live writer's next commit still lands.
    await writer.harness.commit(async (tx) => {
      const doc = await tx.doc(ProbeDoc);
      doc.counter = 2;
    }, BACKGROUND_CONTEXT);
    assert.deepStrictEqual(
      await Effect.runPromise(reader.readStoredRun((read) => read.snapshot(ProbeDoc))),
      { counter: 2 },
    );
  } finally {
    await writer.close();
  }
});

it("the listing makes no child call when a refused session reads the plane", async () => {
  const path = await planePath();
  await seedPlane(path, [runRow("run:kept")]);
  // `entry.ts`'s refused read is this call: the plane, opened through the reader.
  const view = await readPlaneView(path);
  const stub = makeStubPi({ mode: "rpc" });

  await printDelegatesListing(stub.context as ExtensionContext, {
    definitions: [],
    log: () => nullLogSink,
    revoked: () => refused,
    reader: () => Promise.resolve(view),
  });

  assert.strictEqual(stub.notices.length, 1);
  const notice = stub.notices[0]?.message ?? "";
  assert.ok(Str.endsWith(notice, "run:kept scout · queued"), notice);
  // The reader holds no child link, so no child was asked: the view is the plane's rows.
  assert.deepStrictEqual(
    view.runs.map((run) => run.runId),
    ["run:kept"],
  );
});
