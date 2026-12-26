// runAiTurn (12.ai-order-assistant.md "Flow"): claim → tool loop → finish. No transaction stays
// open during a model call. The conversation claim (ai_turn_claimed_at) serializes turns.

import {
  AI_HISTORY_WINDOW,
  AI_MAX_MODEL_CALLS,
  AI_RELOCK_DELAY_SECONDS,
  AI_REPLY_MAX_CHARS,
  AI_TOOL_SPECS,
  type AiPauseReason,
  type AssistantMessage,
  type AssistantModel,
  AssistantModelError,
  type AssistantRequest,
  type AssistantToolResultBlock,
  type ConfirmTap,
  decideTurnStart,
  formatBRL,
  historyToMessages,
  missingCartFields,
  PIN_LABEL,
  parseConfirmId,
  splitTrailingAssistant,
  weekdayInTimezone,
} from "@mt/core";
import { type AiRunRow, QUEUES, sendJob, type Tx, withRestaurantContext } from "@mt/db";
import type { AiTurnJob } from "@mt/schemas";

import { toDbContext } from "../../context";
import type { ServiceDeps } from "../../deps";
import { recordUsage } from "../billing/usage";
import { addressRules, loadOrderSettings } from "../orders/order-settings";
import { loadAutomationSettings } from "../whatsapp/automatic";
import { systemCtx } from "../whatsapp/connection";
import { takeAddressAnswers } from "./address-form";
import { loadCart } from "./cart-store";
import { confirmByTap } from "./confirm-tap";
import { loadTodayMenu } from "./menu";
import { loadMenuLink } from "./menu-link";
import { pauseConversation, storeAiMessage } from "./messages";
import { AI_INSTRUCTIONS, renderRestaurantBlock, renderTurnContext } from "./prompt";
import { loadAiQuota } from "./quota";
import { loadAiSettings } from "./settings";
import { type AiToolScope, runAiTool } from "./tools";
import { showTypingForTrigger, type TurnWarning } from "./typing";

export type AiTurnOutcome =
  | { readonly kind: "done"; readonly status: AiRunRow["status"]; readonly runId: string }
  | { readonly kind: "retry"; readonly errorCode: string; readonly runId: string };

type TurnRequest = Omit<AssistantRequest, "messages"> & { readonly messages: AssistantMessage[] };

interface Started {
  readonly runId: string;
  readonly scope: AiToolScope;
  readonly billedAs: "included" | "overage";
  /** Set when the trigger is a Confirmar tap (FR-269). `request` is null then. */
  readonly confirm: ConfirmTap | null;
  readonly request: TurnRequest | null;
}

const WEEKDAYS = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];

function tx<T>(deps: ServiceDeps, restaurantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withRestaurantContext(deps.db, toDbContext(systemCtx(restaurantId)), fn, deps.contextOptions);
}

async function insertRun(
  t: Tx,
  job: AiTurnJob,
  status: AiRunRow["status"],
  billedAs: "included" | "overage" | null,
  now: Date,
): Promise<string> {
  const [r] = await t<{ id: string }[]>`
    insert into public.ai_runs (restaurant_id, conversation_id, trigger_message_id, status, billed_as,
      finished_at)
    values (${job.restaurantId}, ${job.conversationId}, ${job.triggerMessageId}, ${status}, ${billedAs},
      ${status === "running" ? null : now})
    returning id
  `;
  if (r === undefined) throw new Error("ai_runs insert returned no row");
  return r.id;
}

