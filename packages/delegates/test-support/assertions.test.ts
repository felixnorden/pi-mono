/* oxlint-disable effecttsgo/async-function -- drives the promise assertion helper, `rejects` */
import { assert, it } from "@effect/vitest";
import { Schema } from "effect";
import { rejects, throws } from "./assertions.ts";

class Named extends Schema.TaggedError<Named, { readonly brand: unique symbol }>()("Named", {
  field: Schema.String,
  message: Schema.String,
}) {}

/** The fixture the tests raise: `Named` over `field`, with `Named: bad <field>`. */
const named = (field: string): Named => Named.make({ field, message: `bad ${field}` });

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/** The failure a call raises, or `undefined` when it returns. */
const failureOf = async (call: () => Promise<unknown>): Promise<Error | undefined> =>
  call().then(() => undefined, asError);

it("rejects passes a rejection to the check and agrees on the field", async () => {
  await rejects(Promise.reject(named("skills")), (error) => Schema.is(Named)(error));
  await rejects(
    Promise.reject(named("skills")),
    (error) => Schema.is(Named)(error) && error.field === "skills",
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
      Promise.reject(named("tools")),
      (error) => Schema.is(Named)(error) && error.field === "skills",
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
      throw named("gates");
    },
    (error) => Schema.is(Named)(error) && error.field === "gates",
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
        throw named("gates");
      },
      (error) => Schema.is(Named)(error) && error.field === "tools",
    );
  } catch (error) {
    failure = asError(error);
  }

  assert.match(failure?.message ?? "", /Named: bad gates/);
});
