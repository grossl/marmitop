// covers ADR-045 phase 4: invoices, outbound webhooks, and "Atualizar" run with no worker process.
// Jobs run only through the api's runtime: a kick after the enqueuing transaction commits, or a
// drain (the pg_cron backstop). No poll loop. pg_cron itself is absent from the test database, so
// the scheduled enqueue functions are called directly.
// Needs the local stack (`bun run dev:stack`) or TEST_DATABASE_URL.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FakeGateway, FakeInvoiceGateway, FixedClock, verifyMarmitopSignature } from "@mt/core";
import { collectKicks, type Db, QUEUES, type QueueName } from "@mt/db";
import { createTestDb, type RestaurantFixture, seedRestaurant, truncateQueues } from "@mt/db/test-harness";
import {
  cancelInvoice,
  connectWhatsApp,
  createOrder,
  type GatewayFactory,
  issueInvoice,
  refreshWhatsApp,
  rotateWebhookSecret,
  type ServiceDeps,
  saveFiscalConfig,
  saveWebhookEndpoint,
  testFiscalConnection,
} from "@mt/http";
import { createTestServiceDeps, userCtx } from "@mt/http/testing";

import { TrackedDeferrer } from "./framework/defer";
import { PgmqQueueClient } from "./framework/pgmq-client";
import { buildRegistry } from "./registry";
import { createJobRuntime, type JobRuntime } from "./runtime";

const NOW = new Date("2026-10-13T15:00:00Z");
const quiet = { info() {}, warn() {}, error() {} };

let db: Db;
let deps: ServiceDeps;
let whatsapp: FakeGateway;
let invoices: FakeInvoiceGateway;
let a: RestaurantFixture;
let hookSecret: string;
let server: ReturnType<typeof Bun.serve>;
let answer = 200;
const received: { headers: Headers; body: string }[] = [];
let defer: TrackedDeferrer;
let runtime: JobRuntime;

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      received.push({ headers: req.headers, body: await req.text() });
      return new Response(null, { status: answer });
    },
  });
  db = await createTestDb();
  whatsapp = new FakeGateway({ clock: new FixedClock(NOW) });
  invoices = new FakeInvoiceGateway();
  const gateways: GatewayFactory = { whatsapp: () => whatsapp, invoices: () => invoices };
  deps = createTestServiceDeps(db, { clock: new FixedClock(NOW), gateways });
  a = await seedRestaurant(db, "no-worker-p4");
  const admin = userCtx(a.restaurantId, a.adminId, "admin");
  await saveWebhookEndpoint(deps, admin, {
    url: `http://127.0.0.1:${server.port}/hook`,
    events: ["order.created"],
    enabled: true,
  });
  hookSecret = (await rotateWebhookSecret(deps, admin, undefined)).secret;
  await connectWhatsApp(deps, admin, {
    baseUrl: "http://127.0.0.1:4010",
    apiKey: "obk_test_p4",
    webhookSecret: "whsec_p4",
    phoneNumberId: "pn-p4",
  });
  await saveFiscalConfig(deps, admin, {
    baseUrl: "http://127.0.0.1:4020",
    apiKey: "nfk_test_p4",
    webhookSecret: "whsec_nf_p4",
    environment: "homologacao",
    nfceSerie: 1,
    nfeSerie: 1,
    defaults: { ncm: "21069090", cfop: "5101", csosn: "102", pisCst: "49", cofinsCst: "49" },
    deliveryFeeMode: "item",
  });
  await testFiscalConnection(deps, admin, undefined);
  await db`update public.order_invoices set status = 'failed' where id = ${a.orderInvoiceId}`;
  for (const status of ["confirmado", "pronto"]) {
    await db`update public.orders set status = ${status} where id = ${a.orderId}`;
  }
});

beforeEach(async () => {
  await truncateQueues(db);
  await db`delete from public.webhook_deliveries where restaurant_id = ${a.restaurantId}`;
  received.length = 0;
  answer = 200;
  defer = new TrackedDeferrer(quiet);
  runtime = createJobRuntime({
    client: new PgmqQueueClient(db, deps.contextOptions),
    // No model: AI turns are not part of this phase.
    registry: buildRegistry(deps, quiet, null),
    defer,
    log: quiet,
  });
});

afterAll(async () => {
  server.stop(true);
  await db.end();
});

/** What a request does: run the service, then kick what it enqueued and wait for the kicks. */
async function kicked<T>(fn: () => Promise<T>): Promise<T> {
  const { result, kicks } = await collectKicks(fn);
  runtime.schedule(kicks);
  await defer.idle();
  return result;
}

/** Fast-forwards this restaurant's delayed jobs (retries, polls), as time would. */
async function makeDue(queue: QueueName): Promise<number> {
  const rows = await db.unsafe(
    `update pgmq.q_${queue} set vt = clock_timestamp() where message->>'restaurantId' = $1 returning msg_id`,
    [a.restaurantId],
  );
  return rows.length;
}

async function drain() {
  const result = await runtime.drain({ deadlineMs: 10_000 });
  await defer.idle();
  return result;
}

async function invoice(id: string) {
  const [r] = await db<{ status: string; external_id: string | null }[]>`
    select status, external_id from public.order_invoices where id = ${id}`;
  return r;
}

