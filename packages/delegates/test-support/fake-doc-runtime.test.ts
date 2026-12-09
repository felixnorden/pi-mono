/* oxlint-disable effecttsgo/async-function -- reads `LiveDoc`'s promise members through the document double */
import { LiveDoc } from "@earendil-works/pi-durable";
import { assert, it } from "@effect/vitest";
import { RunIndexDoc } from "../src/domain/run-records.ts";
import { docAddress, fakeDocRuntime } from "./fake-doc-runtime.ts";

it("a conversation-scoped document is addressed by its conversation", async () => {
  const fake = fakeDocRuntime({ docs: { "pi.live:12": { run: { turns: 1 } } } });
  const seen: unknown[] = [];
  const observer = {
    advance: (call: { readonly kind: string; readonly value?: unknown }) => {
      if (call.kind === "value") seen.push(call.value);
    },
    end: () => {},
  };
  const observation = await (
    fake.runtime.harness as unknown as {
      observeDoc: (
        token: unknown,
        key: number,
        observer: unknown,
        context: undefined,
      ) => Promise<{ readonly value: unknown; readonly detach: () => void } | undefined>;
    }
  ).observeDoc(LiveDoc, 12, observer, undefined);
  assert.deepStrictEqual(observation?.value, { run: { turns: 1 } });
  assert.deepStrictEqual(fake.attached(), ["pi.live:12"]);

  fake.commitDoc("pi.live:12", { run: { turns: 2 } });
  assert.deepStrictEqual(seen, [{ run: { turns: 2 } }]);

  observation?.detach();
  assert.deepStrictEqual(fake.attached(), []);
});

it("a session document keeps its kind as the address", () => {
  assert.strictEqual(docAddress(RunIndexDoc), "delegates.run-index");
  assert.strictEqual(docAddress(LiveDoc, "12"), "pi.live:12");
});