/** The model request, or null when the history has no customer message to answer. Writes nothing. */
async function buildRequest(
  t: Tx,
  deps: ServiceDeps,
  job: AiTurnJob,
  confirmTapFailed: string | null,
): Promise<TurnRequest | null> {
  const now = deps.clock.now();
  const [customer] = await t<
    {
      name: string;
      phone: string;
      logradouro: string | null;
      numero: string | null;
      bairro: string | null;
      latitude: number | null;
    }[]
  >`
    select cu.name, cu.phone, cu.logradouro, cu.numero, cu.bairro, cu.latitude
    from public.conversations c
    join public.customers cu on cu.restaurant_id = c.restaurant_id and cu.id = c.customer_id
    where c.id = ${job.conversationId} and c.restaurant_id = ${job.restaurantId}
  `;
  if (customer === undefined) return null;
  const rows = await t<
    {
      direction: "in" | "out";
      body: string;
      automatic_kind: string | null;
      sent_by: string | null;
      ai_run_id: string | null;
      handed_off: boolean;
    }[]
  >`
    select recent.*,
      -- FR-218: the reply of a run that handed off gets the hand-back marker.
      coalesce(r.tool_calls @> '[{"name":"handoff_to_human","ok":true}]'::jsonb, false) as handed_off
    from (
      select direction, body, automatic_kind, sent_by, ai_run_id, created_at, id from public.messages
      where restaurant_id = ${job.restaurantId} and conversation_id = ${job.conversationId}
      order by created_at desc, id desc limit ${AI_HISTORY_WINDOW}
    ) recent
    left join public.ai_runs r on r.id = recent.ai_run_id and r.restaurant_id = ${job.restaurantId}
    order by recent.created_at asc, recent.id asc
  `;
  // The request must end with the customer (no prefill): our messages after the customer's last
  // one (for example the automatic welcome) move into the turn context instead.
  const { messages, trailingAssistantText } = splitTrailingAssistant(
    historyToMessages(
      rows.map((r) => ({
        direction: r.direction,
        body: r.body,
        automaticKind: r.automatic_kind,
        sentByUser: r.sent_by !== null,
        aiRunId: r.ai_run_id,
        handedOff: r.handed_off,
      })),
    ),
  );
  if (messages.length === 0) return null;

  const settings = await loadAiSettings(t, job.restaurantId);
  const { menu, categories } = await loadTodayMenu(t, deps, job.restaurantId);
  const order = await loadOrderSettings(t, job.restaurantId);
  const auto = await loadAutomationSettings(t, job.restaurantId);
  const cart = await loadCart(t, job.restaurantId, job.conversationId);
  // FR-215: the first reply of a conversation greets; no outbound message before the trigger.
  const [prior] = await t<{ n: number }[]>`
    select count(*)::int as n from public.messages m
    join public.messages trig on trig.id = ${job.triggerMessageId} and trig.restaurant_id = m.restaurant_id
    where m.restaurant_id = ${job.restaurantId} and m.conversation_id = ${job.conversationId}
      and m.direction = 'out' and m.created_at < trig.created_at`;
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: auto.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const weekday = weekdayInTimezone(now, auto.timezone);
  const today = auto.hours.find((h) => h.weekday === weekday);
  return {
    instructions: AI_INSTRUCTIONS,
    restaurantBlock: renderRestaurantBlock({
      name: auto.restaurantName,
      date: local,
      weekdayName: WEEKDAYS[weekday] ?? "",
      hoursToday: today?.enabled ? `${today.opensAt.slice(0, 5)}–${today.closesAt.slice(0, 5)}` : "fechado",
      allowPickup: order.allowPickup,
      addressMethod: order.deliveryAddressMethod,
      menuLink: (await loadMenuLink(t, deps, job.restaurantId)) !== null,
      deliveryFee: formatBRL(order.deliveryFeeCents),
      neighborhoodFees: order.deliveryFees.map((f) => ({ neighborhood: f.neighborhood, fee: formatBRL(f.feeCents) })),
      deliveryEstimateMinutes: order.showDeliveryEstimate ? order.deliveryEstimateMinutes : null,
      personaName: settings.personaName,
      extraInstructions: settings.extraInstructions,
      menu: menu.map((m) => ({
        menuItemId: m.id,
        name: m.name,
        category: categories.get(m.id) ?? "",
        kind: m.kind,
        price: m.sizes.length === 0 ? formatBRL(m.priceCents) : null,
        sizes: m.sizes.map((s) => ({ sizeId: s.id, name: s.name, price: formatBRL(s.priceCents) })),
      })),
    }),
    tools: AI_TOOL_SPECS,
    messages,
    turnContext: renderTurnContext({
      cart: cart.id === null || cart.status !== "open" ? null : cart.state,
      // FR-286..FR-288: a pin, a form, or a tap changed the cart with no tool call, so no result shows what is missing.
      ...(order.deliveryAddressMethod === "location" && cart.id !== null && cart.status === "open"
        ? { missing: missingCartFields(cart.state, addressRules(order)) }
        : {}),
      customerName: customer.name === customer.phone ? null : customer.name,
      savedAddress:
        customer.logradouro || (customer.latitude !== null && order.deliveryAddressMethod === "location")
          ? [customer.logradouro ?? PIN_LABEL, customer.numero, customer.bairro].filter(Boolean).join(", ")
          : null,
      alreadySent: trailingAssistantText,
      firstReply: (prior?.n ?? 0) === 0,
      confirmTapFailed,
    }),
  };
}

