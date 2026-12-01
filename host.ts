// Host entry плагина: выполняется на выбранной машине BB (demon), где настроен MCP graylog
// (например, под opencode). Сервер плагина может работать на другой машине (VPS).
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { graylogBaseUrls } from "./lib/graylog";
import { hostContract, type McpSource } from "./lib/host-contract";
import { mcpConnection, readMcpConfig, resolveConfigPath } from "./lib/mcp";

const connections = new Map<string, ReturnType<typeof mcpConnection>>();

function connectionFor(key: string, source: McpSource) {
  let connection = connections.get(key);
  if (!connection) {
    const log = () => undefined;
    connection =
      source.kind === "config"
        ? mcpConnection(source.name, () => readMcpConfig(resolveConfigPath(source.path), source.name), log)
        : mcpConnection(key, async () => ({ type: "http", url: source.url, headers: {} }), log);
    connections.set(key, connection);
  }
  return connection;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    callTool: async ({ key, source, tool, args }) => ({
      text: await connectionFor(key, source).callTool(tool, args),
    }),
    graylogUrls: async ({ path, name }) => {
      const config = await readMcpConfig(resolveConfigPath(path), name);
      return { urls: "command" in config ? graylogBaseUrls(config.env) : {} };
    },
  },
  dispose: async () => {
    await Promise.all([...connections.values()].map((connection) => connection.close()));
    connections.clear();
  },
});
