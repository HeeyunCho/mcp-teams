// get_version as an MCP client sees it: the real tools on `bridge` (a real ExtensionBridge or a
// scripted stand-in), over an in-memory MCP connection that is closed again before it returns.
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { registerTools, type ToolsConfig, type ToolsOptions } from "../../src/tools.js";
import { TOKEN } from "./bridgeHarness.js";

type Bridge = Parameters<typeof registerTools>[1];

/** get_version called by a client that is already connected to the tools, parsed. */
export async function readVersion(client: Client) {
  const r = (await client.callTool({ name: "get_version", arguments: {} })) as { content: { text: string }[] };
  return JSON.parse(r.content[0].text);
}

/** get_version through `bridge`'s tools, parsed. `config` defaults to the bridge's port and the harness's token. */
export async function getVersion(bridge: Bridge, config: ToolsConfig = { port: bridge.port ?? 0, token: TOKEN }, options: ToolsOptions = {}) {
  const server = new McpServer({ name: "mcp-teams", version: "0.0.0" });
  registerTools(server, bridge, config, options);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    return await readVersion(client);
  } finally {
    await client.close();
  }
}
