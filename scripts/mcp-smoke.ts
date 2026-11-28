import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function main() {
  const client = new Client({ name: "mcp-smoke", version: "0.1.0" });

  const transport = new StreamableHTTPClientTransport(
    new URL("http://localhost:3000/api/mcp/demo"),
  );

  await client.connect(transport);

  const tools = await client.listTools();
  console.log(
    "tools:",
    tools.tools.map((t) => `${t.name}(${JSON.stringify(t.inputSchema)})`),
  );

  const result = await client.callTool({
    name: "add",
    arguments: { a: 2, b: 3 },
  });

  console.log("add(2,3):", JSON.stringify(result.content));

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
