import type { HarnessInspection, TaskRecord } from "@earendil-works/pi-durable";

/** How many more children may start now. Never negative, never above either difference. */
export const available = (
  laneCap: number,
  laneLive: number,
  sessionCeiling: number,
  sessionLive: number,
): number => {
  const laneRoom = laneCap - laneLive;
  const sessionRoom = sessionCeiling - sessionLive;
  if (laneRoom <= 0 || sessionRoom <= 0) return 0;
  return Math.min(laneRoom, sessionRoom);
};

export interface LiveCounts {
  readonly laneLive: number;
  readonly sessionLive: number;
}

/**
 * A run holds a slot while it runs or while it sleeps on a signal (its child is
 * working). A task that was created but not admitted yet reserves its slot, so
 * a concurrent fanout cannot overfill the cap. A task sleeping on its admission
 * retry holds no slot.
 */
const holdsSlot = (record: {
  readonly state: {
    readonly status: string;
    readonly signals?: readonly unknown[];
  };
}): boolean =>
  record.state.status === "pending" ||
  record.state.status === "running" ||
  (record.state.status === "sleeping" && (record.state.signals?.length ?? 0) > 0);

/** Live run tasks, read outside any commit callback. `self` excludes the caller's own task. */
export const liveCounts = (
  inspection: HarnessInspection,
  lane: string,
  options: {
    readonly excludeTaskId?: number;
    /** Direct children a task runtime owns; merged with `inspection` by task id. */
    readonly ownedTasks?: readonly TaskRecord<unknown, unknown, unknown>[];
  } = {},
): LiveCounts => {
  const records = new Map<
    number,
    Pick<TaskRecord<unknown, unknown, unknown>, "id" | "kind" | "input" | "state">
  >();
  for (const task of inspection.tasks)
    records.set(task.record.id as unknown as number, task.record);
  for (const task of options.ownedTasks ?? []) records.set(task.id as unknown as number, task);

  let laneLive = 0;
  let sessionLive = 0;
  for (const record of records.values()) {
    if (record.kind !== "delegates.run") continue;
    if (
      options.excludeTaskId !== undefined &&
      (record.id as unknown as number) === options.excludeTaskId
    ) {
      continue;
    }
    if (!holdsSlot({ state: record.state as { status: string; signals?: readonly unknown[] } })) {
      continue;
    }
    sessionLive += 1;
    const taskLane = (record.input as { readonly lane?: unknown }).lane;
    if (taskLane === lane) laneLive += 1;
  }
  return { laneLive, sessionLive };
};

export interface AdmissionHost {
  /** `harness.inspect()`, never read inside a commit callback. */
  readonly inspect: () => Promise<HarnessInspection>;
  readonly caps: () => { readonly laneCap: number; readonly sessionCeiling: number };
  /** The admission poll interval, on the injected clock. */
  readonly pollMs: number;
}
