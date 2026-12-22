// The public menu link of the assistant (FR-267, ADR-048).

import type { Tx } from "@mt/db";

import type { ServiceDeps } from "../../deps";

/** Null without `MT_DASHBOARD_URL`, or without a restaurant phone: checkout is off then (ADR-033). */
export async function loadMenuLink(tx: Tx, deps: ServiceDeps, restaurantId: string): Promise<string | null> {
  if (deps.dashboardUrl === undefined) return null;
  const [r] = await tx<{ public_id: string; phone: string | null }[]>`
    select public_id, phone from public.restaurants where id = ${restaurantId}`;
  if (!r?.phone) return null;
  return `${deps.dashboardUrl}/m/${encodeURIComponent(r.public_id)}`;
}
