import { callTool } from "@/lib/mcp/client";
import { getServer } from "@/lib/mcp/registry";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const server = getServer(id);

  if (!server) {
    return Response.json({ error: "server 不存在" }, { status: 404 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    args?: Record<string, unknown>;
  };

  if (!body.name) {
    return Response.json({ error: "缺少工具名" }, { status: 400 });
  }

  const result = await callTool(server, body.name, body.args ?? {});
  return Response.json(result, { status: result.ok ? 200 : 500 });
}