/** FR-270: the tap created no order, so the model answers. The turn is billed from here. */
async function startModelTurn(
  deps: ServiceDeps,
  job: AiTurnJob,
  started: Started,
  reason: string,
): Promise<TurnRequest | null> {
  return tx(deps, job.restaurantId, async (t) => {
    await t`update public.ai_runs set billed_as = ${started.billedAs}
            where id = ${started.runId} and restaurant_id = ${job.restaurantId}`;
    await recordUsage(t, job.restaurantId, "ai.reply", job.triggerMessageId, deps.clock.now());
    return buildRequest(t, deps, job, reason);
  });
}

/** Step 1: guards, claim, usage, and the request — one committed transaction. */
async function start(deps: ServiceDeps, job: AiTurnJob): Promise<Started | AiTurnOutcome> {
  return tx(deps, job.restaurantId, async (t) => {
    const now = deps.clock.now();
    const [conv] = await t<{ customer_id: string; ai_mode: "auto" | "paused"; ai_turn_claimed_at: Date | null }[]>`
      select customer_id, ai_mode, ai_turn_claimed_at from public.conversations
      where id = ${job.conversationId} and restaurant_id = ${job.restaurantId}
      for update
    `;
    if (conv === undefined) return { kind: "done", status: "stopped", runId: "" } as const;
    // `out_after` counts only an answer to the trigger T (12 "Guards in the worker"):
    //   * an attendant message (sent_by) created after T;
    //   * an AI message created after T whose run saw T: its trigger is T itself or an inbound
    //     created at or after T. A turn that started on an earlier message and stored its reply
    //     after T arrived did not see T, so T still gets its own turn.
    // An automatic message (the welcome stored with the inbound row) is not an answer.
    const [facts] = await t<{ latest_in: string | null; out_after: number }[]>`
      select
        (select id from public.messages where restaurant_id = ${job.restaurantId} and conversation_id = ${job.conversationId}
           and direction = 'in' order by created_at desc, id desc limit 1) as latest_in,
        (select count(*)::int from public.messages m
           join public.messages trig on trig.id = ${job.triggerMessageId} and trig.restaurant_id = m.restaurant_id
           left join public.ai_runs r on r.id = m.ai_run_id and r.restaurant_id = m.restaurant_id
           left join public.messages rt on rt.id = r.trigger_message_id and rt.restaurant_id = r.restaurant_id
           where m.restaurant_id = ${job.restaurantId} and m.conversation_id = ${job.conversationId}
             and m.direction = 'out' and m.created_at > trig.created_at and m.automatic_kind is null
             and (m.sent_by is not null
                  or (m.ai_run_id is not null
                      and (r.trigger_message_id = trig.id or rt.created_at >= trig.created_at)))) as out_after
    `;
    const settings = await loadAiSettings(t, job.restaurantId);
    const quota = await loadAiQuota(t, job.restaurantId, now, settings);
    const guard = decideTurnStart({
      triggerIsLatestInbound: facts?.latest_in === job.triggerMessageId,
      aiMode: settings.enabled ? conv.ai_mode : "paused",
      outboundAfterTrigger: (facts?.out_after ?? 0) > 0,
      enqueuedAt: new Date(job.enqueuedAt),
      now,
      claimedAt: conv.ai_turn_claimed_at,
      quota: quota.state,
    });

    if (guard.kind === "stop") {
      const runId = await insertRun(t, job, guard.status, null, now);
      if (guard.pause !== null)
        await pauseConversation(t, job.restaurantId, job.conversationId, guard.pause, null, now);
      if (guard.status === "locked") await sendJob(t, QUEUES.aiTurns, job, AI_RELOCK_DELAY_SECONDS);
      return { kind: "done", status: guard.status, runId } as const;
    }

    // FR-278: before the tap check, so an address sent after the summary makes the old Confirmar out of date.
    await takeAddressAnswers(t, job.restaurantId, job.conversationId);
    const [trigger] = await t<{ reply_id: string | null }[]>`
      select reply_id from public.messages where id = ${job.triggerMessageId} and restaurant_id = ${job.restaurantId}`;
    const confirm = parseConfirmId(trigger?.reply_id ?? null);
    const request = confirm === null ? await buildRequest(t, deps, job, null) : null;
    // The model never gets zero messages. No claim and no usage: the turn ends before any model call.
    if (confirm === null && request === null) {
      const runId = await insertRun(t, job, "silent", null, now);
      return { kind: "done", status: "silent", runId } as const;
    }

    // A tap that creates the order uses no quota (FR-269); startModelTurn bills the others.
    const runId = await insertRun(t, job, "running", confirm === null ? guard.billedAs : null, now);
    await t`update public.conversations set ai_turn_claimed_at = ${now} where id = ${job.conversationId} and restaurant_id = ${job.restaurantId}`;
    // One ai.reply per trigger message (FR-196): `(kind, ref_id)` is unique, so a retry or a duplicate
    // job of the same trigger bills once. Written in the claim transaction, so the quota stays conservative.
    if (confirm === null) await recordUsage(t, job.restaurantId, "ai.reply", job.triggerMessageId, now);
    return {
      runId,
      scope: {
        restaurantId: job.restaurantId,
        conversationId: job.conversationId,
        customerId: conv.customer_id,
        runId,
      },
      billedAs: guard.billedAs,
      confirm,
      request,
    };
  });
}

