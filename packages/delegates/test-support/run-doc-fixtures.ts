import { defineDocFamily, type JsonObject } from "@earendil-works/pi-durable";

/**
 * Three stored shapes, one per version: v1 before and after the workflow slice,
 * and v2 with the mode and the parent run id and without the terminal facts.
 */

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

/** The run document as version 2 wrote it: `mode` and `parentRunId` carried, no terminal facts. */
export const RunDocV2 = defineDocFamily<JsonObject, JsonObject>({
  kind: "delegates.run",
  version: 2,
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

/** The run document as version 3 wrote it: every terminal fact, and no notice marker. */
export const RunDocV3 = defineDocFamily<JsonObject, JsonObject>({
  kind: "delegates.run",
  version: 3,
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
    execution: seed.execution ?? "wait",
    maxTurns: null,
    resolution: null,
    failure: null,
    settledTaskId: null,
    retryCount: 0,
  }),
  checkpointWhen: () => true,
});