async function newInvoice(): Promise<string> {
  await db`update public.order_invoices set status = 'failed' where order_id = ${a.orderId} and status <> 'failed'`;
  const r = await issueInvoice(deps, userCtx(a.restaurantId, a.attendantId, "attendant"), {
    orderId: a.orderId,
    fill: { cpfCnpj: "52998224725", cep: "05415000", numero: "342" },
  });
  if (r.outcome !== "queued") throw new Error(`expected queued, got ${JSON.stringify(r)}`);
  return r.invoice.id;
}

const newOrder = () =>
  createOrder(deps, userCtx(a.restaurantId, a.attendantId, "attendant"), {
    customerId: a.customerId,
    items: [{ menuItemId: a.menuItemId, sizeId: a.menuItemSizeId, qty: 1 }],
    fulfillment: "pickup",
    paymentMethod: "pix",
    source: "counter",
  });

describe("invoices without the worker", () => {
  test("issue runs on the kick; the 30 s poll and the cancel run through kicks and drains", async () => {
    const id = await kicked(newInvoice);
    const ext = (await invoice(id))?.external_id;
    expect(ext).not.toBeNull();
    // The first poll waits 30 s, longer than a kick waits: it is the drain's.
    expect(await makeDue(QUEUES.invoiceJobs)).toBe(1);
    invoices.authorize(ext as string);
    expect((await drain()).processed).toBe(1);
    expect((await invoice(id))?.status).toBe("authorized");

    await kicked(() =>
      cancelInvoice(deps, userCtx(a.restaurantId, a.adminId, "admin"), {
        orderInvoiceId: id,
        justificativa: "Pedido lançado em duplicidade",
      }),
    );
    await makeDue(QUEUES.invoiceJobs);
    await drain();
    expect((await invoice(id))?.status).toBe("cancelled");
  });

  test("a lost kick: the drain issues the invoice", async () => {
    const id = await newInvoice();
    expect((await invoice(id))?.external_id).toBeNull();
    await drain();
    expect((await invoice(id))?.external_id).not.toBeNull();
  });

  test("the pg_cron poll enqueuer feeds the drain", async () => {
    const id = await kicked(newInvoice);
    await truncateQueues(db);
    // Age the row past the enqueuer's 1-minute rule. The set_updated_at trigger would stamp now().
    await db.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.order_invoices set updated_at = now() - interval '2 minutes' where id = ${id}`;
    });
    await db`select mt.enqueue_invoice_polls()`;
    const [mine] = await db<{ n: number }[]>`
      select count(*)::int as n from pgmq.q_mt_invoice_jobs
      where message ->> 'orderInvoiceId' = ${id} and message ->> 'op' = 'poll'`;
    expect(mine?.n).toBe(1);
    invoices.authorize((await invoice(id))?.external_id as string);
    await drain();
    expect((await invoice(id))?.status).toBe("authorized");
  });
});

describe("outbound webhooks without the worker", () => {
  test("order.created is delivered and signed by the kick", async () => {
    const order = await kicked(newOrder);
    expect(received).toHaveLength(1);
    const got = received[0];
    expect(JSON.parse(got?.body ?? "{}")).toMatchObject({ type: "order.created", data: { order: { id: order.id } } });
    expect(
      verifyMarmitopSignature({
        headers: got?.headers ?? new Headers(),
        rawBody: got?.body ?? "",
        secret: hookSecret,
        now: NOW,
      }).ok,
    ).toBe(true);
    const [row] = await db<{ status: string; attempts: number }[]>`
      select status, attempts from public.webhook_deliveries where restaurant_id = ${a.restaurantId}`;
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
  });

  test("a 500 retries through the drain after the 1-minute backoff", async () => {
    answer = 500;
    await kicked(newOrder);
    const [failed] = await db<{ status: string }[]>`
      select status from public.webhook_deliveries where restaurant_id = ${a.restaurantId}`;
    expect(failed?.status).toBe("failed");
    answer = 200;
    expect(await makeDue(QUEUES.webhookDeliveries)).toBe(1);
    await drain();
    const [row] = await db<{ status: string; attempts: number }[]>`
      select status, attempts from public.webhook_deliveries where restaurant_id = ${a.restaurantId}`;
    expect(row).toMatchObject({ status: "delivered", attempts: 2 });
    expect(received).toHaveLength(2);
  });

  test("the pg_cron sweep re-enqueues a delivery whose job was lost; the drain delivers it", async () => {
    await newOrder();
    await truncateQueues(db);
    const [n] = await db<{ n: number }[]>`select mt.requeue_due_deliveries() as n`;
    expect(n?.n).toBeGreaterThanOrEqual(1);
    await drain();
    const [row] = await db<{ status: string }[]>`
      select status from public.webhook_deliveries where restaurant_id = ${a.restaurantId}`;
    expect(row?.status).toBe("delivered");
  });
});

describe('"Atualizar" without the worker', () => {
  test("the refresh job runs on the kick and stores the new inbound message", async () => {
    whatsapp.simulateInbound({ from: "5511988887777", body: "Chegou pelo Atualizar", at: NOW });
    const result = await kicked(() =>
      refreshWhatsApp(deps, userCtx(a.restaurantId, a.attendantId, "attendant"), undefined),
    );
    expect(result).toEqual({ result: "enqueued" });
    const rows = await db`
      select id from public.messages where restaurant_id = ${a.restaurantId} and body = 'Chegou pelo Atualizar'`;
    expect(rows).toHaveLength(1);
    const [left] = await db<{ n: number }[]>`
      select count(*)::int as n from pgmq.q_mt_sync where message->>'restaurantId' = ${a.restaurantId}`;
    expect(left?.n).toBe(0);
  });
});