interface Tally {
  modelCalls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  model: string | null;
  tools: { name: string; ok: boolean; error_code: string | null }[];
  stopReason: string | null;
}

async function finish(
  deps: ServiceDeps,
  job: AiTurnJob,
  runId: string,
  tally: Tally,
  result: { status: AiRunRow["status"]; reply: string | null; pause: AiPauseReason | null; errorCode: string | null },
): Promise<AiRunRow["status"]> {
  return tx(deps, job.restaurantId, async (t) => {
    const now = deps.clock.now();
    let status = result.status;
    const [conv] = await t<{ ai_mode: string; ai_pause_reason: AiPauseReason | null }[]>`
      select ai_mode, ai_pause_reason from public.conversations
      where id = ${job.conversationId} and restaurant_id = ${job.restaurantId} for update`;
    // Drop the reply only when a person paused the conversation during the loop (12 "Reply").
    // A pause from this turn's own handoff_to_human keeps the closing reply.
    const pausedByPerson =
      conv?.ai_mode === "paused" && (conv.ai_pause_reason === "attendant" || conv.ai_pause_reason === "manual");
    if (result.reply !== null) {
      if (conv !== undefined && !pausedByPerson)
        await storeAiMessage(t, job.restaurantId, {
          conversationId: job.conversationId,
          body: result.reply,
          aiRunId: runId,
          at: now,
        });
      else if (status === "replied") status = "silent";
    }
    // Never overwrite an existing pause (an attendant's, or this turn's handoff with its note).
    if (result.pause !== null && conv?.ai_mode === "auto")
      await pauseConversation(t, job.restaurantId, job.conversationId, result.pause, null, now);
    await t`update public.conversations set ai_turn_claimed_at = null where id = ${job.conversationId} and restaurant_id = ${job.restaurantId}`;
    await t`
      update public.ai_runs set status = ${status}, model = ${tally.model}, model_calls = ${tally.modelCalls},
        input_tokens = ${tally.input}, cache_read_tokens = ${tally.cacheRead}, cache_write_tokens = ${tally.cacheWrite},
        output_tokens = ${tally.output}, tool_calls = ${JSON.stringify(tally.tools)}::text::jsonb,
        stop_reason = ${tally.stopReason}, error_code = ${result.errorCode}, finished_at = ${now}
      where id = ${runId} and restaurant_id = ${job.restaurantId}
    `;
    return status;
  });
}

/**
 * The two reasons a model call can be aborted (12 "Turn budget and shutdown").
 * `budget` fires after AI_TURN_BUDGET_MS: the turn is out of time, so it fails with `deadline`
 * and pauses with `model`. `shutdown` fires when the worker stops: the turn retries and does not pause.
 */
export interface AiTurnSignals {
  readonly budget?: AbortSignal;
  readonly shutdown?: AbortSignal;
  /** Receives an event name and an error code, never customer text. */
  readonly onWarning?: TurnWarning;
}

