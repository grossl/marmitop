// "digitando…" while the model works (FR-271). It also marks the customer's message as read.
// It never throws and never takes longer than its timeout, so it cannot fail or hold a turn.

import { GatewayError } from "@mt/core";
import { withRestaurantContext } from "@mt/db";
import type { AiTurnJob } from "@mt/schemas";

import { toDbContext } from "../../context";
import type { ServiceDeps } from "../../deps";
import { loadWhatsAppConnection, systemCtx } from "../whatsapp/connection";

export const TYPING_TIMEOUT_MS = 3_000;

/** An event name and an error code. Never customer text. */
export type TurnWarning = (event: string, errorCode: string) => void;

async function send(deps: ServiceDeps, job: AiTurnJob): Promise<void> {
  const target = await withRestaurantContext(
    deps.db,
    toDbContext(systemCtx(job.restaurantId)),
    async (tx) => {
      const [m] = await tx<{ external_id: string | null }[]>`
        select external_id from public.messages
        where id = ${job.triggerMessageId} and restaurant_id = ${job.restaurantId} and direction = 'in'`;
      if (!m?.external_id) return null;
      const conn = await loadWhatsAppConnection(tx, deps, job.restaurantId);
      return conn === null || conn.status === "disconnected" ? null : { conn, externalId: m.external_id };
    },
    deps.contextOptions,
  );
  if (target === null) return;
  const { conn, externalId } = target;
  await deps.gateways.whatsapp({ baseUrl: conn.baseUrl, apiKey: conn.apiKey }).showTyping(externalId);
}

export async function showTypingForTrigger(
  deps: ServiceDeps,
  job: AiTurnJob,
  onWarning?: TurnWarning,
  timeoutMs: number = TYPING_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(GatewayError.timeout()), timeoutMs);
    });
    await Promise.race([send(deps, job), timeout]);
  } catch (error) {
    onWarning?.("ai.typing_failed", error instanceof GatewayError ? error.failure.kind : "internal_error");
  } finally {
    clearTimeout(timer);
  }
}
