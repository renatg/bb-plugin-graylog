/** RPC-контракт между серверной частью плагина и host entry (host.ts) на выбранной машине. */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Какой MCP-сервер вызывать: описанный в конфиге Claude Code или HTTP-адрес. */
export const mcpSourceSchema = z.union([
  z.object({ kind: z.literal("config"), path: z.string(), name: z.string().min(1) }),
  z.object({ kind: z.literal("http"), url: z.string().min(1) }),
]);
export type McpSource = z.infer<typeof mcpSourceSchema>;

export const hostContract = defineRpcContract({
  /** Вызов инструмента MCP на машине; соединение живёт в процессе host entry. */
  callTool: {
    input: z.object({
      key: z.string().min(1),
      source: mcpSourceSchema,
      tool: z.string().min(1),
      args: z.record(z.string(), z.unknown()),
    }),
    output: z.object({ text: z.string() }),
  },
  /** Адреса Graylog по инстансам из env MCP-сервера на машине (для permalink). */
  graylogUrls: {
    input: z.object({ path: z.string(), name: z.string().min(1) }),
    output: z.object({ urls: z.record(z.string(), z.string()) }),
  },
});
