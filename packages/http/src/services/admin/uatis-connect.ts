// packages/http/src/services/admin/uatis-connect.ts
//
// "Conectar com Uatis" (ADR-046; FR-260..FR-263; 06.api-spec.md Appendix A).
//
//   uatisConnectAvailability  whether Settings offers the button (four UATIS_* variables, FR-172 URL)
//   startUatisConnect         the Uatis consent URL for this restaurant
//   completeUatisConnect      trade the code, save the connection, revoke on a failed save, then
//                             clean up the previous connection (best effort)
//
// Secret rules (ADR-012, NFR-011): the key and the webhook secret are sealed at once and never
// returned, logged, or audited; the audit row carries the key's last four characters only. The
// previous key is opened only to revoke it, in server memory.

import { AppError, checkPublicBaseUrl, GatewayError, uatisWebhookTargetUrl } from "@mt/core";
import type { Tx } from "@mt/db";
import { z } from "zod";

import type { UatisConnectToken } from "../../adapters/uatis-connect";
import { requireRole } from "../../auth/roles";
import type { ServiceContext } from "../../context";
import type { ServiceDeps } from "../../deps";
import { defineService } from "../../service";
import { deleteSecret, openSecret, storeSecret, writeAudit } from "./internal";

export type UatisConnectAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: "not_configured" | "public_url" };

/** FR-260: the button needs the four variables and a webhook target that passes FR-172. */
export function uatisConnectAvailability(deps: ServiceDeps): UatisConnectAvailability {
  if (!deps.uatisConnect) return { available: false, reason: "not_configured" };
  const publicUrl = checkPublicBaseUrl(deps.publicUrl, { allowPrivateHosts: deps.allowPrivateHosts });
  if (!publicUrl.ok) return { available: false, reason: "public_url" };
  return { available: true };
}

export type StartUatisConnectResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: "not_configured" | "public_url" };

/** FR-260. Pure apart from the role check: the caller keeps `state` in its cookie. */
export function startUatisConnect(
  deps: ServiceDeps,
  ctx: ServiceContext,
  input: { readonly redirectUri: string; readonly state: string },
): StartUatisConnectResult {
  requireRole(ctx, "admin");
  const client = deps.uatisConnect;
  if (!client) return { ok: false, reason: "not_configured" };
  const publicUrl = checkPublicBaseUrl(deps.publicUrl, { allowPrivateHosts: deps.allowPrivateHosts });
  if (!publicUrl.ok) return { ok: false, reason: "public_url" };
  return {
    ok: true,
    url: client.authorizeUrl({
      redirectUri: input.redirectUri,
      state: input.state,
      webhookUrl: uatisWebhookTargetUrl(publicUrl.url, ctx.restaurantId),
    }),
  };
}

/** What the save replaced. Its plaintext key lives only in server memory, to revoke it. */
interface PreviousConnection {
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly connectKeyId: string | null;
  readonly webhookId: string | null;
}

interface ExistingRow {
  base_url: string;
  api_key_secret_id: string;
  webhook_secret_id: string | null;
  uatis_webhook_id: string | null;
  uatis_connect_key_id: string | null;
}

async function readPreviousKey(tx: Tx, deps: ServiceDeps, ctx: ServiceContext, id: string): Promise<string | null> {
  try {
    return await openSecret(tx, deps, ctx, id, "uatis_api_key");
  } catch {
    // An unreadable old key cannot be revoked; the new connection still saves.
    return null;
  }
}

const saveUatisConnectionInput = z.object({
  baseUrl: z.string().min(1),
  organizationId: z.uuid(),
  organizationAddress: z.string().min(1).max(200),
  apiKey: z.string().min(1),
  apiKeyId: z.uuid(),
  webhookId: z.uuid(),
  webhookSecret: z.string().min(1),
});

