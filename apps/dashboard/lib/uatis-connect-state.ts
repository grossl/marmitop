// "Conectar com Uatis" state (ADR-046, FR-260, FR-261). Pure, so it is unit-tested; the cookie
// I/O lives in lib/server/uatis-connect.ts.

/** The cookie that binds the flow to this browser. httpOnly, path /api/uatis, 10 minutes. */
export const UATIS_CONNECT_COOKIE = "mt_uatis_connect";
export const UATIS_CONNECT_COOKIE_PATH = "/api/uatis";
export const UATIS_CONNECT_MAX_AGE_SECONDS = 10 * 60;

/** Where Uatis sends the browser back. Registered in its `connect_apps.redirect_uris`. */
export const UATIS_CALLBACK_PATH = "/api/uatis/callback";

export interface PendingUatisConnect {
  readonly state: string;
  readonly restaurantId: string;
}

/** Results shown on /settings as `?uatis=`. */
export type UatisConnectOutcome = "connected" | "denied" | "expired" | "failed" | "unavailable";

export function encodePendingConnect(pending: PendingUatisConnect): string {
  return JSON.stringify(pending);
}

/**
 * The pending flow, only when the returned `state` matches the cookie and the session is the
 * same restaurant that started it. Anything else is null: another site, an old tab, or a
 * different restaurant cannot finish a connection in this session.
 */
export function matchPendingConnect(
  raw: string | undefined,
  state: string | null,
  restaurantId: string,
): PendingUatisConnect | null {
  if (!raw || !state) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.state !== "string" || typeof p.restaurantId !== "string") return null;
  if (p.state.length < 16 || !timingSafeEqualString(p.state, state)) return null;
  if (p.restaurantId !== restaurantId) return null;
  return { state: p.state, restaurantId: p.restaurantId };
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The settings URL that shows the outcome on the WhatsApp tab. */
export function settingsResultPath(outcome: UatisConnectOutcome): string {
  return `/settings?tab=integrations&uatis=${outcome}`;
}

const OUTCOME_TEXT: Record<UatisConnectOutcome, { readonly ok: boolean; readonly text: string }> = {
  connected: { ok: true, text: "WhatsApp conectado com o Uatis." },
  denied: { ok: false, text: "A conexão foi recusada no Uatis." },
  expired: { ok: false, text: "A conexão expirou. Clique em “Conectar com Uatis” de novo." },
  failed: { ok: false, text: "Não foi possível concluir a conexão com o Uatis. Tente de novo." },
  unavailable: { ok: false, text: "A conexão com o Uatis não está configurada neste servidor." },
};

/** pt-BR text for `?uatis=`, or null for an unknown value. */
export function uatisConnectOutcomeText(value: string | undefined): { ok: boolean; text: string } | null {
  if (value === undefined || !Object.hasOwn(OUTCOME_TEXT, value)) return null;
  return OUTCOME_TEXT[value as UatisConnectOutcome];
}
