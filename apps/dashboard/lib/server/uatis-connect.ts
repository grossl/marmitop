import "server-only";

import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";

import {
  encodePendingConnect,
  matchPendingConnect,
  type PendingUatisConnect,
  UATIS_CONNECT_COOKIE,
  UATIS_CONNECT_COOKIE_PATH,
  UATIS_CONNECT_MAX_AGE_SECONDS,
} from "@/lib/uatis-connect-state";

// Cookie I/O for "Conectar com Uatis" (ADR-046, FR-260, FR-261).

/** Starts a flow for this restaurant and returns its `state`. */
export async function startPendingConnect(restaurantId: string): Promise<string> {
  const state = randomBytes(24).toString("base64url");
  (await cookies()).set(UATIS_CONNECT_COOKIE, encodePendingConnect({ state, restaurantId }), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: UATIS_CONNECT_COOKIE_PATH,
    maxAge: UATIS_CONNECT_MAX_AGE_SECONDS,
  });
  return state;
}

/** Reads and always clears the pending flow. Null unless `state` and the restaurant match. */
export async function takePendingConnect(
  state: string | null,
  restaurantId: string,
): Promise<PendingUatisConnect | null> {
  const jar = await cookies();
  const raw = jar.get(UATIS_CONNECT_COOKIE)?.value;
  jar.delete({ name: UATIS_CONNECT_COOKIE, path: UATIS_CONNECT_COOKIE_PATH });
  return matchPendingConnect(raw, state, restaurantId);
}
