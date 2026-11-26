// Чистая логика плагина: окружения, разбор ответа Graylog, промт для агента.
import { z } from "zod";

/** Логические окружения → инстанс и стрим Graylog (см. skill graylog). */
export const ENVS: Record<string, { instance: string; stream: string; label: string }> = {
  dev: { instance: "dev", stream: "69455d21a51a9929da7f2fb5", label: "dev" },
  prod: { instance: "prod", stream: "6a429bb251e5285a60737acb", label: "prod" },
  hotfix: { instance: "hotfix", stream: "6a7589adf486dd3c85d5d6db", label: "hotfix" },
  stage: { instance: "hotfix", stream: "6a057e22f486dd3c859f9e0d", label: "stage (hotfix)" },
};

export type Target = { env: string; instance: string; stream?: string };

export function resolveTarget(env: string): Target {
  const known = ENVS[env];
  return known
    ? { env, instance: known.instance, stream: known.stream }
    : { env, instance: env };
}

/** Инстансы MCP в их порядке + stage, если есть hotfix. */
export function envNames(instances: string[]): string[] {
  const names = [...instances];
  if (names.includes("hotfix") && !names.includes("stage")) names.push("stage");
  return names;
}

/** Постоянная ссылка на сообщение в Graylog; пустая строка, если нет адреса, индекса или id. */
export function graylogPermalink(baseUrl: string | undefined, index: string, id: string): string {
  if (!baseUrl || !index || !id) return "";
  return `${baseUrl.replace(/\/+$/, "")}/messages/${encodeURIComponent(index)}/${encodeURIComponent(id)}`;
}

/** Адреса веб-интерфейсов Graylog по инстансам из env MCP-сервера (GRAYLOG_<ИНСТАНС>_URL). */
export function graylogBaseUrls(env: Record<string, string>): Record<string, string> {
  const urls: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const m = /^GRAYLOG_(.+)_URL$/.exec(key);
    if (m && value) urls[m[1]!.toLowerCase()] = value;
  }
  return urls;
}

export function cleanTraceId(raw: string): string {
  return raw.replace(/["'\s\\]/g, "");
}

/** HTTP-сведения сообщения: из атрибутов логгеров запросов и HTTP-клиентов. */
export const httpInfoSchema = z.object({
  /** request — входящий/исходящий запрос, response — ответ, other — прочее HTTP. */
  kind: z.enum(["request", "response", "other"]),
  method: z.string(),
  path: z.string(),
  status: z.string(),
  elapsedMs: z.number().nullable(),
});
export type HttpInfo = z.infer<typeof httpInfoSchema>;

export const logRowSchema = z.object({
  id: z.string(),
  index: z.string(),
  time: z.string(),
  level: z.string(),
  service: z.string(),
  /** Сообщение с подставленными значениями атрибутов. */
  message: z.string(),
  /** Исходный шаблон сообщения (`Message`), например «Body: {Body}». */
  template: z.string().default(""),
  exception: z.string(),
  category: z.string().default(""),
  spanId: z.string().default(""),
  eventId: z.string().default(""),
  /** Атрибуты сообщения (поля `Attributes_*`), кроме тела. */
  attributes: z.record(z.string(), z.string()).default({}),
  /** Тело запроса или ответа, если оно залогировано. */
  body: z.string().default(""),
  http: httpInfoSchema.nullable().default(null),
  /** Постоянная ссылка на сообщение в веб-интерфейсе Graylog; пусто — адрес неизвестен. */
  permalink: z.string().default(""),
});
export type LogRow = z.infer<typeof logRowSchema>;

export const searchResultSchema = z.object({
  total: z.number(),
  rows: z.array(logRowSchema),
  /** Число сообщений с ошибками среди всех найденных (отдельный подсчёт в Graylog); нет — считать по rows. */
  errors: z.number().optional(),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

/** Исходный OTel-JSON из поля `message` (может быть обрезан — тогда `{}`). */
function original(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.message !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw.message);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const ATTRIBUTE_PREFIX = "Attributes_";
/** Атрибуты, в которых логгеры кладут тело запроса или ответа. */
const BODY_KEYS = ["Body", "RequestBody", "ResponseBody", "Content", "Payload"];

/** Атрибуты сообщения: поля Attributes_* Graylog, иначе Attributes из исходного JSON. */
function attributesOf(raw: Record<string, unknown>, orig: Record<string, unknown>): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith(ATTRIBUTE_PREFIX)) attrs[key.slice(ATTRIBUTE_PREFIX.length)] = str(value);
  }
  const fromJson = orig.Attributes;
  if (fromJson && typeof fromJson === "object") {
    for (const [key, value] of Object.entries(fromJson as Record<string, unknown>)) {
      if (!(key in attrs)) attrs[key] = str(value);
    }
  }
  return attrs;
}

/** Подставить значения атрибутов в шаблон: «{StatusCode}» → «200». */
export function renderTemplate(template: string, attrs: Record<string, string>): string {
  return template.replace(/\{([A-Za-z_][\w.]*)(?:[:,][^}]*)?\}/g, (whole, name: string) =>
    name in attrs ? (attrs[name] ?? "") : whole,
  );
}

