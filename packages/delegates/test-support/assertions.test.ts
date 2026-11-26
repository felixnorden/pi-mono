import { assert, it } from "@effect/vitest";
import { rejects, throws } from "./assertions.ts";

class Named extends Error {
  constructor(readonly field: string) {
    super(`bad ${field}`);
    this.name = "Named";
  }
}

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/** The failure a call raises, or `undefined` when it returns. */
const failureOf = async (call: () => Promise<unknown>): Promise<Error | undefined> =>
  call().then(() => undefined, asError);

it("rejects passes a rejection to the check and agrees on the field", async () => {
  await rejects(Promise.reject(new Named("skills")), (error) => error instanceof Named);
  await rejects(
    Promise.reject(new Named("skills")),
    (error) => error instanceof Named && error.field === "skills",
  );
});

it("rejects fails a promise that resolves, and names the value", async () => {
  const failure = await failureOf(() => rejects(Promise.resolve("quiet")));

  assert.match(failure?.message ?? "", /reject/);
  assert.match(failure?.message ?? "", /quiet/);
});

it("rejects fails a rejection the check does not accept, and names the failure", async () => {
  const failure = await failureOf(() =>
    rejects(
      Promise.reject(new Named("tools")),
      (error) => error instanceof Named && error.field === "skills",
    ),
  );

  assert.match(failure?.message ?? "", /Named: bad tools/);
});

it("rejects accepts a rejection with no check", async () => {
  await rejects(Promise.reject(new Error("any")));
});

it("throws hands the thrown value to the check", () => {
  throws(
    () => {
      throw new Named("gates");
    },
    (error) => error instanceof Named && error.field === "gates",
  );
});

it("throws fails a call that returns", () => {
  let failure: Error | undefined;
  try {
    throws(() => "quiet");
  } catch (error) {
    failure = asError(error);
  }

  assert.match(failure?.message ?? "", /return/);
});

it("throws fails a throw the check does not accept", () => {
  let failure: Error | undefined;
  try {
    throws(
      () => {
        throw new Named("gates");
      },
      (error) => error instanceof Named && error.field === "tools",
    );
  } catch (error) {
    failure = asError(error);
  }

  assert.match(failure?.message ?? "", /Named: bad gates/);
});
