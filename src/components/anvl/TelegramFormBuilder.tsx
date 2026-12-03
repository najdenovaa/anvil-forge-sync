import { useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { extractAttachment } from "@/lib/attachment-extractor";
import { autoLayout } from "@/lib/anvl-autolayout";
import { upsertFlow } from "@/lib/anvl-flow-storage";
import { lintFlow } from "@/lib/flow-linter";
import {
  compileTelegramForm,
  parseFormAnalysis,
  type FormBrief,
} from "../../../supabase/functions/_shared/telegram-form";
import { useAuth } from "./AuthContext";
import { useI18n } from "./I18nContext";

type Source = { name: string; text: string };

export function TelegramFormBuilder({ model }: { model: string }) {
  const { lang } = useI18n();
  const { user, session } = useAuth();
  const navigate = useNavigate();
  const ru = lang === "ru";
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [sources, setSources] = useState<Source[]>([]);
  const [feedback, setFeedback] = useState("");
  const [brief, setBrief] = useState<FormBrief | null>(null);
  const [busy, setBusy] = useState<"reading" | "analysis" | "saving" | null>(null);
  const [modelUsed, setModelUsed] = useState("");
  const pendingSlug = useRef<string | null>(null);

  const invalidate = () => {
    setBrief(null);
    setFeedback("");
    pendingSlug.current = null;
  };

  const analyze = async () => {
    if (!session || !description.trim() || busy) return;
    invalidate();
    setBusy("analysis");
    const payload = [
      { name: ru ? "Описание задачи" : "Task description", text: description.trim() },
      ...sources,
    ];
    try {
      if (
        payload.length > 20 ||
        payload.some(({ text }) => /\[обрезано\]|\[пропущено \d+ стр\.\]/.test(text)) ||
        payload.reduce((sum, { text }) => sum + text.length, 0) > 85_000
      ) {
        throw new Error(
          ru
            ? "Материалы не помещаются целиком. Разбейте длинный файл на части или приложите нужные разделы."
            : "The materials do not fit. Split the long file or attach the relevant sections.",
        );
      }
      const response = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/architect-chat`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ model, formAnalysis: { lang, sources: payload } }),
          signal: AbortSignal.timeout(85_000),
        },
      );
      const result = await response.json();
      if (!response.ok)
        throw new Error(
          ru
            ? "Разбор не завершился. Проверьте подключение выбранной модели и повторите."
            : "Analysis did not complete. Check the selected model and retry.",
        );
      const analysis = parseFormAnalysis(
        result,
        payload.map(({ text }) => text),
      );
      if (analysis.status === "ready") {
        setBrief(analysis.brief);
        setModelUsed(model);
      } else {
        setFeedback(analysis.message);
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    if (!brief || !user || busy) return;
    setBusy("saving");
    setFeedback("");
    try {
      const flow = compileTelegramForm(brief, lang);
      const issues = lintFlow(flow.nodes, flow.edges, flow.variables).filter(
        ({ severity }) => severity === "error",
      );
      if (issues.length) throw new Error(issues.map(({ message }) => message).join("\n"));
      pendingSlug.current ??= `flow-${crypto.randomUUID()}`;
      const saved = await upsertFlow({
        ...flow,
        slug: pendingSlug.current,
        title: brief.title,
        ownerId: user.id,
        platform: "telegram",
        miniappEnabled: false,
        nodes: autoLayout(flow.nodes, flow.edges),
        preview: { botName: brief.title, botMessages: [brief.welcome] },
        miniapp: {},
        generatedCode: "",
      });
      invalidate();
      setDescription("");
      setSources([]);
      setOpen(false);
      await navigate({ to: "/flows/$slug", params: { slug: saved.slug } });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="mx-3 my-1 justify-start">
          {ru ? "Сборка по ТЗ · Telegram-заявка" : "Build from brief · Telegram form"}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{ru ? "Сборка бота для заявок" : "Build a request bot"}</DialogTitle>
          <DialogDescription>
            {ru
              ? "Опишите, какие данные бот должен собрать и кому отправить заявку. После разбора можно создать отдельный проект."
              : "Describe the fields and who receives the request. You can create a separate project after review."}
          </DialogDescription>
        </DialogHeader>
        {!session && (
          <p role="status">
            {ru ? "Войдите в аккаунт для разбора ТЗ." : "Sign in to analyze your brief."}
          </p>
        )}
        <Textarea
          value={description}
          aria-label={ru ? "Описание задачи" : "Task description"}
          placeholder={
            ru
              ? "Например, собери месторождение, скважину, диаметр колонны в мм и телефон. Дай проверить данные и отправь заявку владельцу."
              : "For example, collect a service, date and phone number, then let the user review and submit."
          }
          rows={5}
          disabled={!!busy}
          onChange={(event) => {
            setDescription(event.target.value);
            invalidate();
          }}
        />
        <input
          type="file"
          multiple
          accept="image/*,.pdf,.docx,.xlsx,.xls,.csv,.txt,.md,.json,.yaml,.yml,.log,.tsv"
          aria-label={ru ? "Материалы к ТЗ" : "Brief attachments"}
          disabled={!!busy}
          onChange={async (event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (!files.length) return;
            invalidate();
            setBusy("reading");
            try {
              if (files.length + sources.length > 19) {
                throw new Error(
                  ru
                    ? "Добавьте не более 19 файлов за один разбор."
                    : "Use up to 19 files per analysis.",
                );
              }
              const results = await Promise.all(
                files.map((file) => extractAttachment(file, { maxText: 85_000, maxPages: 150 })),
              );
              if (
                results.some(
                  ({ kind, text }) =>
                    kind === "unknown" || !text.replace(/--- стр\. \d+ ---/g, "").trim(),
                )
              ) {
                throw new Error(
                  ru
                    ? "В одном из файлов не удалось прочитать текст. Приложите текстовую версию."
                    : "One attachment has no readable text. Attach a text version.",
                );
              }
              setSources((current) => [
                ...current,
                ...results.map(({ filename, text }) => ({ name: filename, text })),
              ]);
            } catch (error) {
              setFeedback(error instanceof Error ? error.message : String(error));
            } finally {
              setBusy(null);
            }
          }}
        />
        {sources.map((source, index) => (
          <div className="flex items-center justify-between gap-2 text-sm" key={index}>
            <span className="truncate">{source.name}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!!busy}
              onClick={() => {
                setSources((current) => current.filter((_, position) => position !== index));
                invalidate();
              }}
            >
              {ru ? "Убрать" : "Remove"}
            </Button>
          </div>
        ))}
        <p role="status" className="whitespace-pre-wrap text-sm">
          {busy === "reading"
            ? ru
              ? "Читаю материалы…"
              : "Reading attachments…"
            : busy === "analysis"
              ? ru
                ? "Разбираю требования и сверяю черновик с источниками…"
                : "Analyzing requirements and reviewing the brief…"
              : busy === "saving"
                ? ru
                  ? "Проверяю схему и создаю проект…"
                  : "Checking the flow and creating the project…"
                : feedback}
        </p>
        {brief && (
          <section className="space-y-2 rounded-md border p-3 text-sm">
            <h3 className="font-semibold">{brief.title}</h3>
            <p>{brief.welcome}</p>
            <ol className="list-decimal space-y-1 pl-5">
              {brief.fields.map(({ label, prompt }) => (
                <li key={label}>
                  <strong>{label}</strong> — {prompt}
                </li>
              ))}
            </ol>
            <p>
              {ru ? "Действия после ввода" : "After data entry"} — {brief.confirmButton} /{" "}
              {brief.cancelButton}.
            </p>
            {brief.notify && (
              <p>
                {ru
                  ? "Для уведомлений укажите Telegram-владельца при деплое и откройте /admin в личном чате с ботом."
                  : "For notifications, set the Telegram owner on deploy and open /admin in a private chat with the bot."}
              </p>
            )}
            {brief.assumptions.length > 0 && (
              <ul className="list-disc pl-5">
                {brief.assumptions.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            )}
            {brief.evidence.length > 0 && (
              <details>
                <summary>{ru ? "Фрагменты источников" : "Source excerpts"}</summary>
                {brief.evidence.map(({ source, quote }, index) => (
                  <blockquote className="mt-1 border-l pl-2" key={index}>
                    {source === 0
                      ? ru
                        ? "Описание задачи"
                        : "Task description"
                      : sources[source - 1]?.name}{" "}
                    — {quote}
                  </blockquote>
                ))}
              </details>
            )}
          </section>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            disabled={!!busy || !session || !description.trim()}
            variant={brief ? "outline" : "default"}
            onClick={analyze}
          >
            {brief
              ? ru
                ? "Перепроверить ТЗ"
                : "Review again"
              : ru
                ? "Разобрать ТЗ"
                : "Analyze brief"}
          </Button>
          {brief && (
            <Button
              type="button"
              disabled={!!busy || !user || modelUsed !== model}
              onClick={create}
            >
              {ru ? "Создать отдельный проект" : "Create separate project"}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
