-- 0039_whatsapp_address_form.sql
--
-- Address form of the chat order (ADR-049; FR-278; 05.data-model.md).
-- Forward-only (NFR-062). The previous api version runs with this column in place.
--
--   * messages.form_answers   the address from a form reply, until the next turn copies it to the cart

alter table public.messages
  add column form_answers jsonb,
  add constraint messages_form_answers_inbound check (direction = 'in' or form_answers is null);