function pick(attrs: Record<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const value = attrs[key];
    if (value !== undefined && value !== "") return value;
  }
  return "";
}

/** HTTP-сведения по атрибутам и шаблону; null — сообщение не про HTTP. */
export function httpInfo(template: string, attrs: Record<string, string>): HttpInfo | null {
  const method = pick(attrs, "Method", "HttpMethod", "RequestMethod");
  const uri = pick(attrs, "Uri", "RequestUri", "Url");
  const path = pick(attrs, "Path", "RequestPath") + pick(attrs, "QueryString") || uri;
  const status = pick(attrs, "StatusCode", "ResponseStatusCode", "Status");
  const elapsedRaw = pick(attrs, "ElapsedMilliseconds", "Elapsed", "ElapsedMs", "Duration");
  if (method === "" && path === "" && status === "") return null;
  const elapsed = Number.parseFloat(elapsedRaw);
  const t = template.toLowerCase();
  // Статус без метода — итог запроса (например «End processing HTTP request … - 200»).
  const kind =
    /response|ответ/.test(t) || (status !== "" && method === "")
      ? "response"
      : /request|запрос/.test(t)
        ? "request"
        : "other";
  return { kind, method, path, status, elapsedMs: Number.isFinite(elapsed) ? elapsed : null };
}

function toRow(raw: Record<string, unknown>): LogRow {
  const orig = original(raw);
  const resources = (orig.Resources ?? {}) as Record<string, unknown>;
  const attrs = attributesOf(raw, orig);
  const template = str(raw.Message ?? orig.Message ?? raw.message);
  const formatted = str(orig.FormattedMessage);
  const bodyKey = BODY_KEYS.find((key) => (attrs[key] ?? "") !== "");
  const body = bodyKey ? (attrs[bodyKey] ?? "") : "";
  const rest = { ...attrs };
  if (bodyKey) delete rest[bodyKey];
  return {
    id: str(raw.id),
    index: str(raw.index),
    time: str(raw.Timestamp ?? orig.Timestamp ?? raw.timestamp),
    level: str(raw.LogLevel ?? orig.LogLevel),
    service: str(
      raw.Resources_service_name ?? raw.service_name ?? resources["service.name"] ?? raw.source,
    ),
    message: formatted || renderTemplate(template, attrs),
    template,
    exception: str(raw.Exception ?? orig.Exception),
    category: str(raw.CategoryName ?? orig.CategoryName),
    spanId: str(raw.SpanId ?? orig.SpanId).replace(/^0+$/, ""),
    eventId: str(raw.EventId ?? orig.EventId).replace(/^0$/, ""),
    attributes: rest,
    body,
    http: httpInfo(template, attrs),
    permalink: "",
  };
}

export function parseSearch(text: string): SearchResult {
  const parsed = JSON.parse(text) as { total?: unknown; messages?: unknown };
  const list = Array.isArray(parsed.messages) ? parsed.messages : [];
  const rows = list
    .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
    .map(toRow);
  const total = Number(parsed.total ?? rows.length);
  return { total: Number.isFinite(total) ? total : rows.length, rows };
}

/** Задание агенту, когда пользователь не написал свой вопрос. */
export const DEFAULT_QUESTION =
  "Кратко разбери этот трейс: какие сервисы участвовали, что происходило по шагам, были ли ошибки или предупреждения и в чём их вероятная причина.";

/** Предел размера логов, вставляемых в промт. */
export const PROMPT_LOG_BUDGET = 60_000;
/** Предел одного сообщения в промте (тела запросов бывают большими). */
export const PROMPT_LINE_LIMIT = 4_000;

function clip(text: string): string {
  return text.length > PROMPT_LINE_LIMIT
    ? `${text.slice(0, PROMPT_LINE_LIMIT)}… (обрезано, полностью — get_message)`
    : text;
}

/**
 * Интервал поиска: абсолютный from/to (ISO), если задан, иначе rangeSeconds от текущего момента.
 * rangeSeconds у абсолютного интервала — его длина.
 */
export type TimeWindow = { rangeSeconds: number; from: string; to: string };

export function relativeWindow(rangeSeconds: number): TimeWindow {
  return { rangeSeconds, from: "", to: "" };
}

