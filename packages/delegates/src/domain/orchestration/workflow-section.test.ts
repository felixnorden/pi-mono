/* oxlint-disable effecttsgo/async-function -- `PromptSection.render` and the sandbox's promise members are the released shapes these tests drive */
import { assert, it } from "@effect/vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { rejects, throws } from "../../../test-support/assertions.ts";
import {
  RefusingSandbox,
  WORKFLOW_SECTION_KEY,
  diagnosticSandbox,
  refusingSandbox,
  workflowSection,
} from "./workflow-section.ts";

const REFUSAL = /this runtime runs no script/;

it("the workflow section uses its published key", () => {
  assert.strictEqual(workflowSection().key, WORKFLOW_SECTION_KEY);
  assert.strictEqual(WORKFLOW_SECTION_KEY, "workflow-script");
});

it("the workflow section tells the model to pass the script to codemode", async () => {
  const text = await workflowSection().render({} as never, BACKGROUND_CONTEXT);

  assert.match(text ?? "", /codemode/);
  assert.match(text ?? "", /script/);
});

it("the refusing sandbox declines a start with its own words", () => {
  throws(() => refusingSandbox().start("1", {} as never), REFUSAL);
});

it("the refusing sandbox declines an execute with the prefixed words", async () => {
  await rejects(refusingSandbox().execute("1"), REFUSAL);
});

it("the refusing sandbox holds no tools and closes without a worker", async () => {
  const sandbox = new RefusingSandbox();

  assert.deepStrictEqual(sandbox.tools, []);
  assert.deepStrictEqual(sandbox.globals, []);
  assert.strictEqual(sandbox.unregisterTool(), false);
  sandbox.registerTool();
  assert.deepStrictEqual(sandbox.tools, []);
  await sandbox.close();
});

it("the diagnostic sandbox names itself when a start fails", () => {
  throws(
    () => diagnosticSandbox(refusingSandbox()).start("1", {} as never),
    /workflow sandbox: this runtime runs no script/,
  );
});

it("the diagnostic sandbox delegates the table, the execute and the close", async () => {
  const inner = refusingSandbox();
  const sandbox = diagnosticSandbox(inner);

  assert.deepStrictEqual(sandbox.tools, inner.tools);
  assert.deepStrictEqual(sandbox.globals, inner.globals);
  assert.strictEqual(sandbox.unregisterTool("read"), false);
  sandbox.registerTool({ name: "read" } as never);
  await rejects(sandbox.execute("1"), REFUSAL);
  await sandbox.close();
});
