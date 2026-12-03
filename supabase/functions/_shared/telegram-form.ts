export type FormField = {
  label: string;
  prompt: string;
  format: "text" | "phone" | "email" | "number";
  invalid: string;
};

export type FormBrief = {
  title: string;
  welcome: string;
  startButton: string;
  review: string;
  confirmButton: string;
  cancelButton: string;
  success: string;
  cancelled: string;
  notify: boolean;
  fields: FormField[];
  assumptions: string[];
  evidence: { source: number; quote: string }[];
};

export type FormAnalysis =
  | { status: "ready"; brief: FormBrief }
  | { status: "clarify" | "unsupported"; message: string };

export const FORM_FORMATS: Record<FormField["format"], string> = {
  text: "^\\s*\\S[\\s\\S]{0,199}$",
  phone: "^(?=[\\s\\S]{1,200}$)\\s*\\+?(?:[ ()-]*\\d){7,15}[ ()-]*\\s*$",
  email: "^(?=[\\s\\S]{1,200}$)\\s*[^\\s@]+@[^\\s@]+\\.[^\\s@]+\\s*$",
  number: "^(?=[\\s\\S]{1,200}$)\\s*-?\\d+(?:[.,]\\d+)?\\s*$",
};

export function parseFormAnalysis(value: unknown, sources: string[]): FormAnalysis {
  const v = value as Partial<FormBrief> & { status?: string; message?: string };
  const clean = (x: unknown, max: number): x is string =>
    typeof x === "string" && x.trim().length > 0 && x.length <= max;
  if ((v?.status === "clarify" || v?.status === "unsupported") && clean(v.message, 1500)) {
    return { status: v.status, message: v.message };
  }
  if (v?.status !== "ready") throw new Error("Missing analysis status");
  for (const key of [
    "title",
    "welcome",
    "startButton",
    "review",
    "confirmButton",
    "cancelButton",
    "success",
    "cancelled",
  ] as const) {
    if (!clean(v[key], key.endsWith("Button") || key === "title" ? 64 : 700)) {
      throw new Error(`Invalid text for ${key}`);
    }
  }
  if (
    typeof v.notify !== "boolean" ||
    !Array.isArray(v.fields) ||
    v.fields.length < 1 ||
    v.fields.length > 12
  ) {
    throw new Error("Expected 1–12 input fields and an explicit notification setting");
  }
  const labels = new Set<string>();
  for (const field of v.fields) {
    if (
      !clean(field?.label, 60) ||
      /[=\r\n{}]/.test(field.label) ||
      !clean(field.prompt, 400) ||
      !clean(field.invalid, 250) ||
      !Object.hasOwn(FORM_FORMATS, field.format)
    ) {
      throw new Error("Invalid form field");
    }
    const label = field.label.trim().toLowerCase();
    if (labels.has(label)) throw new Error("Duplicate form field");
    labels.add(label);
  }
  if (
    !Array.isArray(v.assumptions) ||
    v.assumptions.length > 8 ||
    v.assumptions.some((item) => !clean(item, 400))
  ) {
    throw new Error("Invalid assumptions");
  }
  if (
    !Array.isArray(v.evidence) ||
    v.evidence.length < 1 ||
    v.evidence.length > 12 ||
    v.evidence.some(
      (item) =>
        !Number.isInteger(item?.source) ||
        !clean(item.quote, 350) ||
        !sources[item.source]?.includes(item.quote),
    )
  ) {
    throw new Error("Evidence must quote the supplied sources");
  }
  return { status: "ready", brief: v as FormBrief };
}

type FormNode = {
  id: string;
  type: "anvl";
  position: { x: number; y: number };
  data: { kind: string; title: string; preview?: string; params: Record<string, string> };
};

