// bb-plugin-graylog — серверная часть.
//
// Поднимает MCP-сервер graylog (тот же, что настроен у Claude Code в
// ~/.claude.json → mcpServers.graylog) как stdio-клиент и отдаёт UI RPC:
//   instances — окружения (инстансы MCP + stage),
//   search    — логи по TraceId,
//   runSearch — поиск логов по TraceId или по промту (промт переводит в запрос
//               Graylog короткий служебный тред агента), без анализа;
//   sessions / session / archiveSession / clearSessions — история поисков (bb.storage.kv),
//   session отдаёт логи из SQLite плагина, refreshSession перезапрашивает их;
//   askAgent  — первый вопрос агенту о найденных логах → скрытый тред сессии.
// И HTTP MCP Jaeger выбранного окружения (адреса — lib/jaeger.ts) для поиска трейсов:
//   jaegerServices / jaegerOperations / jaegerTraces.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { summarize } from "./lib/logview";
import {
  buildLogsPrompt,
  buildQueryTranslationPrompt,
  directQuery,
  promptTraceId,
  relativeWindow,
  type TimeWindow,
  traceWindow,
  type TranslatedQuery,
  windowAroundLogs,
  windowArgs,
  type LogSource,
  parseQueryJson,
  cleanTraceId,
  ENVS,
  envNames,
  parseSearch,
  graylogBaseUrls,
  graylogPermalink,
  resolveTarget,
  searchResultSchema,
  type SearchResult,
  titleFromPrompt,
  type Target,
} from "./lib/graylog";
import {
  jaegerMcpUrls,
  lookbackSchema,
  parseOperations,
  parseServices,
  parseTraces,
  traceSummarySchema,
} from "./lib/jaeger";

export type { TraceSummary } from "./lib/jaeger";
export type { LogRow, SearchResult } from "./lib/graylog";

/** Выбор из experimental_ProviderModelPicker. */
const executionSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().min(1),
  serviceTier: z.string().min(1).optional(),
});
export type Execution = z.infer<typeof executionSchema>;

function countErrors(result: SearchResult): number {
  return result.errors ?? summarize(result.rows, result.total).errors;
}

/** Время первого сообщения; строки результата идут по времени. */
function firstLogTime(result: SearchResult): string {
  return result.rows.find((row) => row.time !== "")?.time ?? "";
}

/** Метка сессий плагина в pluginMetadata треда. */
const SESSION_KIND = "session";
const HELPER_KIND = "helper";

/** Сессия поиска в истории плагина (хранится в bb.storage.kv). */
const sessionSchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  env: z.string(),
  mode: z.enum(["trace", "prompt"]),
  traceId: z.string().nullable(),
  /** Метод (корневой span трейса из Jaeger), по которому выбран трейс; пусто, если TraceId введён вручную. */
  method: z.string().default(""),
  prompt: z.string(),
  query: z.string(),
  rangeSeconds: z.number(),
  /** Абсолютный интервал поиска (ISO); пусто — rangeSeconds от текущего момента. */
  from: z.string().default(""),
  to: z.string().default(""),
  total: z.number(),
  /** Число сообщений с ошибками среди загруженных; null — не считалось (старые записи). */
  errors: z.number().nullable().default(null),
  /** Время самого раннего из загруженных сообщений (ISO); пусто — логов нет или время неизвестно. */
  logTime: z.string().default(""),
  title: z.string(),
  threadId: z.string().nullable(),
});
export type Session = z.infer<typeof sessionSchema>;

const sessionWithLogs = z.object({ session: sessionSchema, result: searchResultSchema });

/** Сколько трейсов Jaeger показывать по умолчанию. */
const JAEGER_LIMIT = 20;
/** Предел списков сервисов и операций Jaeger. */
const JAEGER_LIST_LIMIT = 1000;