export function absoluteWindow(fromMs: number, toMs: number): TimeWindow {
  return {
    rangeSeconds: Math.max(1, Math.ceil((toMs - fromMs) / 1000)),
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  };
}

/** Аргументы времени для search_messages. */
export function windowArgs(window: TimeWindow): Record<string, unknown> {
  return window.from !== ""
    ? { from: window.from, to: window.to }
    : { range_seconds: window.rangeSeconds };
}

const MINUTE_MS = 60_000;
/** Запас окна вокруг трейса: логи пишутся чуть раньше корневого спана и после него. */
export const TRACE_WINDOW_BEFORE_MS = 5 * MINUTE_MS;
export const TRACE_WINDOW_AFTER_MS = 30 * MINUTE_MS;

/** Окно поиска логов трейса по его началу и длительности из Jaeger; null — время неизвестно. */
export function traceWindow(startTime: string, durationUs: number): TimeWindow | null {
  const start = Date.parse(startTime);
  if (Number.isNaN(start)) return null;
  const end = start + Math.max(0, durationUs) / 1000;
  return absoluteWindow(start - TRACE_WINDOW_BEFORE_MS, end + TRACE_WINDOW_AFTER_MS);
}

/**
 * Окно для повторного поиска логов трейса по найденным сообщениям: от первого сообщения
 * (с запасом) до момента поиска; null — времени у сообщений нет.
 */
export function windowAroundLogs(rows: LogRow[], untilMs: number): TimeWindow | null {
  const times = rows.map((row) => Date.parse(row.time)).filter((t) => !Number.isNaN(t));
  if (times.length === 0) return null;
  const first = Math.min(...times);
  const last = Math.max(...times);
  return absoluteWindow(first - TRACE_WINDOW_BEFORE_MS, Math.max(untilMs, last + MINUTE_MS));
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Интервал для людей: «последние час» или «26.11, 14:00 – 26.11, 15:00». */
export function describeWindow(window: TimeWindow): string {
  return window.from !== ""
    ? `${shortTime(window.from)} – ${shortTime(window.to)}`
    : `последние ${formatRange(window.rangeSeconds)}`;
}

/** Как были найдены логи: по TraceId или по запросу Graylog за интервал. */
export type LogSource =
  | { kind: "trace"; traceId: string }
  | ({ kind: "query"; query: string; prompt: string } & TimeWindow);

export function buildAgentPrompt(
  target: Target,
  traceId: string,
  prompt: string,
  result: SearchResult,
): string {
  return buildLogsPrompt(target, { kind: "trace", traceId }, prompt, result);
}

/** Промт агенту: найденные логи + вопрос пользователя. */
export function buildLogsPrompt(
  target: Target,
  source: LogSource,
  prompt: string,
  result: SearchResult,
): string {
  const stream = target.stream ? `, stream ${target.stream}` : "";
  const header =
    source.kind === "trace"
      ? `TraceId: ${source.traceId}. Запрос: TraceId:"${source.traceId}". Найдено: ${result.total}.`
      : `Поиск: «${source.prompt}». Запрос: ${source.query}. Интервал: ${source.from !== "" ? `${source.from} – ${source.to}` : `последние ${formatRange(source.rangeSeconds)}`}. Найдено: ${result.total}.`;
  const fallback = source.kind === "trace" ? DEFAULT_QUESTION : DEFAULT_LOGS_QUESTION;
  const lines: string[] = [];
  let used = 0;
  for (const row of result.rows) {
    const exception = row.exception ? `\n    Exception: ${clip(row.exception)}` : "";
    const span = row.spanId ? `, span ${row.spanId}` : "";
    const line = `- ${row.time} ${row.level} ${row.service} [index ${row.index}, id ${row.id}${span}]: ${clip(row.message)}${exception}`;
    if (used + line.length > PROMPT_LOG_BUDGET) break;
    lines.push(line);
    used += line.length;
  }
  const cut =
    lines.length < result.total
      ? `(показано ${lines.length} из ${result.total}; остальное ищи сам через MCP graylog)`
      : "";
  return [
    `Логи Graylog. Окружение: ${target.env} (instance ${target.instance}${stream}).`,
    header,
    "",
    "Найденные сообщения (по времени):",
    lines.length > 0 ? lines.join("\n") : "(ничего не найдено)",
    cut,
    "",
    "Полные тексты сообщений — через MCP graylog: get_message с тем же instance, index и id.",
    "",
    "Вопрос:",
    prompt.trim() || fallback,
  ].join("\n");
}

export const DEFAULT_LOGS_QUESTION =
  "Кратко разбери найденные логи: какие сервисы, какие ошибки и предупреждения и в чём их вероятная причина.";

/** Интервал в секундах → «час», «15 минут», «2 дня». */
export function formatRange(seconds: number): string {
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return days === 1 ? "сутки" : `${days} дн.`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return hours === 1 ? "час" : `${hours} ч`;
  }
  if (seconds % 60 === 0) return `${seconds / 60} мин`;
  return `${seconds} с`;
}

