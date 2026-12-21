# ADR-046 — Connect with Uatis

**Status:** accepted · 2026-12-08 · amends ADR-021 (the webhook comes from the connection, not from "Ativar webhook") · related to ADR-012, ADR-042, backend-uatis ADR-012

## Question

To link WhatsApp today, the admin copies four values from the `backend-uatis` dashboard into Settings → WhatsApp: the base URL, an API key, the `phone_number_id`, and then presses "Ativar webhook", which needs an admin key. `backend-uatis` now offers "Connect with Uatis" (its ADR-012, `feat/app-connect`): an app sends the admin to the Uatis dashboard, the admin signs in, picks the organization and the line, and approves. Uatis sends the browser back with a one-time code. The app's server trades the code and its client secret for a `member` API key and a push webhook. PetCare+ already uses it. Should Marmitop?

## Options

1. **Keep the manual fields only.** Four copy steps, and a wrong value fails late.
2. **Connect with Uatis, manual fields under "Avançado".** One button. The manual path stays for an install whose Uatis has no Connect app row.
3. **Connect only.** Removes the fallback before every Uatis deployment registers Marmitop.

## Tradeoffs

Option 2 adds four server variables and one table column. In return, nothing secret passes through the admin's hands: the key and the webhook secret go from Uatis to the dashboard server and into `secrets` (ADR-012).

The Connect webhook subscribes to `message.created` only (backend-uatis `CONNECT_WEBHOOK_EVENTS`). Marmitop also wants `message.updated` for delivered and read ticks (ADR-021). The Connect key is a `member` key, and `backend-uatis` lets only admin keys manage webhooks, so Marmitop cannot add the event itself. Until `backend-uatis` lets an app ask for more events, a restaurant connected through Connect sees no delivered or read ticks. Inbound messages, sends, and the AI assistant work the same.

## Choice

Option 2.

* **Start.** "Conectar com Uatis" in Settings → WhatsApp opens `GET /api/uatis/connect` on the dashboard. The route checks the admin session (FR-098), makes a random `state`, and stores `{ state, restaurantId }` in an httpOnly, `SameSite=Lax` cookie scoped to `/api/uatis` for 10 minutes. It redirects to `UATIS_CONNECT_URL/connect?client_id&redirect_uri&state&webhook_url`. `redirect_uri` is `<dashboard origin>/api/uatis/callback`. `webhook_url` is `MT_PUBLIC_URL + /v1/webhooks/uatis/{restaurant_id}`, the same target as FR-170, and must pass FR-172.
* **Callback.** `GET /api/uatis/callback` reads and clears the cookie. No cookie, a different `state`, or a different restaurant in the session → `?uatis=expired`. An `error` parameter → `?uatis=denied`. Otherwise the server posts `{ client_id, client_secret, code }` to `UATIS_API_URL/v1/connect/token` through `safeFetch`. The answer carries `organization_id`, `organization_address`, `api_key`, `api_key_id`, `webhook_id`, and `webhook_secret`.
* **Save.** One transaction seals the key as `uatis_api_key` and the webhook secret as `uatis_webhook_secret`, and upserts `integrations_whatsapp` with `base_url = UATIS_API_URL`, `phone_number_id = organization_address`, `uatis_webhook_id = webhook_id`, `uatis_webhook_mode = push`, `uatis_organization_id = organization_id`, `uatis_connect_key_id = api_key_id`, `status = connected`. It deletes the old secret rows and writes `integration.whatsapp.uatis_connect` with the key's last four characters.
* **Failure.** If the save fails, the server calls `DELETE /v1/connect` with the new key, so no unused key and webhook stay in Uatis. The admin sees `?uatis=failed`.
* **Reconnect.** After the save commits, the server cleans up the previous connection, best effort. A previous Connect key gets `DELETE /v1/connect`, which removes its webhook and revokes it. A previous manual key keeps living, but its "Ativar webhook" webhook is deleted, so two webhooks never post to the same URL with different secrets.
* **Disconnect.** "Desconectar" on a Connect connection calls `DELETE /v1/connect` with the stored key (best effort: a failure does not block), then deletes the row and the secrets as before.
* **Webhook buttons.** "Ativar webhook" and "Desativar webhook" refuse a Connect connection with a pt-BR error, because a `member` key cannot manage webhooks and the connection owns its webhook. The panel shows the webhook state and hides those buttons.
* **Manual fields.** They move under "Avançado" in the same card. Saving a new API key there clears `uatis_connect_key_id`, because the stored key is no longer the one Connect made.
* **Configuration.** The dashboard reads `UATIS_CONNECT_URL` (the Uatis dashboard), `UATIS_API_URL` (the Uatis API), `UATIS_CLIENT_ID`, and `UATIS_CLIENT_SECRET`. All four set, or the button is hidden and only "Avançado" shows. None is required to start.

## Consequences

* Linking WhatsApp is one click and one approval in Uatis.
* Each Uatis deployment needs a `connect_apps` row for Marmitop: `client_id`, the SHA-256 hex of the client secret, the exact callback URL, and the api's webhook prefix `MT_PUBLIC_URL/v1/webhooks/uatis/`.
* Connect restaurants lose delivered and read ticks until `backend-uatis` lets an app ask for `message.updated`.
