/* oxlint-disable effecttsgo/async-function -- imports no Effect module, so the Effect-native form is unavailable */
import { LiveDoc, type LiveState, type ToolSlot, type WatchEnd } from "@earendil-works/pi-durable";
import type { DocEndKind } from "../runtime/observe.ts";
import { endOf } from "../runtime/observe.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { conversationId as toConversationId } from "../domain/ids.ts";

export type SlotStatus = ToolSlot["status"];

export interface RunActivity {
  readonly tool: string | null;
  readonly slot: SlotStatus | null;
  readonly turns: number;
  /** The runtime clock at the arrival; presentations derive an age from it. */
  readonly at: number;
}

/**
 * Activity is name, slot and turn count only. The live document also carries
 * `tools[].output`, `tools[].details` and `generation.message`; none of them
 * may reach this projection, so a surface can never show a transcript.
 */
export const activityOf = (live: LiveState | undefined, at: number): RunActivity => {
  const slot = live?.tools?.at(-1);
  return {
    tool: slot?.name ?? null,
    slot: slot?.status ?? null,
    turns: live?.run?.turns ?? 0,
    at,
  };
};

/**
 * Attach one per-child activity watch. The sink sees the current activity at
 * attach, then one activity per live-document change. Returns an idempotent
 * detach; the watch ends once when the runtime closes.
 */
export const watchActivity = async (
  runtime: SessionRuntime,
  conversationId: number,
  onActivity: (activity: RunActivity) => void,
  onEnd?: (kind: DocEndKind, reason?: string) => void,
): Promise<() => void> => {
  let advanced = false;
  let ended = false;
  const observer = {
    advance(
      call: { readonly kind: "value"; readonly value: LiveState } | { readonly kind: "failed" },
    ) {
      if (call.kind !== "value" || ended) return;
      advanced = true;
      onActivity(activityOf(call.value, runtime.now()));
    },
    end(end: WatchEnd) {
      if (ended) return;
      ended = true;
      const folded = endOf(end);
      onEnd?.(folded.kind, folded.reason);
    },
  };
  const observation = await runtime.run((context) =>
    runtime.harness.observeDoc(LiveDoc, toConversationId(conversationId), observer, context),
  );
  if (observation === undefined) return () => {};
  if (!advanced && !ended) onActivity(activityOf(observation.value, runtime.now()));
  return () => observation.detach();
};