/** FR-261: one transaction. Exported for tests; the callback goes through `completeUatisConnect`. */
export const saveUatisConnection = defineService({
  name: "settings.saveUatisConnection",
  minRole: "admin",
  input: saveUatisConnectionInput,
  run: async ({ tx, deps, ctx, input }): Promise<{ previous: PreviousConnection | null }> => {
    const [existing] = await tx<ExistingRow[]>`
      select base_url, api_key_secret_id, webhook_secret_id, uatis_webhook_id, uatis_connect_key_id
      from public.integrations_whatsapp where restaurant_id = ${ctx.restaurantId} for update
    `;
    const previous: PreviousConnection | null = existing
      ? {
          baseUrl: existing.base_url,
          apiKey: await readPreviousKey(tx, deps, ctx, existing.api_key_secret_id),
          connectKeyId: existing.uatis_connect_key_id,
          webhookId: existing.uatis_webhook_id,
        }
      : null;

    const key = await storeSecret(tx, deps, ctx, "uatis_api_key", input.apiKey);
    const hook = await storeSecret(tx, deps, ctx, "uatis_webhook_secret", input.webhookSecret);
    await tx`
      insert into public.integrations_whatsapp
        (restaurant_id, base_url, api_key_secret_id, webhook_secret_id, phone_number_id, status, last_error,
         uatis_webhook_id, uatis_webhook_mode, uatis_organization_id, uatis_connect_key_id)
      values (${ctx.restaurantId}, ${input.baseUrl}, ${key.id}, ${hook.id}, ${input.organizationAddress},
              'connected', null, ${input.webhookId}, 'push', ${input.organizationId}, ${input.apiKeyId})
      on conflict (restaurant_id) do update set
        base_url = excluded.base_url,
        api_key_secret_id = excluded.api_key_secret_id,
        webhook_secret_id = excluded.webhook_secret_id,
        phone_number_id = excluded.phone_number_id,
        status = 'connected',
        last_error = null,
        uatis_webhook_id = excluded.uatis_webhook_id,
        uatis_webhook_mode = excluded.uatis_webhook_mode,
        uatis_organization_id = excluded.uatis_organization_id,
        uatis_connect_key_id = excluded.uatis_connect_key_id
    `;
    if (existing) {
      await deleteSecret(tx, ctx, existing.api_key_secret_id, "uatis_api_key");
      if (existing.webhook_secret_id) await deleteSecret(tx, ctx, existing.webhook_secret_id, "uatis_webhook_secret");
    }
    await writeAudit(tx, ctx, {
      action: "integration.whatsapp.uatis_connect",
      entityType: "integrations_whatsapp",
      entityId: null,
      context: { api_key_id: input.apiKeyId, webhook_id: input.webhookId, last4: key.last4 },
    });
    return { previous };
  },
});

export type CompleteUatisConnectResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_configured" | "exchange_failed" | "save_failed" };

/**
 * FR-261, FR-262. The callback calls it after the `state` check. The code trade runs outside any
 * transaction (an HTTP call of up to 10 s); the save is one transaction; the clean-up runs after
 * the save commits and never fails the connection.
 */
export async function completeUatisConnect(
  deps: ServiceDeps,
  ctx: ServiceContext,
  input: { readonly code: string },
): Promise<CompleteUatisConnectResult> {
  requireRole(ctx, "admin");
  const client = deps.uatisConnect;
  if (!client) return { ok: false, reason: "not_configured" };

  let token: UatisConnectToken;
  try {
    token = await client.exchangeCode(input.code);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    return { ok: false, reason: "exchange_failed" };
  }

  let previous: PreviousConnection | null;
  try {
    ({ previous } = await saveUatisConnection(deps, ctx, { baseUrl: client.apiUrl, ...token }));
  } catch (e) {
    // FR-261: no unused key and webhook stay in Uatis.
    await deps.gateways
      .whatsapp({ baseUrl: client.apiUrl, apiKey: token.apiKey })
      .disconnectConnect()
      .catch(() => undefined);
    if (e instanceof AppError && e.code === "forbidden") throw e;
    return { ok: false, reason: "save_failed" };
  }

  if (previous?.apiKey && previous.apiKey !== token.apiKey) {
    await cleanUpPrevious(deps, previous.apiKey, previous);
  }
  return { ok: true };
}

/** FR-262: best effort. A Connect key is revoked; a manual key loses only its webhook. */
async function cleanUpPrevious(deps: ServiceDeps, apiKey: string, previous: PreviousConnection): Promise<void> {
  const gateway = deps.gateways.whatsapp({ baseUrl: previous.baseUrl, apiKey });
  try {
    if (previous.connectKeyId !== null) await gateway.disconnectConnect();
    else if (previous.webhookId !== null) await gateway.deleteWebhook(previous.webhookId);
  } catch {
    // The new connection is saved. A stale key or webhook in Uatis is the admin's to remove there.
  }
}
