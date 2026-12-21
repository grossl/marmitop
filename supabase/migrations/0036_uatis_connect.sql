-- 0036_uatis_connect.sql
--
-- Connect with Uatis (ADR-046; FR-261..FR-263; 05.data-model.md "integrations_whatsapp").
-- Forward-only (NFR-062).
--
--   * integrations_whatsapp.uatis_connect_key_id   the backend-uatis API key id that Connect made.
--                                                  Null for a key typed by hand. Disconnect and
--                                                  reconnect revoke it with DELETE /v1/connect.

alter table public.integrations_whatsapp
  add column if not exists uatis_connect_key_id uuid;
