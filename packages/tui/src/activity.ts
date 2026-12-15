// Pure scripted-event activity state machine for the footer timer.
//
// Every wall-clock instant of an open run is charged to exactly one of four
// exclusive buckets — inference, tool, waiting, or implicit overhead — and
// the tracker exposes a deterministic breakdown at any injected `now`.
// The class mirrors TurnTelemetryTracker (telemetry.ts): the constructor
// takes no clock, every method takes `now`, and handle() dispatches typed
// descriptors. Date.now() lives only in the pi event wiring (index.ts).

import { Context, Layer } from "effect";
import type { FooterState } from "./state.ts";

export type MessageRole = "user" | "assistant" | "toolResult";

export type ActivityEvent =
  | { type: "run_start" | "run_end"; now: number }
  | { type: "message_start" | "message_end"; role: MessageRole; now: number }
  | { type: "tool_start" | "tool_end"; callId: string; now: number }
  | { type: "wait_start" | "wait_end"; now: number };

export interface TimeBreakdown {
  inference: number;
  tool: number;
  wait: number;
  total: number;
}

/** One of the four exclusive activities; overhead is the residual bucket. */
type Activity = "inference" | "tool" | "wait" | "overhead";

const ZERO_BREAKDOWN: TimeBreakdown = { inference: 0, tool: 0, wait: 0, total: 0 };

export class ActivityTracker {
  private runOpen = false;
  private runStart: number | undefined;
  private openMessage = false;
  private readonly openTools = new Set<string>();
  private waitOpen = false;
  private activity: Activity | undefined;
  private openSince: number | undefined;
  private inferenceMs = 0;
  private toolMs = 0;
  private waitMs = 0;
  private frozen: TimeBreakdown | undefined;

  /** Dispatches a scripted event, charging the outgoing activity's interval. */
  handle(event: ActivityEvent): void {
    switch (event.type) {
      case "run_start":
        this.startRun(event.now);
        return;
      case "run_end":
        this.closeRun(event.now);
        return;
      case "message_start":
        this.startMessage(event.role, event.now);
        return;
      case "message_end":
        this.endMessage(event.role, event.now);
        return;
      case "tool_start":
        this.startTool(event.callId, event.now);
        return;
      case "tool_end":
        this.endTool(event.callId, event.now);
        return;
      case "wait_start":
        this.startWait(event.now);
        return;
      case "wait_end":
        this.endWait(event.now);
        return;
    }
  }

  /** True while an agent run is open. */
  isRunOpen(): boolean {
    return this.runOpen;
  }

  /** True while a blocking user-facing prompt is open. */
  isWaiting(): boolean {
    return this.waitOpen;
  }

  /**
   * Milliseconds of the open user-wait at `now`, or 0 when no prompt is
   * open (parity with the previous waitingMs helper).
   */
  waitingMs(now: number): number {
    if (!this.waitOpen || this.activity !== "wait" || this.openSince === undefined) return 0;
    return Math.max(0, now - this.openSince);
  }

  /**
   * The bucket totals at `now`: accumulated charged intervals plus the
   * open activity's span. While no run is open this returns the frozen
   * breakdown from the last closeRun (all zeros before any run).
   */
  breakdown(now: number): TimeBreakdown {
    if (!this.runOpen) return this.frozen ?? ZERO_BREAKDOWN;
    const total = Math.max(0, now - (this.runStart ?? now));
    return { ...this.snapshots(now), total };
  }

  /**
   * Folds every open span into its accumulator and freezes the run's
   * breakdown, so the idle render can show the split next to the done
   * total. Returns the frozen breakdown.
   */
  closeRun(now: number): TimeBreakdown {
    this.charge(now);
    if (!this.runOpen) return this.frozen ?? ZERO_BREAKDOWN;

    // charge() already folded the open span into the accumulators; reading
    // the accumulators directly avoids double-counting it via snapshots().
    const total = Math.max(0, now - (this.runStart ?? now));
    this.frozen = { inference: this.inferenceMs, tool: this.toolMs, wait: this.waitMs, total };
    this.runOpen = false;
    this.runStart = undefined;
    this.activity = undefined;
    this.openSince = undefined;
    this.openMessage = false;
    this.openTools.clear();
    this.waitOpen = false;
    return this.frozen;
  }

  private startRun(now: number): void {
    // A run start opens a fresh machine. agent_start overwrites a previous
    // run in the old wiring, so an unconditional reset matches that.
    this.runOpen = true;
    this.runStart = now;
    this.openMessage = false;
    this.openTools.clear();
    this.waitOpen = false;
    this.inferenceMs = 0;
    this.toolMs = 0;
    this.waitMs = 0;
    this.frozen = undefined;
    this.setActivity(now);
  }

  private startMessage(role: MessageRole, now: number): void {
    if (!this.runOpen || role !== "assistant") return;
    if (this.openMessage) return; // defensive: already open
    this.charge(now);
    this.openMessage = true;
    this.setActivity(now);
  }

  private endMessage(role: MessageRole, now: number): void {
    if (!this.runOpen || role !== "assistant") return;
    if (!this.openMessage) return; // defensive: not open
    this.charge(now);
    this.openMessage = false;
    this.setActivity(now);
  }

  private startTool(callId: string, now: number): void {
    if (!this.runOpen) return;
    if (this.openTools.has(callId)) return; // defensive: already running
    this.charge(now);
    this.openTools.add(callId);
    this.setActivity(now);
  }

  private endTool(callId: string, now: number): void {
    if (!this.runOpen) return;
    if (!this.openTools.has(callId)) return; // defensive: not running
    this.charge(now);
    this.openTools.delete(callId);
    this.setActivity(now);
  }

