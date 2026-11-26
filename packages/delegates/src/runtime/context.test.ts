import { assert, it } from "@effect/vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { operationContext } from "./context.ts";

it("a call with no signal uses the background context itself", () => {
  assert.strictEqual(operationContext(), BACKGROUND_CONTEXT);
  assert.strictEqual(operationContext(undefined), BACKGROUND_CONTEXT);
});

it("a call with a signal carries the caller's cancellation", () => {
  const controller = new AbortController();
  const context = operationContext(controller.signal);

  assert.notStrictEqual(context, BACKGROUND_CONTEXT);
  assert.strictEqual(context.abortSignal?.aborted, false);
  controller.abort();
  assert.strictEqual(context.abortSignal?.aborted, true);
  assert.strictEqual(BACKGROUND_CONTEXT.abortSignal, undefined);
});
