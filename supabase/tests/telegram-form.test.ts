import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { analyzeTelegramForm } from "../functions/architect-chat/form-analysis";
import { lintFlow } from "../../src/lib/flow-linter";
import {
  compileTelegramForm,
  parseFormAnalysis,
  type FormBrief,
} from "../functions/_shared/telegram-form";

const brief: FormBrief = {
  title: "Заявка на цементирование СТС",
  welcome: "Оставьте заявку на цементирование.",
  startButton: "Оставить заявку",
  review: "Проверьте данные",
  confirmButton: "Отправить",
  cancelButton: "Отменить",
  success: "Заявка принята.",
  cancelled: "Заявка отменена.",
  notify: true,
  fields: [
    {
      label: "Месторождение",
      prompt: "Укажите месторождение.",
      format: "text",
      invalid: "Введите название.",
    },
    {
      label: "Скважина",
      prompt: "Укажите скважину.",
      format: "text",
      invalid: "Введите номер скважины.",
    },
    {
      label: "Диаметр колонны, мм",
      prompt: "Укажите диаметр в мм.",
      format: "number",
      invalid: "Введите число.",
    },
    {
      label: "Телефон",
      prompt: "Введите телефон.",
      format: "phone",
      invalid: "Номер телефона не подходит.",
    },
  ],
  evidence: [],
  assumptions: [],
};

const flow = compileTelegramForm(brief, "ru");
const submissions = new Map<string, Record<string, unknown>>();
const messages: { chat_id: string; text: string; id: number }[] = [];
const session: Record<string, unknown> = {};
let handler: (request: Request) => Promise<Response>;
let failSave = false;
let encryptedToken: string;
const originalFetch = globalThis.fetch;

mock.module("https://esm.sh/@supabase/supabase-js@2.45.0", () => ({
  createClient: () => ({
    from: (table: string) => {
      const query = {
        eq: () => query,
        select: () => query,
        then: (resolve: (result: unknown) => void) => resolve({ data: [], error: null }),
        maybeSingle: async () => ({
          data: {
            bots: {
              id: "test-bot",
              flow_id: "test-flow",
              webhook_secret: "test-secret",
              status: "active",
              bot_token_encrypted: encryptedToken,
              owner_tg_user_id: "99",
            },
            flows: { id: "test-flow", owner_id: "owner", ...flow },
            bot_sessions: structuredClone(session),
          }[table],
        }),
        insert: async () => ({ error: null }),
        upsert: (row: Record<string, unknown>) => {
          if (table === "bot_sessions") Object.assign(session, structuredClone(row));
          return {
            select: async () => {
              if (failSave) return { error: { message: "simulated database failure" } };
              const key = String(row.submission_key);
              if (submissions.has(key)) return { data: [], error: null };
              submissions.set(key, row);
              return { data: [{ id: key }], error: null };
            },
          };
        },
      };
      return query;
    },
  }),
}));

