// Bot Runtime — Telegram (and Max stub) webhook executor.
//
// Routes:
//   POST /functions/v1/bot-runtime/tg/:botId?secret=...   Telegram webhook
//   POST /functions/v1/bot-runtime/mx/:botId?secret=...   Max (stub)
//
// Pipeline:
//   1. Look up bots row by id, validate webhook_secret.
//   2. Decrypt bot_token, load flow.nodes & flow.edges.
//   3. Find the right trigger node for the incoming update.
//   4. Walk the graph: send messages, attach keyboards, branch on conditions,
//      call APIs. Persist (current_node_id, variables) in bot_sessions.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { decryptToken } from "../_shared/crypto.ts";
import { evalExpr, type ExprContext } from "./expr.ts";
import {
  renderTemplate,
  extractPlaceholders,
  findMissingPlaceholders,
  buildSystemContext,
  type TemplateContext,
} from "../_shared/template.ts";
import {
  evaluateCondition,
  tryParseCondition,
  type EvalSubResult,
} from "../_shared/condition-eval.ts";
import { handleAdminCommand } from "./admin.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TG_API = "https://api.telegram.org";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface FlowNode {
  id: string;
  type?: string;
  data?: {
    kind?: string;
    title?: string;
    preview?: string;
    params?: Record<string, unknown>;
  };
}
interface FlowEdge { id: string; source: string; target: string; sourceHandle?: string }
interface Bot {
  id: string;
  flow_id: string;
  platform: string;
  bot_token_encrypted: string;
  webhook_secret: string;
  status: string;
  bot_username?: string | null;
  owner_tg_user_id?: string | null;
}
interface Flow { id: string; slug?: string; nodes: FlowNode[]; edges: FlowEdge[] }

// --- helpers -------------------------------------------------------------

function db() {
  return createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
}

async function logEvent(
  botId: string,
  chatId: string | null,
  type: string,
  nodeId: string | null,
  payload: unknown,
) {
  try {
    await db().from("bot_events").insert({
      bot_id: botId,
      chat_id: chatId,
      event_type: type,
      node_id: nodeId,
      payload: payload as never,
    });
  } catch {
    /* swallow logging errors */
  }
}

function buildTplCtx(ctx: RunCtx): TemplateContext {
  return {
    user: ctx.user as TemplateContext["user"],
    var: ctx.variables as Record<string, unknown>,
    user_var: ctx.userVars as Record<string, unknown>,
    text: ctx.text,
    system: buildSystemContext(ctx.bot.bot_username ?? undefined),
    webapp: ctx.webapp,
  };
}

async function interpolateAndLog(
  tpl: string,
  ctx: RunCtx,
  nodeId: string,
): Promise<string> {
  const tplCtx = buildTplCtx(ctx);
  const used = extractPlaceholders(tpl);
  if (used.length > 0) {
    const missing = findMissingPlaceholders(tpl, tplCtx);
    await logEvent(ctx.bot.id, ctx.chatId, "template_rendered", nodeId, {
      node_id: nodeId,
      used_vars: used,
      missing_vars: missing,
    });
  }
  return renderTemplate(tpl, tplCtx);
}

function parseButtons(raw: unknown): Array<{ label: string; action: string }> {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((b: any) => ({
        label: String(b?.label ?? b?.text ?? b?.title ?? "").trim(),
        action: String(b?.action ?? b?.callback_data ?? b?.value ?? b?.label ?? "").trim(),
      }))
      .filter((b) => b.label);
  }
  const s = String(raw);
  if (s.trim().startsWith("[")) {
    try { return parseButtons(JSON.parse(s)); } catch { /* fallthrough */ }
  }
  return s
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [label, action] = line.split("|").map((p) => p.trim());
      return { label, action: action || label };
    });
}

// --- Telegram adapter ---------------------------------------------------

