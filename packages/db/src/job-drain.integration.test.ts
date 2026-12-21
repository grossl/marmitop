// covers ADR-045, ADR-047 (migration 0037: the drain call goes out only when a job is due; overdue age)
//
// The test database has pg_net but no Vault. Each test builds a stand-in for Vault inside a
// transaction and rolls it back, together with the queue changes. pg_net sends only after a
// commit, so no request leaves.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { Db, Tx } from "./client";
import { overdueSeconds, QUEUE_NAMES, QUEUES, sendJob } from "./queue";
import { createTestDb } from "./test-harness";

let db: Db;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db?.end({ timeout: 5 });
});

const URL = "https://api.example.com/internal/jobs/drain";
const ROLLBACK = new Error("rollback");

/** Runs `fn` with empty queues, then rolls everything back. */
async function inRolledBackTx(fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await db.begin(async (raw) => {
      const tx = raw as unknown as Tx;
      for (const queue of QUEUE_NAMES) await tx.unsafe(`delete from pgmq.q_${queue}`);
      await fn(tx);
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
}

async function fakeVault(tx: Tx): Promise<void> {
  await tx.unsafe(`
    create schema if not exists vault;
    create table vault.decrypted_secrets (name text, decrypted_secret text);
    insert into vault.decrypted_secrets values
      ('mt_job_drain_url', '${URL}'), ('mt_internal_secret', 'shh');
  `);
}

const callDrain = async (tx: Tx) =>
  (await tx<{ id: number | null }[]>`select mt.call_job_drain() as id`)[0]?.id ?? null;

describe("mt.call_job_drain", () => {
  test("sends nothing for empty queues, a delayed job, or a job that a run holds", async () => {
    await inRolledBackTx(async (tx) => {
      await fakeVault(tx);
      expect(await callDrain(tx)).toBeNull();
      await sendJob(tx, QUEUES.sync, { v: 1 }, 60);
      const held = await sendJob(tx, QUEUES.aiTurns, { v: 1 });
      await tx`select pgmq.set_vt(${QUEUES.aiTurns}::text, ${held}::bigint, 180)`;
      expect(await callDrain(tx)).toBeNull();
      expect(await tx`select 1 from net.http_request_queue where url = ${URL}`).toHaveLength(0);
    });
  });

  for (const queue of QUEUE_NAMES) {
    test(`calls the api with the secret when ${queue} has a due job`, async () => {
      await inRolledBackTx(async (tx) => {
        await fakeVault(tx);
        await sendJob(tx, queue, { v: 1 });
        expect(await callDrain(tx)).not.toBeNull();
        const [call] = await tx<{ url: string; headers: Record<string, string> }[]>`
          select url, headers from net.http_request_queue where url = ${URL}`;
        expect(call?.url).toBe(URL);
        expect(call?.headers["X-Mt-Internal-Secret"]).toBe("shh");
      });
    });
  }

  test("a due job without Vault does nothing", async () => {
    await inRolledBackTx(async (tx) => {
      await sendJob(tx, QUEUES.sync, { v: 1 });
      expect(await callDrain(tx)).toBeNull();
    });
  });
});

describe("overdueSeconds", () => {
  test("is the wait of the oldest due message; delayed messages do not count", async () => {
    await inRolledBackTx(async (tx) => {
      await tx`set local role app_service`;
      expect(await overdueSeconds(tx, QUEUES.sync)).toBeNull();
      await sendJob(tx, QUEUES.sync, { v: 1 }, 60);
      expect(await overdueSeconds(tx, QUEUES.sync)).toBeNull();
      const id = await sendJob(tx, QUEUES.sync, { v: 1 });
      await tx`update pgmq.q_mt_sync set vt = clock_timestamp() - interval '130 seconds' where msg_id = ${id}`;
      expect(await overdueSeconds(tx, QUEUES.sync)).toBeGreaterThanOrEqual(130);
    });
  });
});