export const rpcContract = defineRpcContract({
  instances: {
    input: z.null(),
    output: z.object({
      envs: z.array(z.object({ value: z.string(), label: z.string() })),
    }),
  },
  search: {
    input: z.object({ env: z.string().min(1), traceId: z.string().min(1).max(200) }),
    output: searchResultSchema,
  },
  /** Провайдер и модель по умолчанию: из настроек или для тредов без проекта. */
  defaults: {
    input: z.null(),
    output: z.object({ execution: executionSchema.nullable() }),
  },
  jaegerServices: {
    input: z.object({ env: z.string().min(1) }),
    output: z.object({ services: z.array(z.string()) }),
  },
  jaegerOperations: {
    input: z.object({ env: z.string().min(1), service: z.string().min(1) }),
    output: z.object({ operations: z.array(z.string()) }),
  },
  jaegerTraces: {
    input: z.object({
      env: z.string().min(1),
      service: z.string().min(1),
      operation: z.string().default(""),
      lookback: lookbackSchema,
      errorsOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(100).default(JAEGER_LIMIT),
    }),
    output: z.object({ traces: z.array(traceSummarySchema) }),
  },
  runSearch: {
    input: z
      .object({
        env: z.string().min(1),
        traceId: z.string().trim().max(200).default(""),
        method: z.string().trim().max(500).default(""),
        /** Начало и длительность трейса из Jaeger: логи ищутся в окне вокруг них, а не за 7 дней. */
        traceStart: z.string().trim().max(100).default(""),
        traceDurationUs: z.number().nonnegative().default(0),
        prompt: z.string().trim().max(5_000).default(""),
        execution: executionSchema.optional(),
      })
      .refine((v) => v.traceId !== "" || v.prompt !== "", {
        message: "Заполните TraceId или промт",
      }),
    output: sessionWithLogs,
  },
  sessions: {
    input: z.null(),
    output: z.object({ sessions: z.array(sessionSchema) }),
  },
  /** Запись истории с логами из базы; result — null, если логи не сохранены или уже удалены. */
  session: {
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ session: sessionSchema, result: searchResultSchema.nullable() }),
  },
  /** Повторный запрос в Graylog; kept — найти ничего не удалось и оставлены сохранённые логи. */
  refreshSession: {
    input: z.object({ id: z.string().min(1) }),
    output: sessionWithLogs.extend({ kept: z.boolean() }),
  },
  archiveSession: {
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ ok: z.boolean() }),
  },
  clearSessions: {
    input: z.null(),
    output: z.object({ removed: z.number() }),
  },
  askAgent: {
    input: z.object({
      id: z.string().min(1),
      question: z.string().trim().max(20_000).default(""),
      execution: executionSchema.optional(),
    }),
    output: z.object({ threadId: z.string() }),
  },
});

// ---------- MCP-клиент ----------

