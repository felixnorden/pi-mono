/* oxlint-disable effecttsgo/async-function, effecttsgo/global-json, effecttsgo/global-json-in-effect, effecttsgo/prefer-effect-string -- the cutover is proven over a real socket and a real temp directory */
import { assert, it } from "@effect/vitest";
import { Array as EffectArray, Effect, Layer } from "effect";
import { dirEntries, existsPath, join, makeTempDir, readText } from "../test-support/platform.ts";
import { scanHygiene } from "../test-support/hygiene.ts";
import { ControlPlane } from "./control/plane.ts";
import { Projection } from "./control/projection.ts";
import { RUN_TASK_EXTENSION } from "./domain/names.ts";
import { SkillsCatalogue } from "./domain/skills.ts";
import { openSupervisorRuntime } from "./layers.ts";
import { createDelegatesRegistry } from "./runtime/extensions.ts";
import { LogSinkService, nullLogSink } from "./runtime/log.ts";
import type { PublishedRecord } from "./transport/contract.ts";

const identity = (sessionDir: string) => ({
  sessionId: "s-1",
  sessionDir,
  cwd: sessionDir,
  agentDir: sessionDir,
});

it("the supervisor opens no run store when a session starts", async () => {
  const sessionDir = await makeTempDir("delegates-cutover-");
  const handle = await openSupervisorRuntime({ identity: identity(sessionDir) });
  try {
    // The control plane is the only store the host touches; a run store would be a second writer.
    assert.strictEqual(await existsPath(join(sessionDir, "delegates-s-1.sqlite")), false);
    assert.strictEqual(await existsPath(join(sessionDir, "delegates-control.sqlite")), true);
    assert.deepStrictEqual(await dirEntries(join(sessionDir, "runs")), []);
  } finally {
    await handle.close();
  }
});

it("the supervisor registry installs no run task", () => {
  const installed = createDelegatesRegistry({ skills: SkillsCatalogue.make() });
  const names = EffectArray.map(
    installed.registry.snapshot().installed(),
    (extension) => extension.name,
  );

  assert.ok(!names.includes(RUN_TASK_EXTENSION));
  assert.ok(!names.includes("delegates.fanout"));
  // The coding tools bring their own tasks; the run task is the one that must be absent.
  const kinds = EffectArray.map(
    installed.registry.snapshot().tasks(),
    (task) => (task.definition as { readonly name?: string }).name,
  );
  assert.ok(!kinds.includes("delegates.run"));
});

it("no control-plane row carries the provider configuration when a feed folds", async () => {
  const projection = Projection.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(ControlPlane.layerTest(), LogSinkService.layer(nullLogSink))),
  );
  const program = Effect.gen(function* () {
    const plane = yield* ControlPlane;
    const folder = yield* Projection;
    const record: PublishedRecord = {
      kind: "state",
      runId: "run-1",
      sequence: 1,
      at: 10,
      status: "answered",
      outcome: { status: "answered", answer: "hello" },
    };
    yield* folder.apply(record);
    const runs = yield* plane.allRuns().pipe(Effect.orDie);
    const traces = yield* plane.traceRows("run-1").pipe(Effect.orDie);
    const controls = yield* plane.allPendingControls().pipe(Effect.orDie);
    return JSON.stringify({ runs, traces, controls });
  });

  const payload = await Effect.runPromise(program.pipe(Effect.provide(projection)));
  assert.ok(!payload.includes("sk-live"));
  assert.ok(!payload.includes("SECRET"));
});

it("no host source opens a store, installs a run task or opens a session graph", async () => {
  const PACKAGE_ROOT = join(import.meta.dirname, "..");
  const collect = async (dir: string, found: { path: string; source: string }[] = []) => {
    for (const entry of await dirEntries(join(PACKAGE_ROOT, dir))) {
      const path = join(dir, entry.name);
      if (entry.directory) await collect(path, found);
      else found.push({ path, source: await readText(join(PACKAGE_ROOT, path)) });
    }
    return found;
  };
  const sources = [...(await collect("src")), ...(await collect("test-support"))];

  const violations = EffectArray.filter(
    scanHygiene(sources),
    (violation) =>
      violation.kind === "store-open" ||
      violation.kind === "run-task-install" ||
      violation.kind === "host-session-graph",
  );

  assert.deepStrictEqual(violations, []);
});
