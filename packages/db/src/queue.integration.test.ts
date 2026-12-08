// packages/db/src/queue.integration.test.ts
//
// covers FR-107, FR-108, FR-174, NFR-022 (ADR-042)
//
// The four pgmq queues and the functions pg_cron drives (05.data-model.md
// "Queues (pgmq)", "pg_cron schedules"; ADR-007). The schedules themselves
// need pg_cron, which the test database lacks; the functions are called here
// directly.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { type Db, withoutContext, withUserSession } from "./client";
import {
  archiveJob,
  claimJob,
  collectKicks,
  deleteJob,
  QUEUE_NAMES,
  QUEUES,
  queueMetrics,
  readJobs,
  sendJob,
  setJobVisibility,
} from "./queue";
import {
  asService,
  createTestDb,
  errorCode,
  INSUFFICIENT_PRIVILEGE,
  type RestaurantFixture,
  seedRestaurant,
  truncateAll,
  truncateQueues,
} from "./test-harness";

let db: Db;
let a: RestaurantFixture;
let b: RestaurantFixture;

beforeAll(async () => {
  db = await createTestDb();
  await truncateAll(db);
  a = await seedRestaurant(db, "Fila A");
  b = await seedRestaurant(db, "Fila B");
});

beforeEach(async () => {
  await truncateQueues(db);
});

afterAll(async () => {
  await db?.end({ timeout: 5 });
});

interface OutboundMessage {
  v: 1;
  restaurantId: string;
  messageId: string;
}