const stdioConfigSchema = z.object({
  type: z.literal("stdio").optional(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
const httpConfigSchema = z.object({
  type: z.enum(["http", "sse"]),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
});
const mcpServerConfigSchema = z.union([httpConfigSchema, stdioConfigSchema]);
type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

async function readMcpConfig(path: string, name: string): Promise<McpServerConfig> {
  const json = JSON.parse(await readFile(path, "utf8")) as {
    mcpServers?: Record<string, unknown>;
  };
  const server = json.mcpServers?.[name];
  if (!server) throw new Error(`В ${path} нет mcpServers.${name}`);
  return mcpServerConfigSchema.parse(server);
}

type McpResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };

function textOf(result: McpResult): string {
  return (result.content ?? [])
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("");
}

function transportFor(config: McpServerConfig): Transport {
  if ("url" in config) {
    const url = new URL(config.url);
    const requestInit = { headers: config.headers };
    return config.type === "sse"
      ? new SSEClientTransport(url, { requestInit })
      : new StreamableHTTPClientTransport(url, { requestInit });
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, config.env);
  return new StdioClientTransport({
    command: config.command,
    args: config.args,
    env,
    stderr: "ignore",
  });
}

/** Ошибка транспорта, после которой сессию нужно создать заново. */
function isStaleSession(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /session not found|session.*(expired|terminated)|\b404\b/i.test(message);
}

/** Ленивое переподключаемое соединение с MCP-сервером. */
function mcpConnection(
  serverName: string,
  loadConfig: () => Promise<McpServerConfig>,
  log: (msg: string) => void,
) {
  let client: Promise<Client> | null = null;

  async function connect(): Promise<Client> {
    const transport = transportFor(await loadConfig());
    const next = new Client({ name: "bb-plugin-graylog", version: "0.1.0" });
    transport.onclose = () => {
      client = null;
    };
    await next.connect(transport);
    log(`mcp ${serverName} connected`);
    return next;
  }

  function getClient(): Promise<Client> {
    if (!client) {
      client = connect().catch((err: unknown) => {
        client = null;
        throw err;
      });
    }
    return client;
  }

  /** Сбросить закешированного клиента (например, сессия протухла на сервере). */
  async function reset(): Promise<void> {
    const current = client;
    client = null;
    if (!current) return;
    try {
      await (await current).close();
    } catch {
      // уже закрыт или не подключился
    }
  }

  return {
    async callTool(name: string, args: Record<string, unknown>): Promise<string> {
      let result: McpResult;
      try {
        result = (await (await getClient()).callTool({ name, arguments: args })) as McpResult;
      } catch (err) {
        // Сервер перезапустился/сессия истекла: переподключаемся и повторяем вызов один раз.
        if (!isStaleSession(err)) throw err;
        log(`mcp ${serverName}: сессия устарела, переподключаюсь`);
        await reset();
        result = (await (await getClient()).callTool({ name, arguments: args })) as McpResult;
      }
      const text = textOf(result);
      if (result.isError) throw new Error(text || `MCP ${serverName}: ошибка ${name}`);
      return text;
    },
    async close(): Promise<void> {
      const current = client;
      client = null;
      if (!current) return;
      try {
        await (await current).close();
      } catch {
        // уже закрыт или не подключился
      }
    },
  };
}

const SEARCH_RANGE_SECONDS = 7 * 24 * 3600;
/** Размер страницы search_messages. */
const SEARCH_PAGE = 200;
/** Сколько сообщений догружать страницами самое большее. */
const SEARCH_MAX_ROWS = 1000;
/** Уровни, которые считаются ошибками (как levelKind в lib/logview). */
const ERROR_LEVELS_QUERY = "LogLevel:(Error OR Critical OR Fatal)";
/** Сколько ждать служебного агента, переводящего промт в запрос, и его повторного ответа. */
const TRANSLATE_TIMEOUT_MS = 90_000;
const TRANSLATE_RETRY_TIMEOUT_MS = 30_000;
/** Сколько помнить перевод одинакового промта. */
const TRANSLATE_CACHE_MS = 10 * 60_000;
/** Как часто удалять просроченные логи из базы. */
const PURGE_INTERVAL_MS = 3600_000;
/** Повторная просьба, если служебный агент ответил не JSON. */
const QUERY_RETRY_TEXT =
  'Ответь только одной строкой JSON вида {"query": "...", "range_seconds": N} — без пояснений.';
const SESSION_KEY_PREFIX = "session:";
/** Сколько хранить найденные логи в базе плагина; сами записи истории не удаляются. */
const LOGS_RETENTION_DAYS = 7;
const LOGS_RETENTION_MS = LOGS_RETENTION_DAYS * 24 * 3600 * 1000;
/** Проект BB для тредов без проекта. */
const PERSONAL_PROJECT_ID = "proj_personal";
/** Модель нового треда по умолчанию: opencode — On-Prem (private). */
export const DEFAULT_EXECUTION = {
  providerId: "acp-opencode",
  model: "finbeat/qwen3.8-27b-fp8",
  reasoningLevel: "default",
} as const;

const traceQuery = (traceId: string) => `TraceId:"${traceId}"`;

function sessionWindow(session: Session): TimeWindow {
  return { rangeSeconds: session.rangeSeconds, from: session.from, to: session.to };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    claudeConfigPath: {
      type: "string",
      label: "Путь к конфигу Claude Code",
      description: "Файл, где описан MCP-сервер graylog (mcpServers). Пусто — ~/.claude.json.",
      default: "",
    },
    mcpServerName: {
      type: "string",
      label: "Имя MCP-сервера Graylog",
      default: "graylog",
    },
    jaegerMcpUrls: {
      type: "string",
      label: "MCP-адреса Jaeger",
      description:
        'Переопределение адресов по окружениям, JSON: {"dev": "https://…/api/ai/mcp/"}. Пусто — встроенные.',
      default: "",
    },
    defaultProviderId: {
      type: "string",
      label: "Провайдер нового треда",
      description: "Выбирается по умолчанию. Пусто — провайдер и модель текущего треда.",
      default: DEFAULT_EXECUTION.providerId,
    },
    defaultModel: {
      type: "string",
      label: "Модель нового треда",
      default: DEFAULT_EXECUTION.model,
    },
    defaultReasoningLevel: {
      type: "string",
      label: "Уровень рассуждений нового треда",
      default: DEFAULT_EXECUTION.reasoningLevel,
    },
  });
  const {
    claudeConfigPath,
    mcpServerName,
    jaegerMcpUrls: jaegerOverrides,
    defaultProviderId,
    defaultModel,
    defaultReasoningLevel,
  } = await settings.get();
  /** Модель по умолчанию из настроек; null — брать из треда, как BB. */
  const configuredExecution: Execution | null =
    defaultProviderId.trim() !== "" && defaultModel.trim() !== ""
      ? {
          providerId: defaultProviderId.trim(),
          model: defaultModel.trim(),
          reasoningLevel: defaultReasoningLevel.trim() || "default",
        }
      : null;
  const configPath = claudeConfigPath.trim() || join(homedir(), ".claude.json");
  const serverName = mcpServerName.trim() || "graylog";
  const jaegerUrls = jaegerMcpUrls(jaegerOverrides);

  const log = (msg: string) => bb.log.info(msg);
  const graylog = mcpConnection(serverName, () => readMcpConfig(configPath, serverName), log);

  /** Соединения с Jaeger по окружениям, создаются при первом обращении. */
  const jaegers = new Map<string, ReturnType<typeof mcpConnection>>();
  function jaeger(env: string) {
    const url = jaegerUrls[env];
    if (!url) throw new Error(`Jaeger для окружения «${env}» не настроен`);
    let connection = jaegers.get(env);
    if (!connection) {
      connection = mcpConnection(`jaeger ${env}`, async () => ({ type: "http", url, headers: {} }), log);
      jaegers.set(env, connection);
    }
    return connection;
  }
  const callTool = graylog.callTool;

  /** Адреса Graylog по инстансам: из env MCP-сервера; ошибка чтения — ссылок не будет. */
  let baseUrls: Record<string, string> = {};
  try {
    const config = await readMcpConfig(configPath, serverName);
    if ("command" in config) baseUrls = graylogBaseUrls(config.env);
  } catch (err) {
    log(`Адреса Graylog для permalink не прочитаны: ${err instanceof Error ? err.message : String(err)}`);
  }

  async function listEnvs(): Promise<string[]> {
    const parsed: unknown = JSON.parse(await callTool("list_instances", {}));
    if (!Array.isArray(parsed)) throw new Error("list_instances вернул не массив");
    const names = parsed
      .map((item) => (item as { name?: unknown }).name)
      .filter((name): name is string => typeof name === "string");
    return envNames(names);
  }

  /**
   * Логи окружения по запросу Graylog за интервал; строки по времени. Догружает страницы
   * до SEARCH_MAX_ROWS, а ошибки, если загружено не всё, считает отдельным запросом.
   */
  async function searchQuery(
    target: Target,
    query: string,
    window: TimeWindow,
    newestFirst = false,
  ): Promise<SearchResult> {
    const base: Record<string, unknown> = {
      instance: target.instance,
      ...windowArgs(window),
      sort: newestFirst ? "desc" : "asc",
    };
    if (target.stream) base.streams = [target.stream];
    const page = async (q: string, offset: number, limit: number) =>
      parseSearch(await callTool("search_messages", { ...base, query: q, offset, limit }));

    const first = await page(query, 0, SEARCH_PAGE);
    const step = first.rows.length;
    const want = Math.min(first.total, SEARCH_MAX_ROWS);
    const offsets: number[] = [];
    // Инстанс может урезать limit — шагаем по фактическому размеру первой страницы.
    if (step > 0) for (let offset = step; offset < want; offset += step) offsets.push(offset);
    const [rest, errorTotal] = await Promise.all([
      Promise.all(offsets.map((offset) => page(query, offset, Math.min(step, want - offset)))),
      first.total > step ? page(`(${query}) AND ${ERROR_LEVELS_QUERY}`, 0, 1).then((r) => r.total) : undefined,
    ]);
    // Между страницами могли прийти новые сообщения и сдвинуть offset — убираем повторы.
    const seen = new Set<string>();
    const rows = [first, ...rest]
      .flatMap((r) => r.rows)
      .filter((row) => {
        if (row.id === "") return true;
        const key = `${row.index}/${row.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const baseUrl = baseUrls[target.instance.toLowerCase()];
    const withLinks = rows.map((row) => ({ ...row, permalink: graylogPermalink(baseUrl, row.index, row.id) }));
    const result: SearchResult = {
      total: first.total,
      // По промту берём самые свежие сообщения, но показываем их по времени.
      rows: newestFirst ? withLinks.reverse() : withLinks,
    };
    if (errorTotal !== undefined) result.errors = errorTotal;
    return result;
  }

  /**
   * Логи трейса. Известно время трейса (выбран в Jaeger) — ищем в окне вокруг него, иначе
   * (или если в окне пусто) — за 7 дней. window — окно для повторных поисков этих логов.
   */
  async function search(
    env: string,
    rawTraceId: string,
    hint: TimeWindow | null = null,
  ): Promise<{ target: Target; traceId: string; result: SearchResult; window: TimeWindow }> {
    const traceId = cleanTraceId(rawTraceId);
    if (!traceId) throw new Error("Пустой TraceId");
    const target = resolveTarget(env);
    const query = traceQuery(traceId);
    if (hint) {
      const result = await searchQuery(target, query, hint);
      if (result.rows.length > 0) return { target, traceId, result, window: hint };
    }
    const now = Date.now();
    const result = await searchQuery(target, query, relativeWindow(SEARCH_RANGE_SECONDS));
    // Логи трейса во времени не сдвигаются: фиксируем окно, чтобы «Обновить» не терял их через 7 дней.
    const window = windowAroundLogs(result.rows, now) ?? relativeWindow(SEARCH_RANGE_SECONDS);
    return { target, traceId, result, window };
  }

  /** Логи сессии по её сохранённому запросу и интервалу. */
  function sessionLogs(session: Session): Promise<SearchResult> {
    return searchQuery(resolveTarget(session.env), session.query, sessionWindow(session), session.mode === "prompt");
  }

  /** Недавние переводы промтов: одинаковая фраза не гоняет агента повторно. */
  const translations = new Map<string, { at: number; value: TranslatedQuery }>();

  /**
   * Перевод фразы в запрос Graylog. Запрос, уже записанный на языке Graylog, берётся как есть;
   * иначе — коротким служебным скрытым тредом агента (см. translateWithAgent).
   */
  async function translatePrompt(
    target: Target,
    prompt: string,
    execution: Execution | undefined,
  ): Promise<TranslatedQuery> {
    const direct = directQuery(prompt);
    if (direct) return direct;
    const key = JSON.stringify([target.env, execution?.providerId ?? "", execution?.model ?? "", prompt]);
    const now = Date.now();
    for (const [cachedKey, cached] of translations) {
      if (now - cached.at > TRANSLATE_CACHE_MS) translations.delete(cachedKey);
    }
    const cached = translations.get(key);
    if (cached) return cached.value;
    const value = await translateWithAgent(target, prompt, execution);
    translations.set(key, { at: now, value });
    return value;
  }

  /** Служебный скрытый тред: ждём ответа, читаем JSON и удаляем тред. */
  async function translateWithAgent(
    target: Target,
    prompt: string,
    execution: Execution | undefined,
  ): Promise<TranslatedQuery> {
    const helper = await bb.sdk.threads.spawn({
      ...personalThread(),
      ...(execution ?? {}),
      title: `Graylog: запрос для «${titleFromPrompt(prompt, 40)}»`,
      prompt: buildQueryTranslationPrompt(target, prompt),
      visibility: "hidden",
      pluginMetadata: { kind: HELPER_KIND },
    });
    const answer = async (timeoutMs: number) => {
      await bb.sdk.threads.wait({ threadId: helper.id, status: "idle", timeoutMs });
      return (await bb.sdk.threads.output({ threadId: helper.id })).output ?? "";
    };
    try {
      const first = await answer(TRANSLATE_TIMEOUT_MS);
      try {
        return parseQueryJson(first);
      } catch {
        // Модель ответила не по формату — одна короткая повторная просьба.
        await bb.sdk.threads.send({
          threadId: helper.id,
          mode: "start",
          input: [{ type: "text", text: QUERY_RETRY_TEXT, mentions: [] }],
        });
        return parseQueryJson(await answer(TRANSLATE_RETRY_TIMEOUT_MS));
      }
    } finally {
      try {
        await bb.sdk.threads.delete({ threadId: helper.id, childThreadsConfirmed: true });
      } catch (err) {
        bb.log.warn(`не удалось удалить служебный тред ${helper.id}: ${String(err)}`);
      }
    }
  }

  const kv = bb.storage.kv;
  const sessionKey = (id: string) => `${SESSION_KEY_PREFIX}${id}`;

  async function loadSession(id: string): Promise<Session> {
    const parsed = sessionSchema.safeParse(await kv.get(sessionKey(id)));
    if (!parsed.success) throw new Error("Сессия не найдена");
    return parsed.data;
  }

  // Логи лежат в SQLite плагина: значения kv ограничены 256 КБ.
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE logs (session_id TEXT PRIMARY KEY, saved_at INTEGER NOT NULL, result TEXT NOT NULL)",
    "CREATE INDEX logs_saved_at ON logs (saved_at)",
  ]);

  const logsCutoff = () => Date.now() - LOGS_RETENTION_MS;

  /** Удаляет просроченные логи; файл базы хост создаёт с incremental auto_vacuum. */
  function purgeExpiredLogs(): void {
    const { changes } = db.prepare("DELETE FROM logs WHERE saved_at < ?").run(logsCutoff());
    if (changes > 0) db.pragma("incremental_vacuum");
  }
  /** Дописывает logTime старым записям, пока их логи ещё лежат в базе. */
  async function backfillLogTimes(): Promise<void> {
    const pending = (await listSessions()).filter((session) => session.logTime === "");
    await Promise.all(
      pending.map(async (session) => {
        const saved = loadLogs(session.id);
        const logTime = saved ? firstLogTime(saved) : "";
        if (logTime !== "") await kv.set(sessionKey(session.id), { ...session, logTime });
      }),
    );
  }

  function saveLogs(id: string, result: SearchResult): void {
    db.prepare("INSERT OR REPLACE INTO logs (session_id, saved_at, result) VALUES (?, ?, ?)").run(
      id,
      Date.now(),
      JSON.stringify(result),
    );
  }

  /** Сохранённые логи сессии, если они ещё не просрочены (поиск по ключу, без очистки таблицы). */
  function loadLogs(id: string): SearchResult | null {
    const row = db
      .prepare("SELECT result FROM logs WHERE session_id = ? AND saved_at >= ?")
      .get(id, logsCutoff()) as { result: string } | undefined;
    if (!row) return null;
    const parsed = searchResultSchema.safeParse(JSON.parse(row.result));
    return parsed.success ? parsed.data : null;
  }

  /**
   * Перезапрашивает логи и обновляет сохранённые. Пустой ответ не затирает найденное
   * раньше: период отсчитывается от текущего момента, и старые логи из него выпадают.
   */
  async function refreshLogs(id: string) {
    const fresh = await sessionLogs(await loadSession(id));
    // Повторное чтение: удалённую тем временем сессию не воскрешаем.
    const session = await loadSession(id);
    if (fresh.rows.length === 0 && session.total > 0) {
      const saved = loadLogs(id);
      return { session, result: saved ?? fresh, kept: saved !== null };
    }
    saveLogs(id, fresh);
    const updated = { ...session, total: fresh.total, errors: countErrors(fresh), logTime: firstLogTime(fresh) };
    await kv.set(sessionKey(id), updated);
    return { session: updated, result: fresh, kept: false };
  }

  async function listSessions(): Promise<Session[]> {
    const keys = await kv.list(SESSION_KEY_PREFIX);
    const values = await Promise.all(keys.map((key) => kv.get(key)));
    const sessions: Session[] = [];
    for (const value of values) {
      const parsed = sessionSchema.safeParse(value);
      if (parsed.success) sessions.push(parsed.data);
    }
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // До очистки: у просроченных логов это последний шанс узнать их время.
  await backfillLogTimes();
  purgeExpiredLogs();
  // Очистка по таймеру, а не на каждое чтение: просроченное и так не читается (см. loadLogs).
  const purgeTimer = setInterval(() => {
    try {
      purgeExpiredLogs();
    } catch (err) {
      bb.log.warn(`очистка логов не удалась: ${String(err)}`);
    }
  }, PURGE_INTERVAL_MS);
  purgeTimer.unref?.();

  /** Удаляет сессию из истории и архивирует её тред агента; сбой архивации не мешает удалению. */
  async function removeSession(session: Session): Promise<void> {
    await kv.delete(sessionKey(session.id));
    db.prepare("DELETE FROM logs WHERE session_id = ?").run(session.id);
    if (session.threadId) {
      try {
        await bb.sdk.threads.archive({ threadId: session.threadId });
      } catch (err) {
        bb.log.warn(`не удалось архивировать тред ${session.threadId}: ${String(err)}`);
      }
    }
  }

  /** Тред без проекта — как New thread с «No project». */
  function personalThread() {
    return {
      projectId: PERSONAL_PROJECT_ID,
      environment: { type: "host" as const, workspace: { type: "personal" as const } },
    };
  }

  bb.rpc.register(rpcContract, {
    instances: async () => {
      const names = await listEnvs();
      return {
        envs: names.map((value) => ({ value, label: ENVS[value]?.label ?? value })),
      };
    },
    search: async ({ env, traceId }) => (await search(env, traceId)).result,
    defaults: async () => {
      if (configuredExecution) return { execution: configuredExecution };
      const resolved = await bb.sdk.projects.defaultExecutionOptions({
        projectId: PERSONAL_PROJECT_ID,
      });
      if (!resolved) return { execution: null };
      return {
        execution: {
          providerId: resolved.providerId,
          model: resolved.model,
          reasoningLevel: resolved.reasoningLevel,
          serviceTier: resolved.serviceTier,
        },
      };
    },
    jaegerServices: async ({ env }) => ({
      services: parseServices(await jaeger(env).callTool("get_services", { limit: JAEGER_LIST_LIMIT })),
    }),
    jaegerOperations: async ({ env, service }) => ({
      operations: parseOperations(
        await jaeger(env).callTool("get_span_names", {
          service_name: service,
          limit: JAEGER_LIST_LIMIT,
        }),
      ),
    }),
    jaegerTraces: async ({ env, service, operation, lookback, errorsOnly, limit }) => {
      const args: Record<string, unknown> = {
        service_name: service,
        start_time_min: `-${lookback}`,
        search_depth: limit,
      };
      if (operation.trim() !== "") args.span_name = operation;
      if (errorsOnly) args.with_errors = true;
      return { traces: parseTraces(await jaeger(env).callTool("search_traces", args)) };
    },
    runSearch: async ({ env, traceId, method, prompt, traceStart, traceDurationUs, execution }) => {
      const now = Date.now();
      const base = { id: randomUUID(), createdAt: now, updatedAt: now, threadId: null };
      let session: Session;
      let result: SearchResult;
      const typedTrace = cleanTraceId(traceId) !== "";
      // Промт, который сам является TraceId, ищется как трейс — без агента.
      const pickedTrace = typedTrace ? traceId : (promptTraceId(prompt) ?? "");
      if (pickedTrace !== "") {
        const hint = typedTrace ? traceWindow(traceStart, traceDurationUs) : null;
        const found = await search(env, pickedTrace, hint);
        result = found.result;
        session = {
          ...base,
          prompt: typedTrace ? prompt : "",
          env: found.target.env,
          mode: "trace",
          traceId: found.traceId,
          method: typedTrace ? method : "",
          query: traceQuery(found.traceId),
          ...found.window,
          total: result.total,
          errors: countErrors(result),
          logTime: firstLogTime(result),
          title: `${found.target.env}: ${found.traceId}`,
        };
      } else {
        const target = resolveTarget(env);
        const { query, ...window } = await translatePrompt(target, prompt, execution);
        result = await searchQuery(target, query, window, true);
        session = {
          ...base,
          prompt,
          env: target.env,
          mode: "prompt",
          traceId: null,
          method: "",
          query,
          ...window,
          total: result.total,
          errors: countErrors(result),
          logTime: firstLogTime(result),
          title: `${target.env}: ${titleFromPrompt(prompt)}`,
        };
      }
      await kv.set(sessionKey(session.id), session);
      saveLogs(session.id, result);
      return { session, result };
    },
    sessions: async () => ({ sessions: await listSessions() }),
    session: async ({ id }) => ({ session: await loadSession(id), result: loadLogs(id) }),
    refreshSession: async ({ id }) => refreshLogs(id),
    archiveSession: async ({ id }) => {
      await removeSession(await loadSession(id));
      return { ok: true };
    },
    clearSessions: async () => {
      const sessions = await listSessions();
      await Promise.all(sessions.map((session) => removeSession(session)));
      return { removed: sessions.length };
    },
    askAgent: async ({ id, question, execution }) => {
      const session = await loadSession(id);
      if (session.threadId) return { threadId: session.threadId };
      const target = resolveTarget(session.env);
      const result = loadLogs(id) ?? (await sessionLogs(session));
      const source: LogSource =
        session.mode === "trace" && session.traceId
          ? { kind: "trace", traceId: session.traceId }
          : { kind: "query", query: session.query, prompt: session.prompt, ...sessionWindow(session) };
      const spawned = await bb.sdk.threads.spawn({
        ...personalThread(),
        ...(execution ?? {}),
        title: `Graylog ${session.title}`,
        prompt: buildLogsPrompt(target, source, question, result),
        visibility: "hidden",
        pluginMetadata: { kind: SESSION_KIND, sessionId: session.id },
      });
      await kv.set(sessionKey(id), { ...session, threadId: spawned.id, updatedAt: Date.now() });
      return { threadId: spawned.id };
    },
  });

  bb.onDispose(async () => {
    clearInterval(purgeTimer);
    await Promise.all([graylog.close(), ...[...jaegers.values()].map((c) => c.close())]);
  });
}
