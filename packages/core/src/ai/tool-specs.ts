// The assistant tools as JSON Schema (12.ai-order-assistant.md "Tools"). Sent to the model
// with strict: true. Strict tool use rejects minimum, maximum, minLength, maxLength, minItems,
// maxItems, and multipleOf, so limits live in descriptions and Zod enforces them. packages/schemas/src/ai.ts holds the matching Zod schemas that validate input.

import type { AssistantToolSpec } from "../ports/assistant-model";

export const AI_TOOL_NAMES = [
  "search_menu",
  "update_cart",
  "send_address_confirmation",
  "send_order_summary",
  "place_order",
  "reply_with_buttons",
  "handoff_to_human",
] as const;
export type AiToolName = (typeof AI_TOOL_NAMES)[number];

const nullableString = (description: string) => ({ type: ["string", "null"], description });
const noInput = { type: "object", properties: {}, required: [], additionalProperties: false };

export const AI_TOOL_SPECS: readonly AssistantToolSpec[] = [
  {
    name: "search_menu",
    description: "Search today's menu. Use it when the menu in the restaurant block does not answer the question.",
    inputSchema: {
      type: "object",
      properties: {
        query: nullableString("Words to search in item names, or null for the whole menu. At most 80 characters."),
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "update_cart",
    description:
      "Record what the customer said. Null fields stay as they are. `items` replaces the whole item list. Returns the cart, totals as BRL text, and `missing`.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: ["array", "null"],
          description: "The full list of items, or null to keep the current list. At most 30 items.",
          items: {
            type: "object",
            properties: {
              menu_item_id: { type: "string" },
              size_id: nullableString("The size id, or null when the item has no sizes."),
              quantity: { type: "integer", description: "Whole number from 1 to 50." },
              notes: nullableString("A short note such as 'sem cebola', or null. At most 140 characters."),
            },
            required: ["menu_item_id", "size_id", "quantity", "notes"],
            additionalProperties: false,
          },
        },
        // A nullable enum is `anyOf`: the API rejects `enum` next to a `["string", "null"]` type array.
        fulfillment: {
          anyOf: [{ type: "string", enum: ["pickup", "delivery"] }, { type: "null" }],
          description: "Retirada = pickup, Entrega = delivery, or null to keep the current value.",
        },
        address: {
          type: ["object", "null"],
          description: "The delivery address. Null fields stay as they are. A new street clears the other fields.",
          properties: {
            logradouro: nullableString("Street name. At most 120 characters."),
            numero: nullableString("House number, or 'S/N' when there is none. At most 20 characters."),
            bairro: nullableString("Neighborhood. At most 80 characters."),
            complemento: nullableString("Apartment, block, or reference. At most 80 characters."),
          },
          required: ["logradouro", "numero", "bairro", "complemento"],
          additionalProperties: false,
        },
        address_confirmed: {
          type: ["boolean", "null"],
          description:
            "True when the customer's last message agrees in words with the address question. Null otherwise. A tap is already recorded.",
        },
        customer_name: nullableString("The customer's name when they say it, or null. At most 120 characters."),
        payment_method: {
          anyOf: [{ type: "string", enum: ["pix", "dinheiro", "cartao_credito", "cartao_debito"] }, { type: "null" }],
          description:
            "How the customer will pay, or null to keep the current value. For 'cartão' with no type, ask 'Crédito ou débito?' first.",
        },
        change: {
          type: ["object", "null"],
          description: "Only for dinheiro: the answer about change (troco), or null to keep the current value.",
          properties: {
            needed: { type: "boolean", description: "False when the customer needs no change." },
            amount_brl: {
              type: ["number", "null"],
              description:
                "The note the customer pays with, in reais: 100 for 'troco para 100'. It is not the amount to give back. Null when needed is false.",
            },
          },
          required: ["needed", "amount_brl"],
          additionalProperties: false,
        },
      },
      required: ["items", "fulfillment", "address", "address_confirmed", "customer_name", "payment_method", "change"],
      additionalProperties: false,
    },
  },
  {
    name: "send_address_confirmation",
    description:
      "Ask the customer to confirm the delivery address of an earlier order. The system writes the message and its buttons. Call it when `missing` has `address_confirmation`, and end the turn with no text.",
    inputSchema: noInput,
  },
  {
    name: "send_order_summary",
    description:
      "Send the order summary to the customer. Call it when `missing` is empty. Then ask the customer to confirm.",
    inputSchema: noInput,
  },
  {
    name: "place_order",
    description: "Create the order. Call it only when the customer's last message confirms the latest summary.",
    inputSchema: noInput,
  },
  {
    name: "reply_with_buttons",
    description:
      "Send your reply with buttons the customer can tap. The system writes the buttons. Use it at most once in a turn, as your last step, and end the turn with no text. If it fails, write the reply as plain text.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Your message to the customer, from 1 to 1000 characters." },
        buttons: {
          type: "string",
          enum: ["fulfillment", "address", "address_details", "payment", "change", "menu"],
          description:
            "fulfillment = Retirada or Entrega. address = a form with street, number, neighborhood, and complement. address_details = a form with number and complement, after a map location. payment = the four payment methods. change = Sem troco. menu = a link to the online menu.",
        },
      },
      required: ["text", "buttons"],
      additionalProperties: false,
    },
  },
  {
    name: "handoff_to_human",
    description: "Pass the conversation to a person and stop answering.",
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          enum: [
            "customer_request",
            "complaint",
            "order_change",
            "status_question",
            "unsupported_media",
            "unclear",
            "other",
          ],
        },
        note: { type: "string", description: "One sentence for the attendant, at most 200 characters." },
      },
      required: ["reason", "note"],
      additionalProperties: false,
    },
  },
];
