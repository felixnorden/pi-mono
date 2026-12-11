/* oxlint-disable effecttsgo/async-function -- the storage commit callback is promise-shaped */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeTempDir } from "../../test-support/platform.ts";
import { GateDoc, gateKey } from "../domain/orchestration/gates.ts";
import { RequestDoc } from "../domain/orchestration/requests.ts";
import { DurableHarness } from "../runtime/harness.ts";
import { HostModelAdapter } from "../runtime/models.ts";
import { openTestSession, runIn, type TestSession } from "../../test-support/seams.ts";
import { stubHostSource } from "../../test-support/stub-model-source.ts";
import { applyControl } from "./control.ts";

const openSession = async (): Promise<TestSession> => {
  const sessionDir = await makeTempDir("delegates-child-control-");
  return openTestSession({
    identity: { sessionId: "s-1", sessionDir, cwd: sessionDir, agentDir: sessionDir },
    models: new HostModelAdapter(stubHostSource()),
    storage: new MemoryStorage(),
  });
};

const message = (fields: { readonly kind: string } & Record<string, unknown>) =>
  ({ id: 1, runId: "run-1", requestId: "control-1", ...fields }) as never;

it("a gate decision control message decides the child's own document", async () => {
  const session = await openSession();
  try {
    const key = gateKey("run-1", "deploy");
    await session.harness.commit(async (tx) => {
      const doc = await tx.doc(GateDoc, key, { runId: "run-1", gate: "deploy" });
      doc.status = "pending";
      doc.requestedAt = session.now();
      doc.deadline = session.now() + 3_600_000;
    }, BACKGROUND_CONTEXT);

    await runIn(
      session,
      applyControl(message({ kind: "gate", gate: "deploy", decision: "approve" }), session),
    );

    const doc = await runIn(
      session,
      Effect.flatMap(DurableHarness, (harness) => harness.snapshot(GateDoc, key)),
    );
    assert.strictEqual(doc?.status, "approved");
    assert.strictEqual(doc?.decision, "approve");
  } finally {
    await session.close();
  }
});

it("a decline control message cancels the child's own request", async () => {
  const session = await openSession();
  try {
    await session.harness.commit(async (tx) => {
      const doc = await tx.doc(RequestDoc, "ask-1", { requestId: "ask-1" });
      doc.runId = "run-1";
      doc.childRunId = "run-1";
      doc.requestId = "ask-1";
      doc.prompt = "Which environment?";
      doc.status = "pending";
      doc.requestedAt = session.now();
      doc.deadline = session.now() + 3_600_000;
    }, BACKGROUND_CONTEXT);

    await runIn(session, applyControl(message({ kind: "decline", askId: "ask-1" }), session));

    const doc = await runIn(
      session,
      Effect.flatMap(DurableHarness, (harness) => harness.snapshot(RequestDoc, "ask-1")),
    );
    assert.strictEqual(doc?.status, "cancelled");
  } finally {
    await session.close();
  }
});