describe("queue helpers on app_service", () => {
  test("all four queues exist", async () => {
    const rows = await db<{ queue_name: string }[]>`select queue_name from pgmq.meta order by queue_name`;
    expect(rows.map((r) => r.queue_name)).toEqual([...QUEUE_NAMES].sort());
  });

  test("send, read, archive round trip keeps the message shape", async () => {
    const message: OutboundMessage = { v: 1, restaurantId: a.restaurantId, messageId: a.messageId };
    const msgId = await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, message));
    expect(typeof msgId).toBe("number");

    const read = await asService(db, a.systemCtx, (tx) =>
      readJobs<OutboundMessage>(tx, QUEUES.outboundMessages, 30, 5),
    );
    expect(read).toHaveLength(1);
    expect(read[0]?.message).toEqual(message);
    expect(read[0]?.readCount).toBe(1);

    // Invisible while in flight.
    const again = await asService(db, a.systemCtx, (tx) => readJobs(tx, QUEUES.outboundMessages, 30));
    expect(again).toHaveLength(0);

    expect(await asService(db, a.systemCtx, (tx) => archiveJob(tx, QUEUES.outboundMessages, msgId))).toBe(true);
    const [archived] = await db<{ n: number }[]>`select count(*)::int as n from pgmq.a_mt_outbound_messages`;
    expect(archived?.n).toBe(1);
    expect(await asService(db, a.systemCtx, (tx) => archiveJob(tx, QUEUES.outboundMessages, msgId))).toBe(false);
  });

  test("a message enqueued in a rolled-back transaction never appears", async () => {
    await errorCode(() =>
      asService(db, a.attendantCtx, async (tx) => {
        await sendJob(tx, QUEUES.webhookDeliveries, {
          v: 1,
          restaurantId: a.restaurantId,
          deliveryId: a.webhookDeliveryId,
        });
        throw new Error("rollback");
      }),
    );
    const metrics = await asService(db, a.systemCtx, (tx) => queueMetrics(tx, QUEUES.webhookDeliveries));
    expect(metrics.queueLength).toBe(0);
  });

  test("a delayed message is invisible until its delay passes; visibility can be reset", async () => {
    const msgId = await asService(db, a.systemCtx, (tx) =>
      sendJob(
        tx,
        QUEUES.invoiceJobs,
        { v: 1, restaurantId: a.restaurantId, orderInvoiceId: a.orderInvoiceId, op: "issue" },
        60,
      ),
    );
    expect(await asService(db, a.systemCtx, (tx) => readJobs(tx, QUEUES.invoiceJobs, 30))).toHaveLength(0);
    await asService(db, a.systemCtx, (tx) => setJobVisibility(tx, QUEUES.invoiceJobs, msgId, 0));
    const read = await asService(db, a.systemCtx, (tx) => readJobs(tx, QUEUES.invoiceJobs, 30));
    expect(read.map((m) => m.msgId)).toEqual([msgId]);
    expect(await asService(db, a.systemCtx, (tx) => deleteJob(tx, QUEUES.invoiceJobs, msgId))).toBe(true);
  });

  test("an unknown queue name is refused before it reaches SQL", async () => {
    await expect(asService(db, a.systemCtx, (tx) => sendJob(tx, "nope" as never, {}))).rejects.toThrow("unknown queue");
  });

  test("app_service cannot drop or purge a queue", async () => {
    for (const statement of ["select pgmq.drop_queue('mt_sync')", "select pgmq.purge_queue('mt_sync')"]) {
      const code = await errorCode(() => withoutContext(db, (tx) => tx.unsafe(statement)));
      expect(code).not.toBeNull();
    }
    const rows = await db<{ queue_name: string }[]>`select queue_name from pgmq.meta where queue_name = 'mt_sync'`;
    expect(rows).toHaveLength(1);
  });

  test("the browser role cannot touch the queues", async () => {
    const code = await errorCode(() =>
      withUserSession(db, a.adminId, (tx) => tx`select pgmq.send('mt_sync', '{}'::jsonb)`),
    );
    expect(code).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

describe("scheduled functions", () => {
  // covers FR-174 (ADR-042): "Atualizar" enqueues one timestamp poll for the context's restaurant.
  describe("mt.request_whatsapp_refresh", () => {
    const refresh = (f: RestaurantFixture) =>
      asService(db, f.systemCtx, async (tx) => {
        const [row] = await tx<{ r: string }[]>`select mt.request_whatsapp_refresh() as r`;
        return row?.r;
      });
    const queued = async () => {
      const rows = await db<{ message: Record<string, unknown> }[]>`select message from pgmq.q_mt_sync order by msg_id`;
      return rows.map((r) => r.message);
    };

    test("enqueues one job for the context's restaurant, and not twice", async () => {
      expect(await refresh(a)).toBe("enqueued");
      expect(await refresh(a)).toBe("already_queued");
      expect(await queued()).toEqual([{ v: 1, restaurantId: a.restaurantId, op: "whatsapp_reconcile" }]);
    });

    test("restaurant B's refresh never enqueues for restaurant A", async () => {
      expect(await refresh(b)).toBe("enqueued");
      expect(await queued()).toEqual([{ v: 1, restaurantId: b.restaurantId, op: "whatsapp_reconcile" }]);
    });

    test("a disconnected integration enqueues nothing", async () => {
      await db`update public.integrations_whatsapp set status = 'disconnected' where restaurant_id = ${b.restaurantId}`;
      try {
        expect(await refresh(b)).toBe("not_connected");
        expect(await queued()).toEqual([]);
      } finally {
        await db`update public.integrations_whatsapp set status = 'connected' where restaurant_id = ${b.restaurantId}`;
      }
    });

    test("without a restaurant context it refuses", async () => {
      const code = await errorCode(() =>
        withoutContext(db, (tx) => tx`select mt.request_whatsapp_refresh()`, "app_service"),
      );
      expect(code).toBe(INSUFFICIENT_PRIVILEGE);
    });

    test("the polling functions are gone and the mode check allows push only", async () => {
      const [fns] = await db<{ n: number }[]>`
        select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'mt' and p.proname in ('enqueue_whatsapp_sync', 'enqueue_uatis_feed_pulls')`;
      expect(fns?.n).toBe(0);
      const code = await errorCode(
        () => db`update public.integrations_whatsapp set uatis_webhook_id = gen_random_uuid(), uatis_webhook_mode = 'pull'
                 where restaurant_id = ${a.restaurantId}`,
      );
      expect(code).toBe("23514");
    });
  });

  test("mt.enqueue_invoice_polls enqueues invoices in flight for over a minute", async () => {
    // set_updated_at would overwrite a backdated updated_at, so it is paused for this one update.
    await db.begin(async (tx) => {
      await tx`alter table public.order_invoices disable trigger order_invoices_set_updated_at`;
      await tx`update public.order_invoices set status = 'processing', updated_at = now() - interval '2 minutes' where id = ${a.orderInvoiceId}`;
      await tx`alter table public.order_invoices enable trigger order_invoices_set_updated_at`;
    });
    const [first] = await db<{ n: number }[]>`select mt.enqueue_invoice_polls() as n`;
    const [second] = await db<{ n: number }[]>`select mt.enqueue_invoice_polls() as n`;
    expect([first?.n, second?.n]).toEqual([1, 0]);
    const rows = await db<{ message: Record<string, unknown> }[]>`select message from pgmq.q_mt_invoice_jobs`;
    expect(rows[0]?.message).toEqual({
      v: 1,
      restaurantId: a.restaurantId,
      orderInvoiceId: a.orderInvoiceId,
      op: "poll",
    });
  });

  test("mt.requeue_due_deliveries re-enqueues due deliveries only", async () => {
    await db`update public.webhook_deliveries set status = 'failed', next_attempt_at = now() - interval '1 minute' where id = ${a.webhookDeliveryId}`;
    await db`update public.webhook_deliveries set status = 'failed', next_attempt_at = now() + interval '1 hour' where id = ${b.webhookDeliveryId}`;
    const [row] = await db<{ n: number }[]>`select mt.requeue_due_deliveries() as n`;
    expect(row?.n).toBe(1);
    const rows = await db<{ message: Record<string, unknown> }[]>`select message from pgmq.q_mt_webhook_deliveries`;
    expect(rows[0]?.message).toEqual({ v: 1, restaurantId: a.restaurantId, deliveryId: a.webhookDeliveryId });
  });

  test("mt.reap_stuck_messages fails outbound messages pending for 10 minutes, without resending", async () => {
    const [stuck] = await db<{ id: string }[]>`
      insert into public.messages (restaurant_id, conversation_id, direction, body, status, created_at)
      values (${a.restaurantId}, ${a.conversationId}, 'out', 'Olá', 'pending', now() - interval '11 minutes')
      returning id`;
    const [fresh] = await db<{ id: string }[]>`
      insert into public.messages (restaurant_id, conversation_id, direction, body, status)
      values (${a.restaurantId}, ${a.conversationId}, 'out', 'Olá', 'pending') returning id`;
    const [row] = await db<{ n: number }[]>`select mt.reap_stuck_messages() as n`;
    expect(row?.n).toBe(1);
    const statuses = await db<{ id: string; status: string; error_code: string | null }[]>`
      select id, status, error_code from public.messages where id in (${stuck?.id ?? ""}, ${fresh?.id ?? ""})`;
    expect(statuses.find((s) => s.id === stuck?.id)).toMatchObject({ status: "failed", error_code: "stuck" });
    expect(statuses.find((s) => s.id === fresh?.id)).toMatchObject({ status: "pending" });
    const metrics = await asService(db, a.systemCtx, (tx) => queueMetrics(tx, QUEUES.outboundMessages));
    expect(metrics.queueLength).toBe(0);
  });

  test("the trim functions delete only rows past their retention window", async () => {
    await db`insert into public.job_attempts (restaurant_id, queue, subject_type, attempt_no, outcome, created_at)
             values (${a.restaurantId}, 'mt_sync', 'sync', 1, 'ok', now() - interval '31 days')`;
    await db`insert into public.idempotency_records (restaurant_id, idempotency_key, request_hash, response_status, response_body, created_at)
             values (${a.restaurantId}, 'old-key', 'h', 201, '{}'::jsonb, now() - interval '31 days')`;
    await db`insert into public.audit_logs (restaurant_id, actor_type, action, entity_type, created_at)
             values (${a.restaurantId}, 'system', 'old.entry', 'x', now() - interval '366 days')`;
    await db`insert into public.rate_counters (subject_id, class, window_start, count)
             values (${a.apiKeyId}, 'read', now() - interval '2 hours', 3), (${a.apiKeyId}, 'read', date_trunc('minute', now()), 1)`;
    const [counts] = await db<Record<string, number>[]>`
      select mt.trim_job_attempts() as attempts, mt.trim_idempotency() as idempotency,
             mt.trim_audit_logs() as audit, mt.trim_rate_counters() as rate,
             mt.trim_webhook_deliveries() as deliveries, mt.trim_queue_archives() as archives`;
    expect(counts).toEqual({ attempts: 1, idempotency: 1, audit: 1, rate: 1, deliveries: 0, archives: 0 });
  });

  test("app_service cannot call the scheduled functions", async () => {
    const code = await errorCode(() => withoutContext(db, (tx) => tx`select mt.enqueue_invoice_polls()`));
    expect(code).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

// covers ADR-045 (mt.claim_job: one run per message between kicks and drains)
describe("claimJob", () => {
  const svc = <T>(fn: (tx: Parameters<Parameters<typeof withoutContext>[1]>[0]) => Promise<T>) =>
    withoutContext(db, fn, "app_service");
  const outbound = () => ({ v: 1, restaurantId: a.restaurantId, messageId: a.messageId });

  test("claims a visible message once and hides it from pgmq.read", async () => {
    const msgId = await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound()));
    const first = await svc((tx) => claimJob(tx, QUEUES.outboundMessages, msgId, 60));
    expect(first).toMatchObject({ msgId, readCount: 1, message: outbound() });
    expect(await svc((tx) => claimJob(tx, QUEUES.outboundMessages, msgId, 60))).toBeNull();
    expect(await svc((tx) => readJobs(tx, QUEUES.outboundMessages, 60, 10))).toEqual([]);
  });

  test("does not claim a message a read holds, a delayed message, or an archived one", async () => {
    const held = await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound()));
    await svc((tx) => readJobs(tx, QUEUES.outboundMessages, 60, 1));
    expect(await svc((tx) => claimJob(tx, QUEUES.outboundMessages, held, 60))).toBeNull();

    const delayed = await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound(), 30));
    expect(await svc((tx) => claimJob(tx, QUEUES.outboundMessages, delayed, 60))).toBeNull();

    const gone = await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound()));
    await svc((tx) => archiveJob(tx, QUEUES.outboundMessages, gone));
    expect(await svc((tx) => claimJob(tx, QUEUES.outboundMessages, gone, 60))).toBeNull();
  });

  test("two concurrent claims: exactly one wins", async () => {
    const msgId = await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound()));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => svc((tx) => claimJob(tx, QUEUES.outboundMessages, msgId, 60))),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  test("refuses an unknown queue and a non-positive timeout", async () => {
    expect(await errorCode(() => svc((tx) => tx`select * from mt.claim_job('public_x', 1, 60)`))).toBe("22023");
    expect(await errorCode(() => svc((tx) => tx`select * from mt.claim_job('mt_nope', 1, 60)`))).toBe("22023");
    expect(await errorCode(() => svc((tx) => tx`select * from mt.claim_job('mt_sync', 1, 0)`))).toBe("22023");
  });
});

