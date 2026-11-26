import type { ConversationId, TaskId } from "@earendil-works/pi-durable";

/**
 * A durable task id from the plain number a document stores. `Id` is an erased
 * nominal number, so this is the one place the brand is asserted.
 */
export const taskId = <Result = unknown>(value: number): TaskId<Result> => value as TaskId<Result>;

/** A durable conversation id from the plain number a document stores. */
export const conversationId = (value: number): ConversationId => value as ConversationId;

/** The plain number a durable id carries, for documents and views. */
export const idNumber = (id: TaskId<unknown> | ConversationId): number => id;
