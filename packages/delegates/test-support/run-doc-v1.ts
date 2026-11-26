import { defineDocFamily, type JsonObject } from "@earendil-works/pi-durable";

/** The run document as version 1 wrote it before the workflow slice: no `mode`, no `parentRunId`. */
export const RunDocV1 = defineDocFamily<JsonObject, JsonObject>({
  kind: "delegates.run",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    definition: seed.definition ?? "",
    lane: seed.lane ?? "default",
    requestedAgent: "",
    task: "",
    requestId: "",
    attempt: 1,
    childConversationId: null,
    taskId: null,
    gateRunId: "",
    childRunIds: [],
    diagnostics: [],
  }),
  checkpointWhen: () => true,
});

/** The run document as version 1 wrote it after the workflow slice: it carries `mode` and `parentRunId`. */
export const RunDocV1WithMode = defineDocFamily<JsonObject, JsonObject>({
  kind: "delegates.run",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed) => ({
    definition: seed.definition ?? "",
    mode: seed.mode ?? "single",
    lane: seed.lane ?? "default",
    requestedAgent: "",
    task: "",
    requestId: "",
    attempt: 1,
    childConversationId: null,
    taskId: null,
    gateRunId: "",
    parentRunId: seed.parentRunId ?? null,
    childRunIds: [],
    diagnostics: [],
  }),
  checkpointWhen: () => true,
});