function combined(signals: AiTurnSignals): AbortSignal | undefined {
  const list = [signals.budget, signals.shutdown].filter((s): s is AbortSignal => s !== undefined);
  return list.length <= 1 ? list[0] : AbortSignal.any(list);
}

/** Every model call gets one signal that fires on the budget or on shutdown. */
export async function runAiTurn(
  deps: ServiceDeps,
  model: AssistantModel,
  job: AiTurnJob,
  signals: AiTurnSignals = {},
): Promise<AiTurnOutcome> {
  const signal = combined(signals);
  const started = await start(deps, job);
  if ("kind" in started) return started;
  const { runId, scope, confirm } = started;
  const tally: Tally = {
    modelCalls: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    model: null,
    tools: [],
    stopReason: null,
  };
  // FR-210, FR-212: after the summary or the order's automatic message, the turn adds no text.
  let replySent = false;
  let typing: Promise<void> = Promise.resolve();

  try {
    let request = started.request;
    if (confirm !== null) {
      const tap = await tx(deps, job.restaurantId, (t) => confirmByTap(t, deps, scope, confirm));
      if (tap.tool !== null) tally.tools.push({ ...tap.tool });
      if (tap.kind !== "failed") {
        const status = await finish(deps, job, runId, tally, {
          status: tap.kind === "placed" ? "replied" : "silent",
          reply: null,
          pause: null,
          errorCode: null,
        });
        return { kind: "done", status, runId };
      }
      request = await startModelTurn(deps, job, started, tap.reason);
    }
    if (request === null) {
      const status = await finish(deps, job, runId, tally, {
        status: "silent",
        reply: null,
        pause: null,
        errorCode: null,
      });
      return { kind: "done", status, runId };
    }

    // FR-271: beside the first model call. The `finally` waits for it, because Vercel can stop work nobody awaits.
    typing = showTypingForTrigger(deps, job, signals.onWarning);
    while (tally.modelCalls < AI_MAX_MODEL_CALLS) {
      const res = await model.respond(request, signal);
      tally.modelCalls += 1;
      tally.model = res.model;
      tally.input += res.usage.inputTokens;
      tally.cacheRead += res.usage.cacheReadTokens;
      tally.cacheWrite += res.usage.cacheWriteTokens;
      tally.output += res.usage.outputTokens;
      tally.stopReason = res.stopReason;

      if (res.stopReason === "end_turn") {
        const text = res.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n")
          .trim()
          .slice(0, AI_REPLY_MAX_CHARS);
        const reply = replySent ? "" : text;
        const status = await finish(deps, job, runId, tally, {
          status: reply || replySent ? "replied" : "silent",
          reply: reply || null,
          pause: null,
          errorCode: null,
        });
        return { kind: "done", status, runId };
      }
      if (res.stopReason !== "tool_use") break;

      request.messages.push({ role: "assistant", content: res.content, raw: res.raw });
      const results: AssistantToolResultBlock[] = [];
      let previousToolFailed = false;
      for (const block of res.content) {
        if (block.type !== "tool_use") continue;
        const r = await tx(deps, job.restaurantId, (t) =>
          runAiTool(t, deps, { ...scope, previousToolFailed }, block.name, block.input),
        );
        if (!r.ok) previousToolFailed = true;
        tally.tools.push({ name: block.name, ok: r.ok, error_code: r.errorCode });
        if (r.silencesReply === true) replySent = true;
        results.push({ type: "tool_result", toolUseId: block.id, content: r.content, isError: !r.ok });
      }
      request.messages.push({ role: "user", content: results });
    }
    const status = await finish(deps, job, runId, tally, {
      status: "stopped",
      reply: null,
      pause: "model",
      errorCode: null,
    });
    return { kind: "done", status, runId };
  } catch (error) {
    // A worker shutdown is not the turn's fault: retry it, with no pause. The budget wins when both fired.
    const shutdown = signals.shutdown?.aborted === true && signals.budget?.aborted !== true;
    const code = shutdown ? "shutdown" : error instanceof AssistantModelError ? error.code : "internal_error";
    const retryable = shutdown || (error instanceof AssistantModelError && error.retryable);
    await finish(deps, job, runId, tally, {
      status: "failed",
      reply: null,
      pause: retryable ? null : "model",
      errorCode: code,
    });
    if (retryable) return { kind: "retry", errorCode: code, runId };
    return { kind: "done", status: "failed", runId };
  } finally {
    await typing;
  }
}