beforeAll(async () => {
  Object.assign(globalThis, {
    Deno: {
      env: {
        get: (name: string) =>
          name === "BOT_TOKEN_ENCRYPTION_KEY" ? "test-local-key-for-encryption" : "",
      },
      serve: (fn: typeof handler) => {
        handler = fn;
      },
    },
  });
  const { encryptToken } = await import("../functions/_shared/crypto.ts");
  encryptedToken = await encryptToken("fake-token");
  await import("../functions/bot-runtime/index.ts");
  globalThis.fetch = mock(async (url: string | URL | Request, options?: RequestInit) => {
    if (!String(url).startsWith("https://api.telegram.org/"))
      throw new Error("Unexpected network request");
    if (String(url).endsWith("/sendMessage")) {
      const body = JSON.parse(String(options?.body));
      const id = messages.length + 1;
      messages.push({ ...body, id, chat_id: String(body.chat_id) });
      return Response.json({ ok: true, result: { message_id: id } });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "Deno");
});

const user = { id: 42, first_name: "Тест" };
const chat = { id: 42 };
async function update(body: Record<string, unknown>) {
  const response = await handler(
    new Request("http://localhost/bot-runtime/tg/test-bot?secret=test-secret", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBe(200);
}
const send = (text: string) => update({ message: { from: user, chat, text } });
const tap = (data: string, messageId: number) =>
  update({
    callback_query: { id: "callback", data, from: user, message: { chat, message_id: messageId } },
  });
const last = () => messages.at(-1)!;

test("compiles a valid editable graph, rejects unsupported output and fabricated quotes", () => {
  expect(
    lintFlow(flow.nodes, flow.edges, flow.variables).filter(({ severity }) => severity === "error"),
  ).toEqual([]);
  expect(parseFormAnalysis({ status: "unsupported", message: "Нужна оплата" }, [])).toEqual({
    status: "unsupported",
    message: "Нужна оплата",
  });
  expect(() =>
    parseFormAnalysis(
      { ...brief, status: "ready", evidence: [{ source: 0, quote: "выдуманный текст" }] },
      ["ТЗ"],
    ),
  ).toThrow();
  expect(() =>
    parseFormAnalysis(
      { ...brief, status: "ready", fields: [{ ...brief.fields[0], format: "__proto__" }] },
      [],
    ),
  ).toThrow();
});

test("runs the STS form through the Telegram webhook: validation, retry, deduplication and cancellation", async () => {
  await send("/start");
  expect(last().text).toBe(brief.welcome);
  await tap("form:begin", last().id);
  await send("Мутновское");
  await send("№ 2");
  await send("324");
  await send("пропуск");
  expect(last().text).toContain("Номер телефона не подходит");
  await send("+7 (999) 555-12-34");
  expect(last().text).toContain("Диаметр колонны, мм: 324");
  expect(submissions.size).toBe(0);
  const review = last().id;
  await tap("form:submit", review - 1);
  expect(submissions.size).toBe(0);

  failSave = true;
  await tap("form:submit", review);
  expect(last().text).toContain("Не удалось сохранить");
  failSave = false;
  await tap("form:submit", review);
  expect(last().text).toBe(brief.success);
  await tap("form:submit", review);
  expect(last().text).toBe("Эта заявка уже принята.");
  expect(submissions.size).toBe(1);
  expect(Array.from(submissions.values())[0].payload).toMatchObject({
    Месторождение: "Мутновское",
    Скважина: "№ 2",
    "Диаметр колонны, мм": "324",
    Телефон: "+7 (999) 555-12-34",
  });
  expect(messages.filter(({ chat_id }) => chat_id === "99")).toHaveLength(1);

  await tap("form:begin", review);
  await send("Другое месторождение");
  await send("/cancel");
  expect(last().text).toBe(brief.cancelled);
  await tap("form:submit", review);
  expect(submissions.size).toBe(1);
  await tap("form:begin", last().id);
  expect(last().text).toContain("Укажите месторождение");
});

test("review sees original requirements, recovers a missing field and returns a grounded brief", async () => {
  const sources = [
    { name: "ТЗ", text: "Собрать месторождение, скважину, диаметр колонны в мм и телефон." },
  ];
  const fetchAfterSetup = globalThis.fetch;
  const evidence = [{ source: 0, quote: "диаметр колонны в мм" }];
  const responses = [
    { ...brief, status: "ready", evidence, fields: brief.fields.slice(0, 3) },
    { ...brief, status: "ready", evidence },
  ];
  const requests: string[] = [];
  globalThis.fetch = mock(async (_url: string, options: RequestInit) => {
    requests.push(String(options.body));
    return Response.json({ content: [{ type: "text", text: JSON.stringify(responses.shift()) }] });
  }) as typeof fetch;
  try {
    const analysis = await analyzeTelegramForm(
      sources,
      "ru",
      { model: "test-model", provider: "anthropic" },
      "test-key",
    );
    expect(analysis.status === "ready" && analysis.brief.fields.map(({ label }) => label)).toEqual([
      "Месторождение",
      "Скважина",
      "Диаметр колонны, мм",
      "Телефон",
    ]);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("диаметр колонны в мм");
    expect(requests[1]).toContain("proposedBrief");
  } finally {
    globalThis.fetch = fetchAfterSetup;
  }
});
