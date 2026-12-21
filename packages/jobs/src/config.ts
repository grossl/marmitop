// Job runtime settings for apps/api (ADR-045, 11.operations.md "Configuration and secrets").
// Never log `internalSecret`.

type Env = Record<string, string | undefined>;

/** A shorter secret is refused: the drain and run routes are reachable from the internet. */
export const MIN_INTERNAL_SECRET_LENGTH = 32;
/** The drain stops reading after this; a running AI turn may still take its 100 s budget. */
export const DEFAULT_DRAIN_DEADLINE_MS = 40_000;

export interface JobsConfig {
  /**
   * Shared with pg_cron (Vault) and the dashboard. Null (development only): the internal routes
   * answer 404. Production refuses to start without it, or no retry would ever run (ADR-047).
   */
  readonly internalSecret: string | null;
  readonly concurrency: number;
  readonly drainDeadlineMs: number;
}

export type JobsConfigResult =
  | { readonly ok: true; readonly config: JobsConfig }
  | { readonly ok: false; readonly missing: string[] };

/** `production` is `ServerConfig.env === "production"`. */
export function readJobsConfig(env: Env = process.env, options: { production?: boolean } = {}): JobsConfigResult {
  const missing: string[] = [];
  const secret = env.MT_INTERNAL_SECRET?.trim() || null;
  if (secret === null ? options.production === true : secret.length < MIN_INTERNAL_SECRET_LENGTH)
    missing.push("MT_INTERNAL_SECRET");
  const concurrency = env.MT_JOBS_CONCURRENCY ? Number(env.MT_JOBS_CONCURRENCY) : 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) missing.push("MT_JOBS_CONCURRENCY");
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, config: { internalSecret: secret, concurrency, drainDeadlineMs: DEFAULT_DRAIN_DEADLINE_MS } };
}
