// Dashboard → api kicks (ADR-045). After a Server Action commits, the jobs it
// enqueued go to `POST /internal/jobs/run` on the api, inside Next's `after()`,
// so the browser never waits. A failed call is not an error for the user: the
// pg_cron drain runs the job within seconds. Framework-free for tests.

import type { Kick } from "@mt/db";

/** ADR-045: same limit as the api's kicks; longer delays stay with the drain. */
export const MAX_DASHBOARD_KICK_DELAY_SECONDS = 15;
const TIMEOUT_MS = 5_000;

export interface KickTarget {
  /** `MT_PUBLIC_URL`: the api's base URL. */
  readonly apiBaseUrl: string;
  /** `MT_INTERNAL_SECRET`. Never logged. */
  readonly secret: string;
}

export interface KickLog {
  error(message: string, fields: Record<string, unknown>): void;
}

export async function sendKicks(
  kicks: readonly Kick[],
  target: KickTarget,
  log: KickLog,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = `${target.apiBaseUrl.replace(/\/+$/, "")}/internal/jobs/run`;
  await Promise.all(
    kicks
      .filter((k) => k.delaySeconds <= MAX_DASHBOARD_KICK_DELAY_SECONDS)
      .map(async (k) => {
        try {
          const res = await fetchFn(url, {
            method: "POST",
            headers: { "content-type": "application/json", "X-Mt-Internal-Secret": target.secret },
            body: JSON.stringify({ queue: k.queue, msgId: k.msgId, delaySeconds: k.delaySeconds }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (res.status !== 202) log.error("job kick refused", { queue: k.queue, status: res.status });
        } catch (error) {
          log.error("job kick failed", { queue: k.queue, error: error instanceof Error ? error.name : typeof error });
        }
      }),
  );
}

/** The target from the environment, or null when either value is missing (kicks then wait for the drain). */
export function readKickTarget(env: Record<string, string | undefined>): KickTarget | null {
  const apiBaseUrl = env.MT_PUBLIC_URL?.trim();
  const secret = env.MT_INTERNAL_SECRET?.trim();
  if (!apiBaseUrl || !secret) return null;
  return { apiBaseUrl, secret };
}