  private startWait(now: number): void {
    if (!this.runOpen || this.waitOpen) return; // defensive: nested prompts
    this.charge(now);
    this.waitOpen = true;
    this.setActivity(now);
  }

  private endWait(now: number): void {
    if (!this.runOpen || !this.waitOpen) return;
    this.charge(now);
    this.waitOpen = false;
    this.setActivity(now);
  }

  /** Charge the outgoing activity's open interval into its accumulator. */
  private charge(now: number): void {
    if (this.activity === undefined || this.openSince === undefined) return;
    const delta = Math.max(0, now - this.openSince);
    switch (this.activity) {
      case "inference":
        this.inferenceMs += delta;
        break;
      case "tool":
        this.toolMs += delta;
        break;
      case "wait":
        this.waitMs += delta;
        break;
      case "overhead":
        break; // implicit residual; no accumulator
    }
  }

  /**
   * The next activity is a pure function of the open counts; priority is
   * waiting > tool > inference, with overhead as the residual.
   */
  private setActivity(now: number): void {
    let next: Activity;
    if (!this.runOpen) next = "overhead";
    else if (this.waitOpen) next = "wait";
    else if (this.openTools.size > 0) next = "tool";
    else if (this.openMessage) next = "inference";
    else next = "overhead";
    this.activity = next;
    this.openSince = now;
  }

  /** Accumulators plus the open activity's span at `now`. */
  private snapshots(now: number): { inference: number; tool: number; wait: number } {
    let inference = this.inferenceMs;
    let tool = this.toolMs;
    let wait = this.waitMs;
    if (this.activity === "inference" && this.openSince !== undefined) {
      inference += Math.max(0, now - this.openSince);
    } else if (this.activity === "tool" && this.openSince !== undefined) {
      tool += Math.max(0, now - this.openSince);
    } else if (this.activity === "wait" && this.openSince !== undefined) {
      wait += Math.max(0, now - this.openSince);
    }
    return { inference, tool, wait };
  }
}

// ---------------------------------------------------------------------------
// toTrackerEvent — the pi-to-tracker seam. index.ts reads pi event fields
// (message.role, toolCallId) and passes a plain object; the tracker module
// never imports pi types (mock boundary rule). Only assistant messages map
// to tracker descriptors; user and toolResult messages return undefined and
// are dropped by the wiring.
// ---------------------------------------------------------------------------

export type TrackerEventSource =
  // role accepts any string: pi message roles include custom app roles beyond
  // the tracker vocabulary (user/assistant/toolResult); only `assistant`
  // maps, so the boundary needs no knowledge of pi's full union. Each kind
  // is a single literal so TS narrows the discriminated union exactly.
  | { kind: "message_start"; role: string; now: number }
  | { kind: "message_end"; role: string; now: number }
  | { kind: "tool_execution_start"; toolCallId: string; now: number }
  | { kind: "tool_execution_end"; toolCallId: string; now: number };

export const TRACKER_EVENT_SOURCE = {
  messageStart: (role: string, now: number): TrackerEventSource => ({
    kind: "message_start",
    role,
    now,
  }),
  messageEnd: (role: string, now: number): TrackerEventSource => ({
    kind: "message_end",
    role,
    now,
  }),
  toolExecutionStart: (toolCallId: string, now: number): TrackerEventSource => ({
    kind: "tool_execution_start",
    toolCallId,
    now,
  }),
  toolExecutionEnd: (toolCallId: string, now: number): TrackerEventSource => ({
    kind: "tool_execution_end",
    toolCallId,
    now,
  }),
};

/**
 * Translates a pi-shaped event field set into an `ActivityEvent`, or
 * `undefined` when the event must not charge a tracker bucket (every
 * non-assistant message). The call id passes through to pair parallel tool
 * executions per call.
 */
export function toTrackerEvent(source: TrackerEventSource): ActivityEvent | undefined {
  if (source.kind === "message_start" || source.kind === "message_end") {
    // toolResult messages would otherwise pair as an assistant span; the
    // tracker already ignores non-assistant roles, but the boundary kills
    // them before they reach the machine.
    if (source.role !== "assistant") return undefined;
    return { type: source.kind, role: "assistant", now: source.now };
  }
  return {
    type: source.kind === "tool_execution_start" ? "tool_start" : "tool_end",
    callId: source.toolCallId,
    now: source.now,
  };
}

/**
 * Owns dispatch and the per-session reset of the `ActivityTracker` that lives
 * in `FooterState.tracker`. The service keeps no state of its own: the state
 * slot is the single owner, so plan 1's frozen port type
 * (`activity: () => FooterState["tracker"]`) and this facade read the same
 * object.
 */
export class ActivityService extends Context.Service<
  ActivityService,
  {
    /** The current tracker. Synchronous: the footer render reads it per frame. */
    readonly tracker: () => ActivityTracker;
    readonly handle: (event: ActivityEvent) => void;
    /** Per-session reset: a new machine, installed in the live state slot. */
    readonly reset: () => void;
  }
>()("@ftrdotdev/pi-tui/activity/ActivityService") {}
export const ActivityServiceLayer = (getState: () => FooterState): Layer.Layer<ActivityService> =>
  Layer.sync(ActivityService, () => {
    const handle = (event: ActivityEvent): void => {
      getState().tracker.handle(event);
    };
    return ActivityService.of({
      tracker: () => getState().tracker,
      handle,
      reset: () => {
        getState().tracker = new ActivityTracker();
      },
    });
  });

export const ActivityServiceTestLayer = (getState: () => FooterState) =>
  ActivityServiceLayer(getState);
