-- 0038_whatsapp_buttons.sql
--
-- WhatsApp order buttons (ADR-048; FR-264, FR-265, FR-273, FR-274; 05.data-model.md).
-- Forward-only (NFR-062). The previous api version runs with these columns in place.
--
--   * messages.interactive        the buttons of an outbound message, without the body
--   * messages.reply_id           the id of the button or row that the customer tapped
--   * ai_carts.payment_method     the method of the open cart
--   * ai_carts.change_answered    separates "not asked yet" from "no change needed"
--   * ai_carts.change_for_cents   the note the customer pays with

alter table public.messages
  add column interactive jsonb,
  add column reply_id text check (char_length(reply_id) between 1 and 256),
  add constraint messages_interactive_outbound check (direction = 'out' or interactive is null),
  add constraint messages_reply_inbound check (direction = 'in' or reply_id is null),
  add constraint messages_one_format check (interactive is null or template_name is null);

alter table public.ai_carts
  add column payment_method text
    check (payment_method in ('pix', 'dinheiro', 'cartao_credito', 'cartao_debito')),
  add column change_answered boolean not null default false,
  add column change_for_cents bigint check (change_for_cents > 0),
  add constraint ai_carts_change check (
    (payment_method is not distinct from 'dinheiro' or not change_answered)
    and (change_for_cents is null or change_answered));
