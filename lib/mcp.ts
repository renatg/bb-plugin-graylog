/**
 * MCP-клиент: чтение конфига mcpServers, транспорты и переподключаемое соединение.
 * Выполняется либо в серверной части плагина, либо на выбранной машине (host.ts).
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";

/** Путь к конфигу Claude Code; пусто — ~/.claude.json текущей машины. */
export function resolveConfigPath(path: string): string {
  return path.trim() || join(homedir(), ".claude.json");
}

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
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

export async function readMcpConfig(path: string, name: string): Promise<McpServerConfig> {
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
export function mcpConnection(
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
