import type { ConversationId, EntryId, SubmissionId, TaskId } from "@earendil-works/pi-durable";

/**
 * Trusted boundary conversions between plain numeric IDs (JSON, URLs, SQLite, Feishu metadata)
 * and `@earendil-works/pi-durable`'s nominal branded ID types.
 *
 * Centralizing these conversions here removes scattered unsafe ID casts while keeping
 * nominal safety everywhere else.
 */

export function toConversationId(id: number): ConversationId {
  return id as ConversationId;
}

export function toEntryId(id: number): EntryId {
  return id as EntryId;
}

export function toSubmissionId(id: number): SubmissionId {
  return id as SubmissionId;
}

export function toTaskId(id: number | string): TaskId {
  return Number(id) as TaskId;
}

export function toOptionalEntryId(id: unknown): EntryId | undefined {
  return id === undefined ? undefined : toEntryId(idNumber(id));
}

export function idNumber(id: unknown): number {
  if (typeof id !== "number") throw new TypeError(`expected numeric id, got ${typeof id}`);
  return id;
}
