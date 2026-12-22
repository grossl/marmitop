// packages/http/src/services/printing/pairing.ts
//
// Pairing the print app (FR-255, FR-256, ADR-051). The admin approves in the
// dashboard; the browser carries a one-time code to the app on the same computer;
// the app trades the code and its PKCE verifier for a key with scope `print`.
// Only hashes are stored. The code and the key never reach a log.

import { createHash } from "node:crypto";
import { AppError, generateApiKey, hashApiKey, randomBase62 } from "@mt/core";
import { withoutContext } from "@mt/db";
import { approvePrintPairingSchema, pairPrintAgentBodySchema, parseOrThrow } from "@mt/schemas";
import type { z } from "zod";

import type { ServiceDeps } from "../../deps";
import { defineService } from "../../service";
import { writeAudit } from "../admin/internal";

const CODE_LENGTH = 43;

export const approvePrintPairing = defineService({
  name: "printing.approvePairing",
  minRole: "admin",
  input: approvePrintPairingSchema,
  run: async ({ tx, ctx, input }): Promise<{ redirectUrl: string }> => {
    const code = randomBase62(CODE_LENGTH);
    const createdBy = ctx.actorType === "user" ? ctx.userId : null;
    await tx`
      delete from public.print_pairings
      where restaurant_id = ${ctx.restaurantId} and expires_at < now() - interval '1 day'
    `;
    const [row] = await tx<{ id: string }[]>`
      insert into public.print_pairings (restaurant_id, code_hash, code_challenge, device_name, created_by)
      values (${ctx.restaurantId}, ${hashApiKey(code)}, ${input.challenge}, ${input.device}, ${createdBy})
      returning id
    `;
    if (row === undefined) throw new AppError("internal_error", "The pairing was not stored.");
    await writeAudit(tx, ctx, {
      action: "print_pairing.approve",
      entityType: "print_pairings",
      entityId: row.id,
      context: { device: input.device },
    });
    // Always loopback: the code reaches a program on this computer only.
    return {
      redirectUrl: `http://127.0.0.1:${input.port}/callback?${new URLSearchParams({ code, state: input.state })}`,
    };
  },
});

export interface PairedPrintAgent {
  /** Shown once, never stored. */
  readonly api_key: string;
  readonly restaurant_name: string;
}

export async function redeemPrintPairing(
  deps: ServiceDeps,
  raw: z.input<typeof pairPrintAgentBodySchema>,
): Promise<PairedPrintAgent> {
  const body = parseOrThrow(pairPrintAgentBodySchema, raw);
  const key = generateApiKey("live");
  const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
  const [row] = await withoutContext(
    deps.db,
    (tx) => tx<{ restaurant_name: string }[]>`
      select restaurant_name
      from mt.redeem_print_pairing(${hashApiKey(body.code)}, ${challenge}, ${key.prefix}, ${key.hash})
    `,
    "app_service",
  );
  // One answer for a wrong, used, or expired code and for a wrong verifier.
  if (row === undefined) throw new AppError("unauthorized", "The pairing code is not valid.");
  return { api_key: key.key, restaurant_name: row.restaurant_name };
}
