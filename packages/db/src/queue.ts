// packages/db/src/queue.ts
//
// Thin typed access to the pgmq queues (05.data-model.md "Queues
// (pgmq)", ADR-007). The message shapes live in packages/core; nothing here
// knows what a job means. pgmq functions run as the caller, so the connection
// needs the grants migration 0012 gives `app_service`.
//
// Producers call `sendJob` inside the same transaction as the row the job acts
// on, so a rollback drops the job too.

import { AsyncLocalStorage } from "node:async_hooks";

import type { Tx } from "./client";

export const QUEUES = {
  outboundMessages: "mt_outbound_messages",
  webhookDeliveries: "mt_webhook_deliveries",
  invoiceJobs: "mt_invoice_jobs",
  sync: "mt_sync",
  aiTurns: "mt_ai_turns",
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const QUEUE_NAMES: readonly QueueName[] = Object.values(QUEUES);

/** One message as pgmq returns it. */
export interface QueueMessage<T> {
  msgId: number;
  /** How many times the message has been read: the at-least-once counter. */
  readCount: number;
  enqueuedAt: Date;
  /** The message is invisible until this moment. */
  visibleAt: Date;
  message: T;
}

export interface QueueMetrics {
  queueName: string;
  queueLength: number;
  newestMessageAgeSec: number | null;
  oldestMessageAgeSec: number | null;
  totalMessages: number;
}

interface RawMessageRow {
  msg_id: number;
  read_ct: number;
  enqueued_at: Date;
  vt: Date;
  message: unknown;
}

function assertQueue(queue: string): asserts queue is QueueName {
  if (!(QUEUE_NAMES as readonly string[]).includes(queue)) {
    throw new Error(`unknown queue: ${JSON.stringify(queue)}`);
  }
}

/** Enqueues one message, invisible for `delaySeconds`. Returns the pgmq message id. */
/** A job enqueued inside a `collectKicks` scope (ADR-045). The caller runs it after commit. */
export interface Kick {
  readonly queue: QueueName;
  readonly msgId: number;
  readonly delaySeconds: number;
}

const kickScope = new AsyncLocalStorage<Kick[]>();

/**
 * Runs `fn` and returns the jobs that `sendJob` enqueued inside it, in order (ADR-045 "Kicks").
 * Call it around the whole transaction and run the kicks only after `fn` resolves, so a
 * rolled-back transaction gives no kicks. A message from a rolled-back savepoint can still be
 * listed; claiming it later finds nothing. Scopes nest: an inner scope keeps its own kicks.
 */
export async function collectKicks<T>(fn: () => Promise<T>): Promise<{ result: T; kicks: Kick[] }> {
  const kicks: Kick[] = [];
  const result = await kickScope.run(kicks, fn);
  return { result, kicks };
}

/**
 * Records a job that SQL enqueued itself (a `security definer` function that calls `pgmq.send`),
 * so it is kicked like one from `sendJob`. Outside a `collectKicks` scope it does nothing.
 */
export function recordKick(kick: Kick): void {
  kickScope.getStore()?.push(kick);
}

export async function sendJob(tx: Tx, queue: QueueName, message: unknown, delaySeconds = 0): Promise<number> {
  assertQueue(queue);
  // `::text::jsonb`: with a bare jsonb cast postgres.js would JSON-encode the
  // already-encoded string and store a JSON string instead of an object.
  const rows = await tx<{ msg_id: number }[]>`
    select pgmq.send(${queue}::text, ${JSON.stringify(message)}::text::jsonb, ${delaySeconds}::integer) as msg_id
  `;
  const row = rows[0];
  if (row === undefined) throw new Error(`pgmq.send returned no message id for ${queue}`);
  const msgId = Number(row.msg_id);
  kickScope.getStore()?.push({ queue, msgId, delaySeconds });
  return msgId;
}

/**
 * Reads up to `qty` messages and hides them for `visibilityTimeoutSeconds`.
 * A message not deleted or archived in that window becomes visible again, so
 * every consumer must be idempotent (NFR-022).
 */
export async function readJobs<T>(
  tx: Tx,
  queue: QueueName,
  visibilityTimeoutSeconds: number,
  qty = 1,
): Promise<QueueMessage<T>[]> {
  assertQueue(queue);
  const rows = await tx<RawMessageRow[]>`
    select msg_id, read_ct, enqueued_at, vt, message
    from pgmq.read(${queue}::text, ${visibilityTimeoutSeconds}::integer, ${qty}::integer)
  `;
  return rows.map((row) => ({
    msgId: row.msg_id,
    readCount: row.read_ct,
    enqueuedAt: row.enqueued_at,
    visibleAt: row.vt,
    message: row.message as T,
  }));
}

/**
 * Claims one message by id and hides it for `visibilityTimeoutSeconds` (`mt.claim_job`, ADR-045).
 * Null when the message is gone or not visible now (a drain or another kick holds it, or its
 * delay has not passed). Bumps `read_ct` as `pgmq.read` does.
 */
export async function claimJob<T>(
  tx: Tx,
  queue: QueueName,
  msgId: number,
  visibilityTimeoutSeconds: number,
): Promise<QueueMessage<T> | null> {
  assertQueue(queue);
  const rows = await tx<RawMessageRow[]>`
    select msg_id, read_ct, enqueued_at, vt, message
    from mt.claim_job(${queue}::text, ${msgId}::bigint, ${visibilityTimeoutSeconds}::integer)
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    msgId: Number(row.msg_id),
    readCount: row.read_ct,
    enqueuedAt: row.enqueued_at,
    visibleAt: row.vt,
    message: row.message as T,
  };
}

/** Moves a message to its archive table. False when it was already gone. */
export async function archiveJob(tx: Tx, queue: QueueName, msgId: number): Promise<boolean> {
  assertQueue(queue);
  const rows = await tx<{ ok: boolean }[]>`select pgmq.archive(${queue}::text, ${msgId}::bigint) as ok`;
  return rows[0]?.ok ?? false;
}

/** Drops a message without a copy. Prefer `archiveJob` (ADR-007). */
export async function deleteJob(tx: Tx, queue: QueueName, msgId: number): Promise<boolean> {
  assertQueue(queue);
  const rows = await tx<{ ok: boolean }[]>`select pgmq.delete(${queue}::text, ${msgId}::bigint) as ok`;
  return rows[0]?.ok ?? false;
}

/** Sets a message's visibility timeout from now. */
export async function setJobVisibility(
  tx: Tx,
  queue: QueueName,
  msgId: number,
  visibilityTimeoutSeconds: number,
): Promise<void> {
  assertQueue(queue);
  await tx`select pgmq.set_vt(${queue}::text, ${msgId}::bigint, ${visibilityTimeoutSeconds}::integer)`;
}

/** Queue depth and age (11.operations.md). */
export async function queueMetrics(tx: Tx, queue: QueueName): Promise<QueueMetrics> {
  assertQueue(queue);
  const rows = await tx<
    {
      queue_name: string;
      queue_length: number;
      newest_msg_age_sec: number | null;
      oldest_msg_age_sec: number | null;
      total_messages: number;
    }[]
  >`
    select queue_name, queue_length, newest_msg_age_sec, oldest_msg_age_sec, total_messages
    from pgmq.metrics(${queue}::text)
  `;
  const row = rows[0];
  if (row === undefined) throw new Error(`pgmq.metrics returned no row for ${queue}`);
  return {
    queueName: row.queue_name,
    queueLength: Number(row.queue_length),
    newestMessageAgeSec: row.newest_msg_age_sec,
    oldestMessageAgeSec: row.oldest_msg_age_sec,
    totalMessages: Number(row.total_messages),
  };
}

/**
 * Seconds the longest-waiting visible message has been due, or null when none is due (ADR-047).
 * A message that a running job holds, or a delayed one, is not due.
 */
export async function overdueSeconds(tx: Tx, queue: QueueName): Promise<number | null> {
  assertQueue(queue);
  const rows = await tx<{ sec: number | null }[]>`
    select floor(extract(epoch from clock_timestamp() - min(vt)))::int as sec
    from pgmq.${tx(`q_${queue}`)}
    where vt <= clock_timestamp()
  `;
  return rows[0]?.sec ?? null;
}
