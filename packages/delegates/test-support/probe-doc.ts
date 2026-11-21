import { defineDoc } from "@earendil-works/pi-durable";

/** Gives store tests a document whose only purpose is durability. */
export const ProbeDoc = defineDoc<{ counter: number }>({
  kind: "delegates.test.probe",
  version: 1,
  scope: "session",
  initial: () => ({ counter: 0 }),
  checkpointWhen: () => true,
});
