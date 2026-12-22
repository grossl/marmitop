// The app's side of pairing (FR-255, FR-256, ADR-051): a random state and a PKCE verifier,
// kept in memory for 10 minutes, and the trade of the code for the key.

import { createHash } from "node:crypto";
import { randomBase62 } from "@mt/core";

const PENDING_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;

export interface PairedKey {
  readonly apiKey: string;
  readonly restaurantName: string;
}

export class Pairing {
  private readonly pending = new Map<string, { verifier: string; expiresAt: number }>();

  constructor(
    private readonly options: {
      readonly dashboardUrl: string;
      readonly apiUrl: string;
      readonly device: string;
      readonly fetchFn?: typeof fetch;
      readonly now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The dashboard address to open. */
  start(port: number): string {
    for (const [state, p] of this.pending) if (p.expiresAt <= this.now()) this.pending.delete(state);
    // Reloads of /connect must not grow the map without end.
    const oldest = this.pending.keys().next().value;
    if (this.pending.size >= 20 && oldest !== undefined) this.pending.delete(oldest);
    const state = randomBase62(32);
    const verifier = randomBase62(64);
    this.pending.set(state, { verifier, expiresAt: this.now() + PENDING_MS });
    const query = new URLSearchParams({
      port: String(port),
      state,
      challenge: createHash("sha256").update(verifier).digest("base64url"),
      device: this.options.device,
    });
    return `${this.options.dashboardUrl}/connect-printer?${query}`;
  }

  /** Null when this app did not start the pairing, or it is too old. */
  async finish(state: string, code: string): Promise<PairedKey | null> {
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending || pending.expiresAt <= this.now()) return null;
    const res = await (this.options.fetchFn ?? fetch)(`${this.options.apiUrl}/v1/print-agent/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: pending.verifier }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`pair answered ${res.status}`);
    const body = (await res.json()) as { api_key?: unknown; restaurant_name?: unknown };
    if (typeof body.api_key !== "string" || !body.api_key.startsWith("mtk_")) throw new Error("pair sent no key");
    return { apiKey: body.api_key, restaurantName: String(body.restaurant_name ?? "") };
  }
}
