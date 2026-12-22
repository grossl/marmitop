// Contract suite for WhatsAppGateway (FR-100). The same cases run against FakeGateway and
// against UatisGateway (with a stub server in packages/http).

import { describe, expect, test } from "bun:test";
import { ADDRESS_FORM } from "../ai/address-form";
import { buttonSet } from "../ai/buttons";
import { GatewayError } from "../ports/gateway-error";
import type { WhatsAppGateway } from "../ports/whatsapp-gateway";

export interface WhatsAppGatewayHarness {
  readonly gateway: WhatsAppGateway;
  /** Puts an inbound message in the backend, when the harness can. */
  readonly injectInbound?: (from: string, body: string) => Promise<void>;
  readonly cleanup?: () => Promise<void>;
}

export function whatsappGatewayContract(name: string, create: () => Promise<WhatsAppGatewayHarness>): void {
  describe(`WhatsAppGateway contract: ${name}`, () => {
    const withHarness = async (run: (h: WhatsAppGatewayHarness) => Promise<void>) => {
      const h = await create();
      try {
        await run(h);
      } finally {
        await h.cleanup?.();
      }
    };

    test("sendText returns an external id and a status of pending or sent", async () => {
      await withHarness(async ({ gateway }) => {
        const r = await gateway.sendText({ to: "+5511999990000", fromAddress: "pn-1", body: "Olá!" });
        expect(r.externalId.length).toBeGreaterThan(0);
        expect(["pending", "sent"]).toContain(r.status);
      });
    });

    test("sendTemplate returns an external id", async () => {
      await withHarness(async ({ gateway }) => {
        const r = await gateway.sendTemplate({
          to: "+5511999990000",
          fromAddress: "pn-1",
          templateName: "pedido_recebido",
          language: "pt_BR",
        });
        expect(r.externalId.length).toBeGreaterThan(0);
      });
    });

    test("sendInteractive returns an external id", async () => {
      await withHarness(async ({ gateway }) => {
        const r = await gateway.sendInteractive({
          to: "+5511999990000",
          fromAddress: "pn-1",
          body: "Retirada ou Entrega?",
          buttons: buttonSet("fulfillment"),
        });
        expect(r.externalId.length).toBeGreaterThan(0);
      });
    });

    test("ensureForm creates the form once, and the form can be sent (FR-277)", async () => {
      await withHarness(async ({ gateway }) => {
        const formId = await gateway.ensureForm(ADDRESS_FORM);
        expect(await gateway.ensureForm(ADDRESS_FORM)).toBe(formId);
        const r = await gateway.sendInteractive({
          to: "+5511999990000",
          fromAddress: "pn-1",
          body: "Qual é o endereço?",
          buttons: buttonSet("address"),
          formId,
        });
        expect(r.externalId.length).toBeGreaterThan(0);
      });
    });

    test("a sent message shows up in listMessages with direction out", async () => {
      await withHarness(async ({ gateway }) => {
        const sent = await gateway.sendText({ to: "+5511999990000", fromAddress: "pn-1", body: "ping" });
        const page = await gateway.listMessages({ direction: "out" });
        const found = page.items.find((m) => m.externalId === sent.externalId);
        expect(found?.direction).toBe("out");
      });
    });

    test("listMessages returns the internal message shape and a cursor or null", async () => {
      await withHarness(async ({ gateway }) => {
        await gateway.sendText({ to: "+5511999990000", fromAddress: "pn-1", body: "shape" });
        const page = await gateway.listMessages();
        expect(page.nextCursor === null || typeof page.nextCursor === "string").toBe(true);
        for (const m of page.items) {
          expect(typeof m.externalId).toBe("string");
          expect(["in", "out"]).toContain(m.direction);
          expect(typeof m.body).toBe("string");
          expect(m.createdAt).toBeInstanceOf(Date);
        }
      });
    });

    test("listMessages with a from date in the future returns nothing", async () => {
      await withHarness(async ({ gateway }) => {
        await gateway.sendText({ to: "+5511999990000", fromAddress: "pn-1", body: "old" });
        const page = await gateway.listMessages({ from: new Date(Date.now() + 86_400_000) });
        expect(page.items.length).toBe(0);
        expect(page.nextCursor).toBeNull();
      });
    });

    test("inbound messages come back with direction in and status delivered", async () => {
      await withHarness(async ({ gateway, injectInbound }) => {
        if (!injectInbound) return;
        await injectInbound("+5511988887777", "Oi, tudo bem?");
        const page = await gateway.listMessages({ direction: "in" });
        const m = page.items.find((x) => x.body === "Oi, tudo bem?");
        expect(m?.direction).toBe("in");
        expect(m?.status).toBe("delivered");
        expect(m?.contactAddress).toBe("+5511988887777");
      });
    });

    test("paging with a limit walks every message once", async () => {
      await withHarness(async ({ gateway }) => {
        for (let i = 0; i < 5; i++) {
          await gateway.sendText({ to: "+5511999990000", fromAddress: "pn-1", body: `m${i}` });
        }
        const seen = new Set<string>();
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page: Awaited<ReturnType<WhatsAppGateway["listMessages"]>> = await gateway.listMessages({
            limit: 2,
            cursor,
          });
          for (const m of page.items) seen.add(m.externalId);
          cursor = page.nextCursor;
          pages++;
        } while (cursor && pages < 20);
        expect(seen.size).toBeGreaterThanOrEqual(5);
      });
    });

    test("testConnection answers ok or an error text", async () => {
      await withHarness(async ({ gateway }) => {
        const r = await gateway.testConnection();
        expect(typeof r.ok).toBe("boolean");
        if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
      });
    });

    // ADR-021, FR-170, FR-173, FR-178: webhook management.
    test("getOrganization returns the API key's organization id", async () => {
      await withHarness(async ({ gateway }) => {
        const org = await gateway.getOrganization();
        expect(org.id.length).toBeGreaterThan(0);
      });
    });

    test("createWebhook returns an id and a signing secret once", async () => {
      await withHarness(async ({ gateway }) => {
        const hook = await gateway.createWebhook({
          mode: "push",
          url: "https://mt.example.com/v1/webhooks/uatis/r1",
          events: ["message.created", "message.updated"],
          description: "Marmitop",
        });
        expect(hook.id.length).toBeGreaterThan(0);
        expect(hook.mode).toBe("push");
        expect(hook.secret?.length ?? 0).toBeGreaterThan(0);
        expect(hook.url).toBe("https://mt.example.com/v1/webhooks/uatis/r1");
        expect([...hook.events].sort()).toEqual(["message.created", "message.updated"]);
        expect(hook.status).toBe("active");
      });
    });

    test("deleteWebhook removes a webhook and answers false for an unknown one", async () => {
      await withHarness(async ({ gateway }) => {
        const hook = await gateway.createWebhook({
          mode: "push",
          url: "https://mt.example.com/v1/webhooks/uatis/r1",
          events: ["message.created"],
          description: null,
        });
        expect(await gateway.deleteWebhook(hook.id)).toEqual({ deleted: true });
        expect(await gateway.deleteWebhook(hook.id)).toEqual({ deleted: false });
      });
    });

    test("listWebhookDeliveries returns attempts for a known webhook", async () => {
      await withHarness(async ({ gateway }) => {
        const hook = await gateway.createWebhook({
          mode: "push",
          url: "https://mt.example.com/v1/webhooks/uatis/r1",
          events: ["message.created"],
          description: null,
        });
        const attempts = await gateway.listWebhookDeliveries(hook.id, { limit: 5 });
        expect(Array.isArray(attempts)).toBe(true);
        expect(attempts.length).toBeLessThanOrEqual(5);
        for (const a of attempts) {
          expect(typeof a.id).toBe("string");
          expect(typeof a.eventType).toBe("string");
          expect(["pending", "delivered", "failed", "exhausted"]).toContain(a.status);
          expect(a.createdAt).toBeInstanceOf(Date);
        }
      });
    });

    test("listWebhookDeliveries for an unknown webhook throws a 404 GatewayError", async () => {
      await withHarness(async ({ gateway }) => {
        const error = await gateway
          .listWebhookDeliveries("00000000-0000-4000-8000-000000000000", { limit: 5 })
          .then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(GatewayError);
        expect((error as GatewayError).failure).toMatchObject({ kind: "http", status: 404 });
      });
    });

    test("listApprovedTemplates returns name and language", async () => {
      await withHarness(async ({ gateway }) => {
        const t = await gateway.listApprovedTemplates();
        for (const x of t) {
          expect(typeof x.name).toBe("string");
          expect(typeof x.language).toBe("string");
        }
      });
    });
  });
}
