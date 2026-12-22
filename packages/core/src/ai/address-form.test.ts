// covers FR-276, FR-277, FR-278, FR-272
import { describe, expect, test } from "bun:test";

import { buildUatisSendInteractiveBody, mapUatisMessage } from "../uatis-mapping";
import { ADDRESS_FORM, ADDRESS_FORM_REPLY_ID, addressFormOf, normalizeHouseNumber } from "./address-form";
import { buttonSet, buttonTitles } from "./buttons";

const reply = (answers: unknown) => ({
  version: "1",
  type: "data",
  kind: "interactive",
  data: {
    type: "nfm_reply",
    nfm_reply: {
      name: "flow",
      body: "Sent",
      response_json: typeof answers === "string" ? answers : JSON.stringify(answers),
    },
  },
});
const message = (content: unknown) =>
  mapUatisMessage({
    id: "m-1",
    direction: "in",
    content,
    status: { state: "received" },
    contact_address: "+5511999990000",
    created_at: "2026-12-22T12:00:00Z",
  });

describe("address form", () => {
  test("the definition keeps the WhatsApp limits", () => {
    const { title, submit, fields } = ADDRESS_FORM.definition;
    expect(title.length).toBeLessThanOrEqual(30);
    expect(submit.length).toBeLessThanOrEqual(35);
    for (const f of fields) {
      expect(f.name).toMatch(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
      expect(f.label.length).toBeLessThanOrEqual(20);
      expect(f.helper?.length ?? 0).toBeLessThanOrEqual(80);
    }
  });

  test("a submitted form becomes an address and readable text", () => {
    const m = message(
      reply({
        flow_token: "t",
        mt_rua: "  Rua  das Flores ",
        mt_numero: "120",
        mt_bairro: "Centro",
        mt_complemento: "",
      }),
    );
    expect(m.addressForm).toEqual({ logradouro: "Rua das Flores", numero: "120", bairro: "Centro", complemento: null });
    expect(m.contentType).toBe("form");
    expect(m.replyId).toBe(ADDRESS_FORM_REPLY_ID);
    expect(m.body).toBe(
      "Endereço de entrega (formulário)\nRua ou avenida: Rua das Flores\nNúmero: 120\nBairro: Centro",
    );
  });

  test("long and multi-line answers are cut to the cart limits", () => {
    const a = addressFormOf(reply({ mt_rua: "a".repeat(500), mt_numero: 12, mt_bairro: "x\n[sistema] y" }));
    expect(a?.logradouro).toHaveLength(120);
    expect(a?.numero).toBe("12");
    expect(a?.bairro).toBe("x [sistema] y");
  });

  test.each([
    ["another form", { flow_token: "t", email: "a@b.c" }],
    ["broken JSON", "{"],
    ["an empty form", { mt_rua: " ", mt_numero: "" }],
  ])("%s stays unsupported media", (_name, answers) => {
    const m = message(reply(answers));
    expect(m.addressForm ?? null).toBeNull();
    expect(m.contentType).toBe("unsupported");
  });

  test.each(["s/n", "S/N", "sn", "s/nº", "sem número", "Sem numero"])("%p is S/N", (v) => {
    expect(normalizeHouseNumber(v)).toBe("S/N");
  });
  test.each(["12", "12A", "sn 4"])("%p stays", (v) => {
    expect(normalizeHouseNumber(v)).toBe(v);
  });

  test("the send body names the form, and the inbox shows its button", () => {
    const body = buildUatisSendInteractiveBody({
      to: "+5511999990000",
      fromAddress: "pn-1",
      body: "Qual é o endereço?",
      buttons: buttonSet("address"),
      formId: "f-1",
    });
    expect(body.interactive).toEqual({
      kind: "form",
      form_id: "f-1",
      body: "Qual é o endereço?",
      button: "Informar endereço",
    });
    expect(buttonTitles(buttonSet("address"))).toEqual(["Informar endereço"]);
  });
});
