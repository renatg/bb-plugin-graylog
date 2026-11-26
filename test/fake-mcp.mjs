// Фейковый MCP-сервер graylog для тестов: те же имена инструментов и форма ответов.
// FAKE_MCP_TOTAL — сколько сообщений «найдено» (по умолчанию 1); ошибка — каждое десятое и последнее.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";
import { z } from "zod";

const log = process.env.FAKE_MCP_LOG;
const TOTAL = Number(process.env.FAKE_MCP_TOTAL ?? 1);
/** Инстанс урезает limit, как настоящий Graylog с max limit. */
const MAX_LIMIT = Number(process.env.FAKE_MCP_MAX_LIMIT ?? 1000);
const record = (tool, args) => log && appendFileSync(log, JSON.stringify({ tool, args }) + "\n");
const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const isError = (i) => i === TOTAL - 1 || i % 10 === 9;
function message(i) {
  if (TOTAL === 1) {
    return {
      index: "graylog_1", id: "m1", Timestamp: "2026-11-11T22:30:32.6317538Z", LogLevel: "Error",
      Message: "Boom happened", message: JSON.stringify({ Resources: { "service.name": "Svc.Api" } }),
      Exception: "System.Exception: bad\n   at X", TraceId: "abc",
    };
  }
  return {
    index: "graylog_1", id: `m${i}`, Timestamp: new Date(Date.UTC(2026, 10, 11, 22, 0, 0, i)).toISOString(),
    LogLevel: isError(i) ? "Error" : "Information", Message: `Step ${i}`, TraceId: "abc",
  };
}

const server = new McpServer({ name: "fake-graylog", version: "0.0.0" });
server.tool("list_instances", {}, async () => {
  record("list_instances", {});
  return text([{ name: "prod" }, { name: "dev" }, { name: "hotfix" }]);
});
server.tool(
  "search_messages",
  { instance: z.string().optional(), query: z.string().optional(), streams: z.array(z.string()).optional(),
    range_seconds: z.number().optional(), from: z.string().optional(), to: z.string().optional(),
    limit: z.number().optional(), offset: z.number().optional(), sort: z.string().optional(),
    fields: z.array(z.string()).optional() },
  async (args) => {
    record("search_messages", args);
    let all = Array.from({ length: TOTAL }, (_, i) => i);
    if (/LogLevel:\(Error/.test(args.query ?? "")) all = all.filter(isError);
    if (args.sort === "desc") all.reverse();
    const offset = args.offset ?? 0;
    const page = all.slice(offset, offset + Math.min(args.limit ?? 50, MAX_LIMIT));
    return text({
      instance: args.instance, total: all.length, returned: page.length, offset,
      messages: page.map(message),
    });
  },
);
await server.connect(new StdioServerTransport());
