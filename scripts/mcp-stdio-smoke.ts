import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function main() {
  const transport = new StdioClientTransport({
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", `${process.cwd()}/sandbox`],
  });

  const client = new Client({ name: "stdio-smoke", version: "0.1.0" });
  await client.connect(transport);

  const tools = await client.listTools();
  console.log("tools:", tools.tools.map((t) => t.name));

  const result = await client.callTool({
    name: "read_text_file",
    arguments: { path: `${process.cwd()}/sandbox/hello.md` },
  });

  console.log("read_text_file:", JSON.stringify(result.content).slice(0, 300));
  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