// covers ADR-045 "Kicks"
describe("collectKicks", () => {
  const outbound = () => ({ v: 1, restaurantId: a.restaurantId, messageId: a.messageId });

  test("lists the jobs sendJob enqueued in the scope, in order, with their delay", async () => {
    const { result, kicks } = await collectKicks(() =>
      asService(db, a.attendantCtx, async (tx) => {
        const first = await sendJob(tx, QUEUES.outboundMessages, outbound());
        const second = await sendJob(tx, QUEUES.outboundMessages, outbound(), 3);
        return [first, second];
      }),
    );
    expect(kicks).toEqual([
      { queue: QUEUES.outboundMessages, msgId: result[0] ?? -1, delaySeconds: 0 },
      { queue: QUEUES.outboundMessages, msgId: result[1] ?? -1, delaySeconds: 3 },
    ]);
  });

  test("outside a scope nothing is collected, and an inner scope keeps its own kicks", async () => {
    await asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound()));
    const outer = await collectKicks(async () => {
      const inner = await collectKicks(() =>
        asService(db, a.attendantCtx, (tx) => sendJob(tx, QUEUES.outboundMessages, outbound())),
      );
      expect(inner.kicks).toHaveLength(1);
      return null;
    });
    expect(outer.kicks).toEqual([]);
  });

  test("a rolled-back transaction rejects, so the caller never sees its kicks", async () => {
    const run = collectKicks(() =>
      asService(db, a.attendantCtx, async (tx) => {
        await sendJob(tx, QUEUES.outboundMessages, outbound());
        throw new Error("rollback");
      }),
    );
    await expect(run).rejects.toThrow("rollback");
  });
});