export function compileTelegramForm(brief: FormBrief, lang: "ru" | "en") {
  const ru = lang === "ru";
  const nodes: FormNode[] = [];
  const edges: {
    id: string;
    source: string;
    target: string;
    animated: boolean;
    sourceHandle?: string;
  }[] = [];
  const node = (id: string, kind: string, title: string, params: Record<string, string> = {}) => {
    nodes.push({
      id,
      type: "anvl",
      position: { x: 0, y: 0 },
      data: { kind, title, preview: params.text ?? params.prompt, params },
    });
    return id;
  };
  const link = (source: string, target: string, sourceHandle?: string) => {
    edges.push({ id: `${source}-${target}`, source, target, animated: true, sourceHandle });
  };
  const chain = (...ids: string[]) => ids.slice(1).forEach((id, i) => link(ids[i], id));
  const message = (id: string, title: string, text: string, params = {}) =>
    node(id, "message.text", title, { text, ...params });
  const button = (label: string, action: string) => ({ label, action });
  const keyboard = (id: string, buttons: ReturnType<typeof button>[]) =>
    node(id, "keyboard.inline", ru ? "Кнопки" : "Buttons", { buttons: JSON.stringify(buttons) });
  const begin = "form:begin";
  const submit = "form:submit";
  const cancel = "form:cancel";
  const beginButton = button(brief.startButton, begin);
  const reviewButtons = [button(brief.confirmButton, submit), button(brief.cancelButton, cancel)];
  const entries = brief.fields.map((field, index) => ({
    ...field,
    key: `form_field_${index + 1}`,
  }));
  const detail = entries.map(({ label, key }) => `${label}: {var.${key}}`).join("\n");
  const reset = { resetForm: "true" };
  const submitResult = "form_submission_result";
  const saved = (value: string) =>
    JSON.stringify({
      kind: "leaf",
      left: { source: "var", key: submitResult },
      operator: "eq",
      right: { kind: "literal", value },
    });
  const text = {
    received: ru ? "Эта заявка уже принята." : "This request was already received.",
    failed: ru
      ? "Не удалось сохранить заявку. Нажмите кнопку отправки ещё раз."
      : "Could not save your request. Press submit to retry.",
    cancelHint: ru ? "\n\nОтмена — /cancel" : "\n\nCancel with /cancel",
  };

  chain(
    node("form-start", "trigger.command", "/start", { command: "/start", ...reset }),
    message("form-welcome", brief.title, brief.welcome),
    keyboard("form-main-buttons", [beginButton]),
  );
  chain(
    node("form-begin", "trigger.callback", brief.startButton, { data: begin, ...reset }),
    ...entries.map((field) =>
      node(`input-${field.key}`, "action.input", field.label, {
        variable: field.key,
        prompt: field.prompt + text.cancelHint,
        validation: FORM_FORMATS[field.format],
        errorMessage: field.invalid + text.cancelHint,
      }),
    ),
    message(
      "form-review",
      ru ? "Проверка заявки" : "Review request",
      `${brief.review}\n\n${detail}`,
      { bindFormConfirmation: "true" },
    ),
    keyboard("form-review-buttons", reviewButtons),
  );
  const cancelMessage = message("form-cancelled", brief.cancelButton, brief.cancelled);
  chain(
    node("form-cancel-command", "trigger.command", "/cancel", { command: "/cancel", ...reset }),
    cancelMessage,
  );
  chain(
    node("form-cancel", "trigger.callback", brief.cancelButton, {
      data: cancel,
      requireFormConfirmation: "true",
      ...reset,
    }),
    cancelMessage,
  );
  link(cancelMessage, keyboard("form-cancel-buttons", [beginButton]));
  chain(
    node("form-submit", "trigger.callback", brief.confirmButton, {
      data: submit,
      requireFormConfirmation: "true",
    }),
    node("form-save", "action.save_submission", ru ? "Сохранить заявку" : "Save request", {
      kind: "lead",
      confirmationOnce: "true",
      resultVariable: submitResult,
      fields: entries.map(({ label, key }) => `${label}={var.${key}}`).join("\n"),
    }),
    node("form-saved", "logic.condition", ru ? "Заявка сохранена" : "Request saved", {
      condition: saved("saved"),
    }),
  );
  const success = message(
    "form-success",
    ru ? "Заявка принята" : "Request received",
    brief.success,
  );
  const successTarget = brief.notify
    ? node("form-notify", "action.notify_admin", ru ? "Уведомить владельца" : "Notify owner", {
        text: `${brief.title}\n${detail}`,
        includeOwner: "true",
      })
    : success;
  if (brief.notify) link(successTarget, success);
  link("form-saved", successTarget, "true");
  link(success, keyboard("form-success-buttons", [beginButton]));
  link(
    "form-saved",
    node("form-duplicate", "logic.condition", ru ? "Повторная отправка" : "Repeat submission", {
      condition: saved("duplicate"),
    }),
    "false",
  );
  link(
    "form-duplicate",
    message(
      "form-already-received",
      ru ? "Повторная отправка" : "Repeat submission",
      text.received,
    ),
    "true",
  );
  link(
    "form-duplicate",
    message("form-save-error", ru ? "Ошибка сохранения" : "Save error", text.failed),
    "false",
  );

  const variables = [
    ...entries.map(({ key, label }) => ({ key, description: label })),
    {
      key: submitResult,
      description: ru ? "Результат сохранения" : "Save result",
    },
  ].map((item) => ({ ...item, scope: "session" as const, type: "string" as const }));

  return { nodes, edges, variables };
}