/** Предел интервала поиска по промту — 30 дней. */
export const MAX_RANGE_SECONDS = 30 * 86_400;

/** Местное время с часовым поясом: 2026-11-26T15:04:05+03:00. */
export function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const local = new Date(date.getTime() + offset * MINUTE_MS).toISOString().slice(0, 19);
  return `${local}${offset >= 0 ? "+" : "-"}${pad(offset / 60)}:${pad(offset % 60)}`;
}

/** Задание служебному агенту: перевести фразу в запрос Graylog, ничего не анализируя. */
export function buildQueryTranslationPrompt(target: Target, prompt: string, now = new Date()): string {
  return [
    "Переведи просьбу пользователя в запрос поиска Graylog. Ничего не ищи, инструменты не вызывай, логи не анализируй.",
    `Окружение: ${target.env}. Стрим окружения плагин подставит сам — в запрос его не включай.`,
    `Текущее время: ${localIso(now)}.`,
    "",
    "Поля сообщений: LogLevel (Information, Warning, Error, Critical, Debug), service_name (например LMS.Platform.Services.Clients.RestApi), Message, Exception, TraceId.",
    "Синтаксис — Lucene, как в Graylog: LogLevel:Error, service_name:*Clients*, Message:\"timeout\", AND / OR / NOT, скобки. Все сообщения — *.",
    "range_seconds — интервал от текущего момента в секундах (час — 3600, сутки — 86400). Если интервал не указан, бери 3600. Не больше 2592000.",
    'Если просьба называет конкретное время («вчера с 14 до 15», «12 ноября»), добавь "from" и "to" — ISO 8601 с часовым поясом, как у текущего времени; range_seconds тогда — длина этого интервала.',
    "",
    'Ответь ровно одной строкой JSON без пояснений: {"query": "...", "range_seconds": N} или {"query": "...", "range_seconds": N, "from": "...", "to": "..."}',
    "",
    "Просьба пользователя:",
    prompt.trim(),
  ].join("\n");
}

/** Ответ служебного агента → запрос и интервал. JSON может быть в ``` или с текстом вокруг. */
export function parseQueryJson(text: string, nowMs = Date.now()): TranslatedQuery {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) throw new Error(`Агент не вернул запрос Graylog: ${text.slice(0, 200)}`);
  const parsed = z
    .object({
      query: z.string().trim().min(1),
      range_seconds: z.coerce.number().int().positive(),
      from: z.string().optional(),
      to: z.string().optional(),
    })
    .parse(JSON.parse(match[0]));
  const fromMs = parsed.from ? Date.parse(parsed.from) : Number.NaN;
  if (!Number.isNaN(fromMs)) {
    const toParsed = parsed.to ? Date.parse(parsed.to) : Number.NaN;
    const toMs = Number.isNaN(toParsed) ? nowMs : toParsed;
    if (fromMs < toMs) {
      const from = Math.max(fromMs, toMs - MAX_RANGE_SECONDS * 1000);
      return { query: parsed.query, ...absoluteWindow(from, toMs) };
    }
  }
  return { query: parsed.query, ...relativeWindow(Math.min(parsed.range_seconds, MAX_RANGE_SECONDS)) };
}

export type TranslatedQuery = { query: string } & TimeWindow;

/** Интервал по умолчанию для запроса, введённого прямо на языке Graylog. */
export const DEFAULT_QUERY_RANGE_SECONDS = 3600;

/** TraceId, если промт — это он сам (16 или 32 hex-символа); иначе null. */
export function promptTraceId(prompt: string): string | null {
  const value = prompt.trim().replace(/^["']|["']$/g, "");
  return /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i.test(value) ? value : null;
}

/**
 * Промт, уже записанный запросом Graylog (только ASCII и есть «поле:значение», например
 * «LogLevel:Error AND service_name:*Api*»), переводить агентом не нужно. null — нужен агент.
 */
export function directQuery(prompt: string): TranslatedQuery | null {
  const query = prompt.trim();
  const isQuery =
    query === "*" || (/^[\x20-\x7E]+$/.test(query) && /(?:^|[\s(])[A-Za-z_][\w.]*:[^\s)]/.test(query));
  return isQuery ? { query, ...relativeWindow(DEFAULT_QUERY_RANGE_SECONDS) } : null;
}

/** Короткий заголовок треда из промта. */
export function titleFromPrompt(prompt: string, max = 60): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
