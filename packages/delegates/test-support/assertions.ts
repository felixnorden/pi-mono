/* oxlint-disable effecttsgo/async-function -- the promise assertion helper awaits the promise its caller hands it */
import { assert } from "@effect/vitest";

/** A rejection or throw the caller accepts; `false` fails with the actual failure. */
export type FailureCheck = ((error: unknown) => boolean) | RegExp;

const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Whether `check` accepts `error`: a predicate decides, a pattern matches the description. */
const accepted = (check: FailureCheck, error: unknown): boolean =>
  check instanceof RegExp ? check.test(describe(error)) : check(error);

/**
 * Awaits `promise` and requires it to reject with a failure `check` accepts.
 *
 * chai's `assert` has no `rejects`, and node's is a second assertion surface in
 * the file. This keeps one surface and one failure message per call.
 */
export const rejects = async (
  promise: Promise<unknown>,
  check?: FailureCheck,
  message = "Expected the promise to reject",
): Promise<void> => {
  const settled = await promise.then(
    (value: unknown) => ({ rejected: false as const, value }),
    (error: unknown) => ({ rejected: true as const, error }),
  );
  if (!settled.rejected) {
    assert.fail(`${message}: it resolved with ${describe(settled.value)}`);
  }
  if (check !== undefined) {
    assert.isTrue(accepted(check, settled.error), `${message}: ${describe(settled.error)}`);
  }
};

/** Requires `thunk` to throw a failure `check` accepts. */
export const throws = (
  thunk: () => unknown,
  check?: FailureCheck,
  message = "Expected the call to throw",
): void => {
  let threw = false;
  let failure: unknown;
  try {
    thunk();
  } catch (error) {
    threw = true;
    failure = error;
  }
  if (!threw) assert.fail(`${message}: it returned without throwing`);
  if (check !== undefined) {
    assert.isTrue(accepted(check, failure), `${message}: ${describe(failure)}`);
  }
};