async function tgCall(token: string, method: string, body: Record<string, unknown>) {
  const res = await fetch(`${TG_API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

interface OutgoingKeyboard {
  inline?: Array<{ label: string; action: string }>;
  reply?: Array<{ label: string; action: string }>;
}

function miniAppUrl(ctx: RunCtx) {
  const baseUrl = Deno.env.get("PUBLIC_BASE_URL") ?? "https://anvil-forge-sync.lovable.app";
  return `${baseUrl}/m/${encodeURIComponent(ctx.flow.slug ?? ctx.flow.id)}`;
}

function buildReplyMarkup(kb: OutgoingKeyboard | undefined, ctx?: RunCtx) {
  if (!kb) return undefined;
  if (kb.inline?.length) {
    // If any button opens a Mini App AND the flow listens for webapp_data,
    // we must promote that button to a *reply* keyboard button — sendData()
    // only works from reply keyboard, never from inline keyboard.
    const hasMiniApp = kb.inline.some((b) => b.action === "open_miniapp");
    const expectsWebappData =
      !!ctx && ctx.flow.nodes.some((n) => n.data?.kind === "trigger.webapp_data");
    if (hasMiniApp && expectsWebappData && ctx) {
      const url = miniAppUrl(ctx);
      const miniBtn = kb.inline.find((b) => b.action === "open_miniapp")!;
      ctx.nextReplyKeyboardLabels = [miniBtn.label];
      return {
        keyboard: [[{ text: miniBtn.label, web_app: { url } }]],
        resize_keyboard: true,
        one_time_keyboard: false,
      };
    }
    return {
      inline_keyboard: kb.inline.map((b) => [
        b.action === "open_miniapp" && ctx
          ? { text: b.label, web_app: { url: miniAppUrl(ctx) } }
          : { text: b.label, callback_data: b.action.slice(0, 64) },
      ]),
    };
  }
  if (kb.reply?.length) {
    return {
      keyboard: kb.reply.map((b) => [{ text: b.label }]),
      resize_keyboard: true,
    };
  }
  return undefined;
}

// --- interpreter --------------------------------------------------------

interface RunCtx {
  bot: Bot;
  token: string;
  flow: Flow;
  chatId: string;
  variables: Record<string, unknown>;
  /** Per-Telegram-user persistent vars, loaded from bot_user_state at turn
   *  start and flushed back at turn end if userVarsDirty is true. Powers
   *  {user_var.X} in templates and the action.set_user_var node. */
  userVars: Record<string, unknown>;
  userVarsDirty: boolean;
  user: Record<string, unknown>;
  text: string;
  callbackMessageId?: string;
  pendingKeyboard?: OutgoingKeyboard;
  /** Labels of the last reply keyboard shown to this user (persisted across turns). */
  replyKeyboardLabels: string[];
  /** Mutated by keyboard.reply nodes during this turn; flushed to session at the end. */
  nextReplyKeyboardLabels: string[];
  /** action.input node ids visited in this turn (for re-entry detection). */
  visitedInputs: Set<string>;
  /** Per-input re-entry count in this turn (loop guard). */
  reentryCount: Map<string, number>;
  /**
   * Parsed Telegram.WebApp.sendData payload from a Mini App, if the
   * current turn was triggered by `trigger.webapp_data`. Exposed to
   * templates as {webapp.action}, {webapp.total}, {webapp.items_summary},
   * {webapp.count}, {webapp.currency}, {webapp.raw}. Absent on regular
   * command/message/callback turns.
   */
  webapp?: {
    action?: string;
    total?: string;
    currency?: string;
    count?: string;
    items_summary?: string;
    raw?: string;
  };
}

function findNode(flow: Flow, id: string | null | undefined): FlowNode | undefined {
  if (!id) return undefined;
  return flow.nodes.find((n) => n.id === id);
}

function nextEdges(flow: Flow, fromId: string, handle?: string): FlowEdge[] {
  return flow.edges.filter(
    (e) => e.source === fromId && (handle ? e.sourceHandle === handle : true),
  );
}

/**
 * Parse the JSON inside Telegram message.web_app_data.data. Returns null if
 * the input is missing or not valid JSON. Mini App contract (set in
 * DynamicMiniApp.submitCart) is `{action, items[], total, currency}`.
 */
function parseWebAppData(message: any): {
  action?: string;
  total?: number | string;
  currency?: string;
  items?: Array<{ title?: string; price?: number; qty?: number }>;
} | null {
  const raw = message?.web_app_data?.data;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Pre-format a WebApp payload into the slots exposed to templates. Returns
 * `null` if there's nothing to expose. `items_summary` collapses items into
 * a human string: "Latte × 2, Raf × 1". `count` is line-items, NOT total qty.
 */
function buildWebappCtx(payload: ReturnType<typeof parseWebAppData>): RunCtx["webapp"] | undefined {
  if (!payload) return undefined;
  const items = Array.isArray(payload.items) ? payload.items : [];
  const summary = items
    .filter((i) => i && typeof i.title === "string")
    .map((i) => `${i.title} × ${i.qty ?? 1}`)
    .join(", ");
  return {
    action: typeof payload.action === "string" ? payload.action : undefined,
    total: payload.total != null ? String(payload.total) : undefined,
    currency: typeof payload.currency === "string" ? payload.currency : undefined,
    count: String(items.length),
    items_summary: summary || undefined,
    raw: JSON.stringify(payload),
  };
}

function pickTrigger(flow: Flow, update: any): FlowNode | undefined {
  const message = update.message;
  const callback = update.callback_query;
  const webappPayload = parseWebAppData(message);

  for (const n of flow.nodes) {
    const kind = n.data?.kind;
    const params = (n.data?.params ?? {}) as Record<string, any>;
    if (kind === "trigger.command" && message?.text) {
      const cmd = String(params.command ?? "/start").trim();
      if (message.text.split(/\s+/)[0] === cmd) return n;
    }
    if (kind === "trigger.message" && message?.text) {
      const match = String(params.match ?? "").trim();
      if (!match) return n;
      if (match.startsWith("/") && match.endsWith("/")) {
        try { if (new RegExp(match.slice(1, -1)).test(message.text)) return n; } catch { /* */ }
      } else if (message.text.includes(match)) {
        return n;
      }
    }
    if (kind === "trigger.callback" && callback?.data) {
      if (!params.data || callback.data === params.data) return n;
    }
    if (kind === "trigger.webapp_data" && webappPayload) {
      // Match by the `action` field inside the payload. Empty params.action
      // means "catch any webapp_data event" — useful for a single shared
      // handler in MVPs.
      const want = String(params.action ?? "").trim();
      if (!want || webappPayload.action === want) return n;
    }
  }
  // Fallback: any trigger.command on /start
  if (message?.text?.startsWith("/start")) {
    return flow.nodes.find((n) => n.data?.kind === "trigger.command");
  }
  return undefined;
}

async function executeFrom(ctx: RunCtx, startId: string, depth = 0): Promise<string | null> {
  let currentId: string | null = startId;
  let lastVisited: string | null = startId;
  // Hard cap to avoid runaway loops.
  for (let step = 0; step < 50 && currentId; step++) {
    const node = findNode(ctx.flow, currentId);
    if (!node) break;
    lastVisited = node.id;
    const next = await runNode(ctx, node);
    if (next === "PAUSE") return node.id;
    currentId = next;
  }
  return lastVisited;
}

/**
 * If `node` has an outgoing edge to a keyboard.* node, render its buttons
 * with the current template context and return them. Used so message.* nodes
 * attach the adjacent keyboard to their own send call instead of relying on
 * a separate auto-walk step (which used to cause infinite loops).
 */
function lookaheadKeyboard(
  ctx: RunCtx,
  node: FlowNode,
): { kb: OutgoingKeyboard } | null {
  const edges = nextEdges(ctx.flow, node.id);
  for (const e of edges) {
    const tgt = findNode(ctx.flow, e.target);
    const k = tgt?.data?.kind;
    if (k !== "keyboard.inline" && k !== "keyboard.reply") continue;
    const tplCtx = buildTplCtx(ctx);
    const raw = (tgt!.data!.params as Record<string, any> | undefined)?.buttons;
    const buttons = parseButtons(raw).map((b) => ({
      label: renderTemplate(b.label, tplCtx),
      action: renderTemplate(b.action, tplCtx),
    }));
    if (k === "keyboard.inline") return { kb: { inline: buttons } };
    return { kb: { reply: buttons } };
  }
  return null;
}

async function runNode(ctx: RunCtx, node: FlowNode): Promise<string | null | "PAUSE"> {
  const kind = node.data?.kind ?? "";
  const params = (node.data?.params ?? {}) as Record<string, any>;
  const exprCtx: ExprContext = { var: ctx.variables as any, user: ctx.user as any, text: ctx.text };

  await logEvent(ctx.bot.id, ctx.chatId, "node_visited", node.id, { kind });

  const goNext = (handle?: string): string | null => {
    const edges = nextEdges(ctx.flow, node.id, handle);
    return edges[0]?.target ?? null;
  };

  const sendAndLog = async (method: string, body: Record<string, unknown>) => {
    const res = await tgCall(ctx.token, method, body);
    if (res?.ok) {
      await logEvent(ctx.bot.id, ctx.chatId, "message_sent", node.id, { method });
    } else {
      await logEvent(ctx.bot.id, ctx.chatId, "telegram_error", node.id, { method, response: res });
    }
    return res;
  };

  switch (kind) {
    case "trigger.command":
    case "trigger.message":
    case "trigger.callback":
      return goNext();

    case "message.text": {
      const text = await interpolateAndLog(
        String(params.text ?? node.data?.preview ?? ""),
        ctx,
        node.id,
      );
      const adj = lookaheadKeyboard(ctx, node);
      const reply_markup =
        buildReplyMarkup(adj?.kb, ctx) ?? buildReplyMarkup(ctx.pendingKeyboard, ctx);
      ctx.pendingKeyboard = undefined;
      if (adj?.kb?.reply) {
        ctx.nextReplyKeyboardLabels = adj.kb.reply.map((b) => b.label);
      }
      const sent = await sendAndLog("sendMessage", { chat_id: ctx.chatId, text, reply_markup });
      if (params.bindFormConfirmation === "true") {
        const messageId = sent?.ok ? sent.result?.message_id : null;
        delete ctx.variables.__form_confirmation_message;
        if (messageId != null) ctx.variables.__form_confirmation_message = String(messageId);
      }
      // If we attached a keyboard via lookahead, this turn ends here —
      // the user must tap a button (handled by trigger.callback / synthetic
      // callback for reply keyboards) to advance the flow.
      return adj ? null : goNext();
    }

    case "message.photo": {
      const caption = await interpolateAndLog(String(params.caption ?? ""), ctx, node.id);
      const photo = String(params.url ?? params.photo ?? "");
      const adj = lookaheadKeyboard(ctx, node);
      if (photo) {
        const reply_markup =
          buildReplyMarkup(adj?.kb, ctx) ?? buildReplyMarkup(ctx.pendingKeyboard, ctx);
        ctx.pendingKeyboard = undefined;
        if (adj?.kb?.reply) {
          ctx.nextReplyKeyboardLabels = adj.kb.reply.map((b) => b.label);
        }
        await sendAndLog("sendPhoto", { chat_id: ctx.chatId, photo, caption, reply_markup });
      }
      return adj ? null : goNext();
    }

    case "message.document": {
      const document = String(params.url ?? params.document ?? "");
      if (document) {
        await sendAndLog("sendDocument", { chat_id: ctx.chatId, document });
      }
      return goNext();
    }

    case "keyboard.inline":
    case "keyboard.reply":
      // Terminal: keyboards are attached to the preceding message via
      // lookahead. Reaching one stand-alone means the flow ends here and we
      // wait for a user tap (routed back in via trigger.callback).
      return null;

    case "logic.condition": {
      let result = false;
      let usedStructured = false;
      const subResults: EvalSubResult[] = [];

      const cond = tryParseCondition(String(params.condition ?? ""));
      if (cond) {
        usedStructured = true;
        try {
          result = evaluateCondition(cond, buildTplCtx(ctx) as never, subResults);
        } catch (err) {
          await logEvent(ctx.bot.id, ctx.chatId, "condition.error", node.id, { err: String(err) });
          result = false;
        }
      } else {
        // Legacy fallback — old `expression` string via expr.ts.
        try {
          result = !!evalExpr(String(params.expression ?? params.expr ?? "false"), exprCtx);
        } catch (err) {
          await logEvent(ctx.bot.id, ctx.chatId, "expr.error", node.id, { err: String(err) });
          result = false;
        }
      }

      const handle = result ? "true" : "false";
      // Prefer edge with matching sourceHandle; fallback to params.trueBranch/falseBranch;
      // last resort — any outgoing edge.
      let next: string | null = null;
      const handleEdges = nextEdges(ctx.flow, node.id, handle);
      if (handleEdges[0]) next = handleEdges[0].target;
      if (!next) {
        const fb = result ? params.trueBranch : params.falseBranch;
        if (fb && findNode(ctx.flow, String(fb))) next = String(fb);
      }
      if (!next) {
        const any = nextEdges(ctx.flow, node.id);
        next = any[0]?.target ?? null;
      }

      await logEvent(ctx.bot.id, ctx.chatId, "condition_evaluated", node.id, {
        node_id: node.id,
        result,
        branch_taken: next ? handle : "none",
        structured: usedStructured,
        sub_results: subResults,
      });

      return next;
    }

    case "action.api": {
      try {
        const url = await interpolateAndLog(String(params.url ?? ""), ctx, node.id);
        const method = String(params.method ?? "GET").toUpperCase();
        const body = params.body
          ? await interpolateAndLog(String(params.body), ctx, node.id)
          : undefined;
        const res = await fetch(url, {
          method,
          headers: { "Content-Type": "application/json" },
          body: method === "GET" || !body ? undefined : body,
        });
        const json = await res.json().catch(() => null);
        ctx.variables.last_api_response = json ?? null;
      } catch (err) {
        await logEvent(ctx.bot.id, ctx.chatId, "api.error", node.id, { err: String(err) });
        ctx.variables.last_api_response = null;
      }
      return goNext();
    }

    case "action.set_var": {
      const variable = String(params.variable ?? "").trim();
      if (!variable) return goNext();
      const rendered = await interpolateAndLog(String(params.value ?? ""), ctx, node.id);
      ctx.variables[variable] = rendered;
      await logEvent(ctx.bot.id, ctx.chatId, "variable_set", node.id, {
        variable,
        scope: params.scope ?? "session",
        value_length: rendered.length,
      });
      return goNext();
    }

    case "action.set_user_var": {
      // Per-user persistent variable. Same shape as set_var, but writes into
      // ctx.userVars instead of ctx.variables — these get saved to
      // bot_user_state at end of turn and reload next time the same tg user
      // talks to the same bot. Used for personal-cabinet fields: name, phone,
      // loyalty tier, last_order_total, etc.
      const variable = String(params.variable ?? "").trim();
      if (!variable) return goNext();
      const rendered = await interpolateAndLog(String(params.value ?? ""), ctx, node.id);
      ctx.userVars[variable] = rendered;
      ctx.userVarsDirty = true;
      await logEvent(ctx.bot.id, ctx.chatId, "user_variable_set", node.id, {
        variable,
        tg_user_id: String(ctx.user.id ?? ""),
        value_length: rendered.length,
      });
      return goNext();
    }

    case "action.save_submission": {
      // Pipe collected user data into the CRM Inbox (bot_submissions).
      // params.kind: lead/booking/order/feedback/custom
      // params.fields: multiline "Label={template}" lines — rendered with the
      //   normal template engine so {user_var.X}, {var.X}, {text}, {first_name}
      //   all work out of the box.
      const kind = String(params.kind ?? "lead").trim() || "lead";
      const fieldsRaw = String(params.fields ?? "").trim();
      const payload: Record<string, string> = {};
      const resultVariable = String(params.resultVariable ?? "").trim();
      const confirmationOnce = params.confirmationOnce === "true";
      if (resultVariable) ctx.variables[resultVariable] = "error";
      if (confirmationOnce && !ctx.callbackMessageId) return goNext();
      if (fieldsRaw) {
        for (const line of fieldsRaw.split(/\r?\n/)) {
          const idx = line.indexOf("=");
          if (idx <= 0) continue;
          const label = line.slice(0, idx).trim();
          const tpl = line.slice(idx + 1);
          if (!label) continue;
          payload[label] = await interpolateAndLog(tpl, ctx, node.id);
        }
      }
      // Always also dump full user_var snapshot for traceability.
      payload.__user_vars = JSON.parse(JSON.stringify(ctx.userVars ?? {}));
      try {
        const { data: flowRow } = await db()
          .from("flows").select("owner_id").eq("id", ctx.bot.flow_id).maybeSingle();
        const row = {
          bot_id: ctx.bot.id,
          flow_id: ctx.bot.flow_id,
          owner_id: flowRow?.owner_id ?? null,
          tg_user_id: String(ctx.user.id ?? ""),
          tg_chat_id: ctx.chatId,
          tg_username: (ctx.user.username as string) ?? null,
          tg_user_full_name:
            [ctx.user.first_name, ctx.user.last_name].filter(Boolean).join(" ") || null,
          kind,
          status: "new",
          payload: payload as never,
          source_node_id: node.id,
        };
        const submissions = db().from("bot_submissions");
        const result = confirmationOnce
          ? await submissions.upsert(
              { ...row, submission_key: `${ctx.chatId}:${ctx.callbackMessageId}` },
              { onConflict: "bot_id,submission_key", ignoreDuplicates: true },
            ).select("id")
          : await submissions.insert(row);
        const { error } = result;
        if (error) {
          await logEvent(ctx.bot.id, ctx.chatId, "submission.error", node.id, { err: error.message });
        } else if (confirmationOnce && !result.data?.length) {
          if (resultVariable) ctx.variables[resultVariable] = "duplicate";
        } else {
          if (resultVariable) ctx.variables[resultVariable] = "saved";
          await logEvent(ctx.bot.id, ctx.chatId, "submission.saved", node.id, { kind, keys: Object.keys(payload) });
        }
      } catch (err) {
        await logEvent(ctx.bot.id, ctx.chatId, "submission.error", node.id, { err: String(err) });
      }
      return goNext();
    }

    case "action.notify_admin": {
      // Broadcast a templated message to all configured admin chats for this bot.
      const tpl = String(params.text ?? "").trim();
      if (!tpl) return goNext();
      const text = await interpolateAndLog(tpl, ctx, node.id);
      const parseMode = String(params.parseMode ?? "None");
      try {
        const { data: admins } = await db()
          .from("bot_admin_chats").select("tg_chat_id").eq("bot_id", ctx.bot.id);
        const targets = new Set((admins ?? []).map((a) => String(a.tg_chat_id)).filter(Boolean));
        if (params.includeOwner === "true" && ctx.bot.owner_tg_user_id) {
          targets.add(String(ctx.bot.owner_tg_user_id));
        }
        if (targets.size === 0) {
          await logEvent(ctx.bot.id, ctx.chatId, "notify_admin.no_targets", node.id, {});
        }
        for (const chat_id of targets) {
          const body: Record<string, unknown> = { chat_id, text };
          if (parseMode === "HTML" || parseMode === "MarkdownV2") body.parse_mode = parseMode;
          await tgCall(ctx.token, "sendMessage", body);
        }
        await logEvent(ctx.bot.id, ctx.chatId, "notify_admin.sent", node.id, {
          target_count: targets.size,
        });
      } catch (err) {
        await logEvent(ctx.bot.id, ctx.chatId, "notify_admin.error", node.id, { err: String(err) });
      }
      return goNext();
    }

    case "action.input": {
      const variable = String(params.variable ?? "").trim();
      const awaitingFlag = `__awaiting_${node.id}`;
      const awaiting = !!ctx.variables[awaitingFlag];
      const alreadyVisitedThisTurn = ctx.visitedInputs.has(node.id);
      ctx.visitedInputs.add(node.id);

      const isResuming = awaiting && !!ctx.text && !alreadyVisitedThisTurn;
      const isReEntry = awaiting && (alreadyVisitedThisTurn || !ctx.text);

      if (isResuming) {
        const validation = String(params.validation ?? "").trim();
        if (validation) {
          try {
            if (!new RegExp(validation).test(ctx.text)) {
              const errMsg = await interpolateAndLog(
                String(params.errorMessage ?? "Invalid input, try again"),
                ctx,
                node.id,
              );
              await sendAndLog("sendMessage", { chat_id: ctx.chatId, text: errMsg });
              return "PAUSE";
            }
          } catch { /* bad regex — accept */ }
        }
        if (variable) ctx.variables[variable] = ctx.text;
        delete ctx.variables[awaitingFlag];
        await logEvent(ctx.bot.id, ctx.chatId, "input_received", node.id, { variable });
        return goNext();
      }

      if (isReEntry) {
        const count = (ctx.reentryCount.get(node.id) ?? 0) + 1;
        ctx.reentryCount.set(node.id, count);
        if (count > 2) {
          await logEvent(ctx.bot.id, ctx.chatId, "input_reentry_loop", node.id, { count });
          return "PAUSE";
        }
        await logEvent(ctx.bot.id, ctx.chatId, "input_reentry", node.id, { reason: "no_new_text" });
        const prompt = await interpolateAndLog(String(params.prompt ?? ""), ctx, node.id);
        if (prompt) await sendAndLog("sendMessage", { chat_id: ctx.chatId, text: prompt });
        ctx.variables[awaitingFlag] = true;
        return "PAUSE";
      }

      // FRESH ENTRY
      const prompt = await interpolateAndLog(String(params.prompt ?? ""), ctx, node.id);
      if (prompt) await sendAndLog("sendMessage", { chat_id: ctx.chatId, text: prompt });
      ctx.variables[awaitingFlag] = true;
      return "PAUSE";
    }

    case "miniapp.screen": {
      const url = String(params.url ?? miniAppUrl(ctx));
      const text = await interpolateAndLog(
        String(params.text ?? "Откройте Mini App, чтобы продолжить."),
        ctx,
        node.id,
      );
      const buttonLabel = String(params.button_label ?? "Открыть Mini App");
      // CRITICAL: Telegram.WebApp.sendData() ONLY works when the Mini App is
      // launched from a *reply* KeyboardButton with `web_app`. From inline
      // keyboard / menu button / direct link, sendData is silently dropped
      // and the bot never receives `web_app_data`. So if this flow listens
      // for trigger.webapp_data, we MUST use a reply keyboard button.
      const expectsWebappData = ctx.flow.nodes.some(
        (n) => n.data?.kind === "trigger.webapp_data",
      );
      const reply_markup = expectsWebappData
        ? {
            keyboard: [[{ text: buttonLabel, web_app: { url } }]],
            resize_keyboard: true,
            one_time_keyboard: false,
          }
        : { inline_keyboard: [[{ text: buttonLabel, web_app: { url } }]] };
      await sendAndLog("sendMessage", {
        chat_id: ctx.chatId,
        text,
        reply_markup,
      });
      // Track that we shifted to a reply keyboard so future turns know.
      if (expectsWebappData) {
        ctx.nextReplyKeyboardLabels = [buttonLabel];
      }
      return null;
    }

    default:
      // Unknown / unsupported nodes — just walk through.
      return goNext();
  }
}

// --- HTTP entry point ---------------------------------------------------

async function handleTelegram(botId: string, secret: string | null, update: any) {
  const supa = db();
  const { data: bot } = await supa.from("bots").select("*").eq("id", botId).maybeSingle();
  if (!bot) return new Response("bot not found", { status: 404 });
  if (!secret || secret !== bot.webhook_secret) return new Response("bad secret", { status: 401 });
  if (bot.status === "paused") return new Response("paused", { status: 200 });

  const { data: flowRow } = await supa.from("flows").select("id, slug, nodes, edges").eq("id", bot.flow_id).maybeSingle();
  if (!flowRow) {
    await supa.from("bots").update({ status: "error", last_error: "flow missing" }).eq("id", botId);
    return new Response("flow missing", { status: 200 });
  }
  const flow: Flow = { id: flowRow.id, slug: flowRow.slug, nodes: flowRow.nodes ?? [], edges: flowRow.edges ?? [] };

  const message = update.message;
  const callback = update.callback_query;
  const chatRaw = message?.chat?.id ?? callback?.message?.chat?.id;
  if (!chatRaw) return new Response("ok", { status: 200 });
  const chatId = String(chatRaw);
  const fromUser = message?.from ?? callback?.from ?? {};
  const text = message?.text ?? callback?.data ?? "";

  await logEvent(botId, chatId, "message_received", null, {
    kind: callback ? "callback_query" : "message",
    text,
    from: { id: fromUser.id, username: fromUser.username },
  });

  let token: string;
  try {
    token = await decryptToken(bot.bot_token_encrypted);
  } catch (err) {
    await logEvent(botId, chatId, "decrypt.error", null, { err: String(err) });
    return new Response("decrypt failed", { status: 500 });
  }

  // Admin router: intercept owner commands (/admin, /leads, /broadcast, /content,
  // /set, /stats, /clients, /help_admin) BEFORE running the user's flow. The
  // owner is identified by bots.owner_tg_username/owner_tg_user_id.
  if (message?.text && !callback) {
    try {
      const handled = await handleAdminCommand(
        supa,
        {
          id: bot.id,
          flow_id: bot.flow_id,
          owner_tg_username: (bot as any).owner_tg_username ?? null,
          owner_tg_user_id: (bot as any).owner_tg_user_id ?? null,
        },
        token,
        chatId,
        fromUser,
        message.text,
      );
      if (handled) {
        await logEvent(botId, chatId, "admin.command", null, { text: message.text });
        return new Response("ok", { status: 200 });
      }
    } catch (err) {
      await logEvent(botId, chatId, "admin.error", null, { err: String(err) });
    }
  }

  // Load or create session
  const { data: existing } = await supa
    .from("bot_sessions")
    .select("*")
    .eq("bot_id", botId)
    .eq("chat_id", chatId)
    .maybeSingle();

  const sessionVars: Record<string, unknown> = (existing?.variables as any) ?? {};
  // Merge bot-wide globals (editable by admin in cabinet) under session vars.
  // Session-level writes via action.set_variable still win over globals.
  const globals: Record<string, unknown> = {};
  try {
    const { data: globalRows } = await supa
      .from("bot_globals")
      .select("key, value")
      .eq("bot_id", botId);
    for (const row of globalRows ?? []) {
      const v = (row as any).value;
      // value is jsonb — unwrap primitive scalars stored as JSON.
      globals[(row as any).key] =
        v && typeof v === "object" && "v" in v && Object.keys(v).length === 1 ? (v as any).v : v;
    }
  } catch { /* ignore global-load failures */ }
  const variables: Record<string, unknown> = { ...globals, ...sessionVars };

  // Load per-Telegram-user persistent state. Keyed on (bot_id, tg_user_id),
  // independent of chat_id — so a user in a group still sees their own
  // profile, and a user who switches chats with the same bot keeps theirs.
  // Missing row means "first time we see this user"; we don't insert until
  // the turn actually writes something (userVarsDirty).
  const tgUserId = String(fromUser.id ?? "");
  let userVars: Record<string, unknown> = {};
  if (tgUserId) {
    const { data: userRow } = await supa
      .from("bot_user_state")
      .select("vars")
      .eq("bot_id", botId)
      .eq("tg_user_id", tgUserId)
      .maybeSingle();
    if (userRow?.vars && typeof userRow.vars === "object") {
      userVars = userRow.vars as Record<string, unknown>;
    }
  }
  const replyKeyboardLabels: string[] = Array.isArray(existing?.last_reply_keyboard)
    ? (existing!.last_reply_keyboard as string[]).map(String)
    : [];

  // Reply-keyboard handling: Telegram sends a tap on a reply-button as a plain
  // text message indistinguishable from free input. If the incoming text exactly
  // matches one of the labels we showed last, synthesize a callback_query so
  // trigger.callback nodes can react to it like an inline button.
  let effectiveUpdate = update;
  let effectiveText = text;
  if (message?.text && !callback && replyKeyboardLabels.includes(message.text)) {
    effectiveUpdate = {
      ...update,
      callback_query: {
        id: `synthetic-${Date.now()}`,
        from: message.from,
        message: { chat: message.chat },
        data: message.text,
      },
    };
    effectiveText = message.text;
  }

  const ctx: RunCtx = {
    bot: bot as Bot,
    token,
    flow,
    chatId,
    variables,
    userVars,
    userVarsDirty: false,
    user: {
      id: fromUser.id,
      first_name: fromUser.first_name,
      last_name: fromUser.last_name,
      username: fromUser.username,
    },
    text: effectiveText,
    callbackMessageId: callback?.message?.message_id == null ? undefined : String(callback.message.message_id),
    replyKeyboardLabels,
    nextReplyKeyboardLabels: replyKeyboardLabels, // carry forward unless overwritten
    visitedInputs: new Set<string>(),
    reentryCount: new Map<string, number>(),
  };

  // Decide entry point:
  // - If new update matches a trigger → restart from that trigger.
  // - Otherwise resume from existing current_node_id (acknowledge user input).
  let startId: string | undefined;
  const trig = pickTrigger(flow, effectiveUpdate);
  if (trig) {
    const triggerParams = trig.data?.params;
    const isFormConfirmation = triggerParams?.requireFormConfirmation === "true";
    if (callback?.id && (isFormConfirmation || triggerParams?.resetForm === "true")) {
      // A failure to dismiss Telegram's button spinner must not prevent processing.
      await tgCall(ctx.token, "answerCallbackQuery", { callback_query_id: callback.id }).catch(() => undefined);
    }
    if (isFormConfirmation &&
        (!ctx.callbackMessageId || ctx.callbackMessageId !== ctx.variables.__form_confirmation_message)) {
      return new Response("ok", { status: 200 });
    }
    if (triggerParams?.resetForm === "true") {
      delete ctx.variables.__form_confirmation_message;
      for (const key of Object.keys(ctx.variables)) {
        if (key.startsWith("__awaiting_") || key.startsWith("form_field_")) delete ctx.variables[key];
      }
    }
    startId = trig.id;
    // If we matched a webapp_data trigger, populate ctx.webapp so message.text
    // nodes downstream can use {webapp.total}, {webapp.items_summary}, etc.
    if (trig.data?.kind === "trigger.webapp_data") {
      const payload = parseWebAppData(effectiveUpdate.message);
      ctx.webapp = buildWebappCtx(payload);
    }
  } else if (existing?.current_node_id) {
    const cur = findNode(flow, existing.current_node_id);
    if (cur?.data?.kind === "action.input") {
      // Resume by re-running the input node so it consumes the user's reply.
      startId = cur.id;
    } else {
      const nx = nextEdges(flow, existing.current_node_id);
      startId = nx[0]?.target;
    }
  }

  if (!startId) {
    await logEvent(botId, chatId, "no_match", null, { text: effectiveText });
    return new Response("ok", { status: 200 });
  }

  const lastNode = await executeFrom(ctx, startId);

  await supa.from("bot_sessions").upsert({
    bot_id: botId,
    chat_id: chatId,
    current_node_id: lastNode,
    variables: ctx.variables as never,
    last_reply_keyboard: ctx.nextReplyKeyboardLabels as never,
    last_seen_at: new Date().toISOString(),
  });

  // Persist per-user vars only if this turn actually changed them. Avoids
  // an upsert on every Telegram update for users whose flow doesn't use
  // action.set_user_var at all.
  if (ctx.userVarsDirty && tgUserId) {
    await supa.from("bot_user_state").upsert({
      bot_id: botId,
      tg_user_id: tgUserId,
      vars: ctx.userVars as never,
      updated_at: new Date().toISOString(),
    });
  }

  // Always answer callback queries to dismiss the loading spinner in TG client.
  if (callback?.id) {
    await tgCall(token, "answerCallbackQuery", { callback_query_id: callback.id });
  }

  return new Response("ok", { status: 200 });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const url = new URL(req.url);
  // Path looks like: /bot-runtime/tg/<botId>  or  /functions/v1/bot-runtime/tg/<botId>
  const parts = url.pathname.split("/").filter(Boolean);
  const idx = parts.indexOf("bot-runtime");
  if (idx === -1 || parts.length < idx + 3) {
    return new Response("not found", { status: 404, headers: corsHeaders });
  }
  const platform = parts[idx + 1];
  const botId = parts[idx + 2];
  const secret = url.searchParams.get("secret");

  let body: any = null;
  try { body = await req.json(); } catch { body = null; }

  try {
    if (platform === "tg") return await handleTelegram(botId, secret, body ?? {});
    if (platform === "mx") {
      // Max stub — log incoming, ack 200. Full adapter to come.
      await logEvent(botId, null, "max.stub", null, body);
      return new Response("ok", { status: 200, headers: corsHeaders });
    }
    return new Response("unknown platform", { status: 404, headers: corsHeaders });
  } catch (err) {
    await logEvent(botId, null, "runtime.error", null, { err: String(err) });
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
